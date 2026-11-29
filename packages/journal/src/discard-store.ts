// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { AxisError, withTransaction, type DatabaseSync } from "@axis/audit";
import { allowed, CONSISTENT_WITH, FILE_TRANSITIONS, OPERATION_TRANSITIONS, type ConsistentWith, type FileState, type OperationState } from "./discard-states.js";
import { DISCARD_LIMITS } from "./schema-discard.js";

/**
 * The discard journal's writes (schema v22, ticket DC-4c; docs/design/discard-hunks.md sections 5, 9 and 10). A data layer:
 * the daemon host's discard service decides, publishes the blobs first, and calls these inside ONE transaction with its
 * audit row (`withTransaction` nests, so a failed audit rolls the whole change back). Every statement is a fixed string
 * with bound parameters; every id is checked as a primitive string against its exact pattern first. The schema's triggers
 * enforce the same transition tables again.
 */

export const OPERATION_ID = /^[A-Za-z0-9_-]{22}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface NewFile {
  readonly fileId: string;
  /** Journal-private: read back only by `DiscardRecords.privateFiles`, never in a summary, a detail or an audit row. */
  readonly path: string;
  readonly beforeDigest: string;
  readonly afterDigest: string;
  readonly bytes: number;
}
export interface NewOperation {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: "discard" | "restore";
  /** A restore's source discard (same workspace); absent for a discard. */
  readonly sourceOperationId?: string;
  /** The scanner's finding, as a flag only: no content, no count of what was found. */
  readonly secretInBackup: boolean;
  readonly hunkCount: number;
  readonly files: readonly NewFile[];
}

const conflict = (reason: string): AxisError => new AxisError("E_CONFLICT", "The discard journal refused the change", { reason });
const notFound = (): AxisError => new AxisError("E_NOT_FOUND", "Operation not found", { reason: "operation_not_found" });
const invalid = (): AxisError => new AxisError("E_INVALID_ARGUMENT", "The discard journal refused the arguments");
const checkId = (v: unknown): string => {
  if (typeof v !== "string" || !OPERATION_ID.test(v)) throw invalid();
  return v;
};
const checkInt = (v: unknown, max: number): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > max) throw invalid();
  return v;
};
const message = (e: unknown): string => (e instanceof Error ? e.message : "");

export class DiscardRecords {
  readonly #db: DatabaseSync;
  readonly #ts: () => string;

  constructor(db: DatabaseSync, ts: () => string) {
    this.#db = db;
    this.#ts = ts;
  }

  /** The next journal sequence number (operations and observations share it; never reused). */
  #next(): number {
    this.#db.prepare("UPDATE discard_sequence SET n = n + 1 WHERE id = 1").run();
    return Number((this.#db.prepare("SELECT n FROM discard_sequence WHERE id = 1").get() as { n: number }).n);
  }

  /**
   * The intent: the operation (open) and its files (pending). Refused `operation_busy` when the workspace already has an
   * unresolved operation (the partial unique index), `backup_quota` at the history bound.
   */
  begin(op: NewOperation): { readonly seq: number } {
    const id = checkId(op.id);
    if (typeof op.workspaceId !== "string" || op.workspaceId.length === 0) throw invalid();
    if (op.kind !== "discard" && op.kind !== "restore") throw invalid();
    const source = op.kind === "restore" ? checkId(op.sourceOperationId) : null;
    if (op.kind === "discard" && op.sourceOperationId !== undefined) throw invalid();
    if (typeof op.secretInBackup !== "boolean") throw invalid();
    const hunks = checkInt(op.hunkCount, DISCARD_LIMITS.hunksPerOperation);
    if (!Array.isArray(op.files) || op.files.length === 0 || op.files.length > DISCARD_LIMITS.filesPerOperation || hunks === 0) throw invalid();
    const files = op.files.map((f: NewFile) => {
      if (typeof f.path !== "string" || typeof f.beforeDigest !== "string" || typeof f.afterDigest !== "string") throw invalid();
      if (!DIGEST.test(f.beforeDigest) || !DIGEST.test(f.afterDigest)) throw invalid();
      if (f.path.length === 0 || f.path.length > DISCARD_LIMITS.pathChars || f.path.includes("\0")) throw invalid();
      return [checkId(f.fileId), f.path, f.beforeDigest, f.afterDigest, checkInt(f.bytes, DISCARD_LIMITS.fileBytes)] as const;
    });
    if (new Set(files.map((f) => f[0])).size !== files.length || new Set(files.map((f) => f[1])).size !== files.length) throw invalid();
    const bytes = files.reduce((n, f) => n + f[4], 0);
    if (bytes > DISCARD_LIMITS.operationBytes) throw conflict("backup_quota");
    return withTransaction(this.#db, () => {
      const workspaceExists = this.#db.prepare("SELECT 1 FROM agent_workspaces WHERE id = ?").get(op.workspaceId) !== undefined;
      if (!workspaceExists) throw new AxisError("E_NOT_FOUND", "Workspace not found");
      if (source !== null) {
        const s = this.#db.prepare("SELECT release FROM discard_operations WHERE id = ? AND kind = 'discard' AND workspace_id = ?").get(source, op.workspaceId) as { release: string } | undefined;
        if (s === undefined) throw notFound();
        if (s.release !== "none") throw conflict("backup_released");
      }
      const count = Number((this.#db.prepare("SELECT count(*) AS n FROM discard_operations WHERE workspace_id = ?").get(op.workspaceId) as { n: number }).n);
      if (count >= DISCARD_LIMITS.operationsPerWorkspace) throw conflict("backup_quota");
      const seq = this.#next();
      const now = this.#ts();
      try {
        this.#db
          .prepare("INSERT INTO discard_operations (id, workspace_id, kind, source_operation_id, seq, state, release, secret_in_backup, file_count, hunk_count, bytes, lost_change_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'open', 'none', ?, ?, ?, ?, 0, ?, ?)")
          .run(id, op.workspaceId, op.kind, source, seq, op.secretInBackup ? 1 : 0, files.length, hunks, bytes, now, now);
      } catch (e) {
        // The partial unique index is the one check: an unresolved operation of this workspace, from any connection.
        if (/UNIQUE constraint failed: discard_operations\.workspace_id/.test(message(e))) throw conflict("operation_busy");
        throw e;
      }
      const insert = this.#db.prepare("INSERT INTO discard_operation_files (operation_id, file_id, path, before_digest, after_digest, bytes, state) VALUES (?, ?, ?, ?, ?, ?, 'pending')");
      for (const f of files) insert.run(id, ...f);
      return { seq };
    });
  }

  #fileState(opId: string, fileId: string): FileState {
    const row = this.#db.prepare("SELECT state FROM discard_operation_files WHERE operation_id = ? AND file_id = ?").get(opId, fileId) as { state: FileState } | undefined;
    if (row === undefined) throw notFound();
    return row.state;
  }
  #operationState(opId: string): OperationState {
    const row = this.#db.prepare("SELECT state FROM discard_operations WHERE id = ?").get(opId) as { state: OperationState } | undefined;
    if (row === undefined) throw notFound();
    return row.state;
  }

  /**
   * One file's step of an open operation: `replacing` (just before the rename), then `written` or `possibly_written`, or
   * `not_applied`. `lostChange` counts on the operation, once per file: only with its last step (`written` or
   * `possibly_written`). Any other change refuses `not_allowed` before a write.
   */
  markFile(opId: string, fileId: string, to: "replacing" | "written" | "possibly_written" | "not_applied", lostChange = false): void {
    const op = checkId(opId);
    const file = checkId(fileId);
    withTransaction(this.#db, () => {
      if (this.#operationState(op) !== "open") throw conflict("not_allowed");
      const from = this.#fileState(op, file);
      if (!["replacing", "written", "possibly_written", "not_applied"].includes(to) || !allowed(FILE_TRANSITIONS, from, to)) throw conflict("not_allowed");
      if (lostChange === true && to !== "written" && to !== "possibly_written") throw invalid();
      // A restore writes only a file it reserved (its source's file of the same id).
      if (to === "replacing" && this.#db.prepare("SELECT 1 FROM discard_operations o WHERE o.id = ? AND o.kind = 'restore' AND NOT EXISTS (SELECT 1 FROM discard_operation_files s WHERE s.reserved_by = o.id AND s.file_id = ? AND s.state = 'reserved')").get(op, file) !== undefined) throw conflict("not_allowed");
      this.#db.prepare("UPDATE discard_operation_files SET state = ? WHERE operation_id = ? AND file_id = ? AND state = ?").run(to, op, file, from);
      if (lostChange === true) this.#db.prepare("UPDATE discard_operations SET lost_change_count = lost_change_count + 1, updated_at = ? WHERE id = ?").run(this.#ts(), op);
    });
  }

  /** The final transaction of a call that ran to its end: `done` when every file is written, else `partial`. */
  finish(opId: string): OperationState {
    const op = checkId(opId);
    return withTransaction(this.#db, () => {
      if (this.#operationState(op) !== "open") throw conflict("not_allowed");
      // A file still pending or replacing: the call did not run to its end, so only settlement may end it.
      if (this.#db.prepare("SELECT 1 FROM discard_operation_files WHERE operation_id = ? AND state IN ('pending', 'replacing') LIMIT 1").get(op) !== undefined) throw conflict("not_allowed");
      const unwritten = Number((this.#db.prepare("SELECT count(*) AS n FROM discard_operation_files WHERE operation_id = ? AND state <> 'written'").get(op) as { n: number }).n);
      const to: OperationState = unwritten === 0 ? "done" : "partial";
      this.#endReservations(op);
      this.#setOperation(op, to);
      return to;
    });
  }

  /**
   * Settlement (startup, or live before a conflicting admission; section 10.1): a `pending` file is `not_applied` whatever
   * its bytes; a `replacing` one is `uncertain`, with what its digest was consistent with when observed (`observe`), at a
   * new journal sequence. The operation becomes `reconciled`. A terminal operation is left as it is (a second settlement is
   * a no-op, answered `false`).
   */
  settle(opId: string, observe: (fileId: string) => ConsistentWith): boolean {
    const op = checkId(opId);
    return withTransaction(this.#db, () => {
      if (this.#operationState(op) !== "open") return false;
      const files = this.#db.prepare("SELECT file_id, state FROM discard_operation_files WHERE operation_id = ? AND state IN ('pending', 'replacing') ORDER BY file_id").all(op) as { file_id: string; state: FileState }[];
      for (const f of files) {
        if (f.state === "pending") {
          this.#db.prepare("UPDATE discard_operation_files SET state = 'not_applied' WHERE operation_id = ? AND file_id = ?").run(op, f.file_id);
          continue;
        }
        const seen = observe(f.file_id);
        if (!(CONSISTENT_WITH as readonly string[]).includes(seen)) throw invalid();
        this.#db.prepare("UPDATE discard_operation_files SET state = 'uncertain', consistent_with = ?, observed_at = ? WHERE operation_id = ? AND file_id = ?").run(seen, this.#next(), op, f.file_id);
      }
      this.#endReservations(op);
      this.#setOperation(op, "reconciled");
      return true;
    });
  }

  /**
   * A restore ends holding no reservation (section 10.1): each source file it still reserves takes the outcome of the
   * restore's own file of that id: `written` is `restored`, `not_applied` goes back to where it was, anything else
   * (possibly written, uncertain) is `restore_uncertain`. A discard holds none, so this is a no-op for it.
   */
  #endReservations(restore: string): void {
    const held = this.#db
      .prepare("SELECT s.operation_id AS source, s.file_id AS file, r.state AS own FROM discard_operation_files s LEFT JOIN discard_operation_files r ON r.operation_id = ? AND r.file_id = s.file_id WHERE s.reserved_by = ? ORDER BY s.file_id")
      .all(restore, restore) as { source: string; file: string; own: FileState | null }[];
    for (const h of held) this.#resolve(restore, h.source, h.file, h.own === "written" ? "restored" : h.own === "not_applied" || h.own === null ? "back" : "restore_uncertain");
  }

  /**
   * One reservation's end. `restored` and `restore_uncertain` take the restore's own observation of that file (section 5:
   * `consistentWith` of a `restore_uncertain` file is about the restore's versions); `back` keeps the file as it was.
   */
  #resolve(restore: string, source: string, file: string, outcome: "restored" | "restore_uncertain" | "back"): void {
    const r = this.#db.prepare("SELECT s.reserved_from AS from_state, own.consistent_with AS cw, own.observed_at AS oa FROM discard_operation_files s LEFT JOIN discard_operation_files own ON own.operation_id = ? AND own.file_id = s.file_id WHERE s.operation_id = ? AND s.file_id = ? AND s.reserved_by = ?").get(restore, source, file, restore) as { from_state: FileState; cw: string | null; oa: number | null } | undefined;
    if (r === undefined) throw notFound();
    if (outcome === "back") {
      this.#db.prepare("UPDATE discard_operation_files SET state = ?, reserved_from = NULL, reserved_by = NULL WHERE operation_id = ? AND file_id = ? AND reserved_by = ?").run(r.from_state, source, file, restore);
      return;
    }
    this.#db.prepare("UPDATE discard_operation_files SET state = ?, reserved_from = NULL, reserved_by = NULL, consistent_with = ?, observed_at = ? WHERE operation_id = ? AND file_id = ? AND reserved_by = ?").run(outcome, r.cw, r.oa, source, file, restore);
  }

  #setOperation(op: string, to: OperationState): void {
    if (!allowed(OPERATION_TRANSITIONS, this.#operationState(op), to)) throw conflict("not_allowed");
    this.#db.prepare("UPDATE discard_operations SET state = ?, updated_at = ? WHERE id = ?").run(to, this.#ts(), op);
  }

  /**
   * A restore's intent reserves the source discard's files it will restore (in the restore's own intent transaction).
   * Refused `already_restored` for a file already restored, `not_applied` for one with nothing of the discard's, and
   * `operation_busy` for one reserved by another restore.
   */
  reserve(restoreId: string, fileIds: readonly string[]): void {
    const restore = checkId(restoreId);
    withTransaction(this.#db, () => {
      const row = this.#db.prepare("SELECT r.source_operation_id AS source, s.release AS release FROM discard_operations r JOIN discard_operations s ON s.id = r.source_operation_id WHERE r.id = ? AND r.kind = 'restore' AND r.state = 'open'").get(restore) as { source: string; release: string } | undefined;
      if (row === undefined) throw notFound();
      if (row.release !== "none") throw conflict("backup_released");
      if (!Array.isArray(fileIds) || fileIds.length === 0 || new Set(fileIds).size !== fileIds.length) throw invalid();
      for (const raw of fileIds) {
        const file = checkId(raw);
        const fileRow = this.#db.prepare("SELECT state FROM discard_operation_files WHERE operation_id = ? AND file_id = ?").get(row.source, file);
        const ownRow = this.#db.prepare("SELECT 1 FROM discard_operation_files WHERE operation_id = ? AND file_id = ?").get(restore, file);
        if (fileRow === undefined || ownRow === undefined) throw new AxisError("E_NOT_FOUND", "File not found", { reason: "file_not_found" });
        const from = this.#fileState(row.source, file);
        if (from === "restored") throw conflict("already_restored");
        const seen = this.#db.prepare("SELECT consistent_with AS c FROM discard_operation_files WHERE operation_id = ? AND file_id = ?").get(row.source, file) as { c: string | null };
        // Last observed as neither version: never restorable (section 10.2). `changed`: the bytes are not the discard's.
        if (seen.c === "neither") throw conflict("changed");
        if (from === "not_applied") throw conflict("not_applied");
        if (from === "reserved" || !allowed(FILE_TRANSITIONS, from, "reserved")) throw conflict("operation_busy");
        this.#db.prepare("UPDATE discard_operation_files SET state = 'reserved', reserved_from = ?, reserved_by = ? WHERE operation_id = ? AND file_id = ? AND state = ?").run(from, restore, row.source, file, from);
      }
    });
  }

  /**
   * The end of one reservation while its restore is open: `restored` or `restore_uncertain`, or `back` to the state it was
   * reserved from. Whatever a restore still holds when it ends is resolved by its final or settling transaction.
   */
  resolveReservation(restoreId: string, fileId: string, outcome: "restored" | "restore_uncertain" | "back"): void {
    const restore = checkId(restoreId);
    const file = checkId(fileId);
    if (outcome !== "restored" && outcome !== "restore_uncertain" && outcome !== "back") throw invalid();
    withTransaction(this.#db, () => {
      const row = this.#db.prepare("SELECT f.operation_id AS op FROM discard_operation_files f JOIN discard_operations r ON r.id = f.reserved_by AND r.state = 'open' WHERE f.reserved_by = ? AND f.file_id = ? AND f.state = 'reserved'").get(restore, file) as { op: string } | undefined;
      if (row === undefined) throw notFound();
      this.#resolve(restore, row.op, file, outcome);
    });
  }

  /**
   * Release step 1, the intent (section 9.4): `release` becomes `pending`. Refused `operation_busy` for an open operation,
   * one with a reserved file or an open restore of it; `operation_not_found` for an unknown one. A release already pending
   * or done answers so, changing nothing.
   */
  releaseIntent(opId: string): "pending" | "already_pending" | "already_done" {
    const op = checkId(opId);
    return withTransaction(this.#db, () => {
      const row = this.#db.prepare("SELECT state, release FROM discard_operations WHERE id = ?").get(op) as { state: OperationState; release: string } | undefined;
      if (row === undefined) throw notFound();
      if (row.release === "pending") return "already_pending";
      if (row.release === "done") return "already_done";
      if (row.state === "open") throw conflict("operation_busy");
      const busy = this.#db.prepare("SELECT 1 FROM discard_operation_files WHERE operation_id = ? AND state = 'reserved' UNION ALL SELECT 1 FROM discard_operations WHERE source_operation_id = ? AND state = 'open' LIMIT 1").get(op, op);
      if (busy !== undefined) throw conflict("operation_busy");
      try {
        this.#db.prepare("UPDATE discard_operations SET release = 'pending', updated_at = ? WHERE id = ? AND release = 'none'").run(this.#ts(), op);
      } catch (e) {
        if (/UNIQUE constraint failed: discard_operations\.workspace_id/.test(message(e))) throw conflict("operation_busy");
        throw e;
      }
      return "pending";
    });
  }

  /** Release step 3, the finalisation: `done`, and the operation's bytes leave its workspace's quota. */
  releaseDone(opId: string): void {
    const op = checkId(opId);
    withTransaction(this.#db, () => {
      const changed = Number(this.#db.prepare("UPDATE discard_operations SET release = 'done', bytes = 0, updated_at = ? WHERE id = ? AND release = 'pending'").run(this.#ts(), op).changes);
      if (changed === 0) throw conflict("not_allowed");
    });
  }
}
