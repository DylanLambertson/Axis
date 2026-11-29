// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard core (DC-4c; docs/design/discard-hunks.md sections 9 and 10): the publication order of a discard or a restore,
// its audit rows, the quotas and the digest-checked read of a backup. Not served: DC-4f's predicate wires it. The order is
// the invariant:
//   1. checks and quotas, before any effect (the workspace READY; 16 MiB per operation; 256 MiB and 1,000 retained per
//      workspace, counting the store's orphan blobs);
//   2. every blob put durably and read back by the store;
//   3. ONE transaction: the journal's operation and files (and a restore's reservation) with the `start` audit row through
//      the sealed writer. The audit log shares the journal's database handle, so this is one SQLite transaction: a sealed
//      or failing audit rolls the whole intent back.
// Every argument is checked before step 2, and a refusal or failure after it removes what was put, so a refused intent
// leaves no blob; a crash after step 2 leaves orphan blobs, deleted by the next start's sweep. A journal row never exists
// without its blob. The workspace state and the journal's side of the quota are checked again inside the transaction;
// the orphan side is read before the blobs (DC-4f's project mutex keeps one discard per workspace at a time).
import { randomBytes } from "node:crypto";
import type { AuditEventInput } from "@axis/audit";
import { contentDigest } from "@axis/broker";
import type { FileState, Journal } from "@axis/journal";
import type { BackupStore } from "../bindings/backup-store.js";
import { closed, discardError, unavailable } from "./errors.js";

export const WORKSPACE_BYTES = 256 * 1024 * 1024;
export const WORKSPACE_OPERATIONS = 1_000;
export const OPERATION_BYTES = 16 * 1024 * 1024;
export const FILE_BYTES = 1024 * 1024;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isBytes = (v: unknown): v is Uint8Array => Object.prototype.toString.call(v) === "[object Uint8Array]";

export interface DiscardCoreDeps {
  readonly journal: Pick<Journal, "discards" | "discardReads" | "getWorkspace">;
  /** The SEALED writer (`compose.ts` composerWriter): refuses after shutdown began. It shares the journal's database. */
  readonly audit: { append(e: AuditEventInput): unknown };
  /** `(fn) => withTransaction(db, fn)` on the journal's database; nested calls join it. */
  readonly transact: <T>(fn: () => T) => T;
  readonly store: Pick<BackupStore, "put" | "read" | "remove" | "usage">;
  /** Tests: deterministic ids. Production: the CSPRNG. */
  readonly random?: (n: number) => Uint8Array;
}
export interface DiscardFile {
  /** Journal-private: stored in the journal only, never in a reply or an audit row. */
  readonly path: string;
  /** The bytes the discard replaces: backed up before anything is recorded. */
  readonly before: Uint8Array;
  readonly afterDigest: string;
}
export interface DiscardIntent {
  readonly workspaceId: string;
  readonly hunkCount: number;
  /** The scanner's findings: only the count, in the audit row; the journal keeps a flag. */
  readonly secretFindingCount: number;
  readonly files: readonly DiscardFile[];
}
export interface RestoreIntent {
  readonly workspaceId: string;
  readonly sourceOperationId: string;
  readonly fileIds: readonly string[];
  readonly acceptUncertain?: boolean;
}
export type FileStep = "replacing" | "written" | "possibly_written" | "not_applied";

const ACTIONS = { discard: "worktree.discard_hunks", restore: "worktree.restore_backup" } as const;
const COUNT_KEYS: Readonly<Record<FileState, string | undefined>> = Object.freeze({
  pending: undefined, replacing: undefined, written: "written", possibly_written: "possiblyWritten", not_applied: "notApplied",
  uncertain: "uncertain", reserved: undefined, restored: undefined, restore_uncertain: undefined,
});

export function createDiscardCore(deps: DiscardCoreDeps) {
  const random = deps.random ?? ((n: number) => randomBytes(n));
  const newId = (): string => Buffer.from(random(16)).toString("base64url");
  const { journal, transact } = deps;

  /** The `phase` audit row of one operation: ids and counts only (section 10.4). */
  const auditRow = (opId: string, phase: "start" | "done" | "partial" | "reconciled", secretFindingCount = 0): void => {
    const d = journal.discardReads.detail(opId);
    if (d === undefined) throw discardError("operation_not_found");
    const counts: Record<string, number> = {};
    for (const f of d.files) {
      const key = COUNT_KEYS[f.state];
      if (key !== undefined) counts[key] = (counts[key] ?? 0) + 1;
    }
    deps.audit.append({
      actor: "user",
      action: ACTIONS[d.operation.kind],
      target: `workspace:${d.operation.workspaceId}`,
      outcome: phase === "start" || phase === "done" ? "success" : "failure",
      payload: { workspaceId: d.operation.workspaceId, operationId: opId, fileCount: d.operation.fileCount, hunkCount: d.operation.hunkCount, phase, ...counts, lostChangeCount: d.operation.lostChangeCount, secretFindingCount },
    });
  };
  /** The workspace exists and is READY (a missing one answers the same, so an id is not probed; DC-4d sets the wire code). */
  /** Every argument of a discard, checked before any effect: nothing the journal would refuse may reach the store. */
  const validDiscard = (req: DiscardIntent): void => {
    const ok =
      Array.isArray(req.files) && req.files.length > 0 && req.files.length <= 200 &&
      Number.isSafeInteger(req.secretFindingCount) && req.secretFindingCount >= 0 &&
      Number.isSafeInteger(req.hunkCount) && req.hunkCount >= 1 && req.hunkCount <= 100_000 &&
      req.files.every((f) => typeof f.path === "string" && f.path.length > 0 && f.path.length <= 4096 && !f.path.includes("\0") && typeof f.afterDigest === "string" && DIGEST.test(f.afterDigest) && isBytes(f.before)) &&
      new Set(req.files.map((f) => f.path)).size === req.files.length;
    if (!ok) throw discardError("not_allowed");
    if (req.files.some((f) => f.before.byteLength > FILE_BYTES)) throw discardError("backup_quota");
  };
  /** The journal's side of the workspace quota, again inside the intent's transaction (another call may have committed since). */
  const journalQuota = (workspaceId: string, adding: number): void => {
    const kept = journal.discardReads.retained(workspaceId);
    if (kept.operations + 1 > WORKSPACE_OPERATIONS || kept.bytes + adding > WORKSPACE_BYTES) throw discardError("backup_quota");
  };
  const ready = (workspaceId: string): void => {
    const w = typeof workspaceId === "string" ? journal.getWorkspace(workspaceId) : undefined;
    if (w === undefined || w.state !== "READY") throw discardError("workspace_not_ready");
  };
  /** Section 9.3's workspace quotas, before any effect: the journal's retained bytes and operations, plus every orphan blob. */
  const quotas = async (workspaceId: string, adding: number): Promise<void> => {
    const usage = await deps.store.usage().catch(() => Promise.reject(unavailable()));
    let orphans = 0;
    for (const [op, bytes] of usage) if (!journal.discardReads.isLive(op)) orphans += bytes;
    const kept = journal.discardReads.retained(workspaceId);
    if (kept.operations + 1 > WORKSPACE_OPERATIONS || kept.bytes + orphans + adding > WORKSPACE_BYTES) throw discardError("backup_quota");
  };

  return {
    /** A discard's intent: checks and quotas, the blobs, then one transaction (operation, files, start audit). */
    async beginDiscard(req: DiscardIntent): Promise<{ readonly operationId: string; readonly fileIds: readonly string[] }> {
      const operationId = newId();
      const put: string[] = [];
      try {
        ready(req.workspaceId);
        validDiscard(req);
        const files = req.files.map((f) => {
          const before = new Uint8Array(f.before.byteLength);
          before.set(f.before); // a private copy, read once
          return { fileId: newId(), path: f.path, before, afterDigest: f.afterDigest };
        });
        const bytes = files.reduce((n, f) => n + f.before.length, 0);
        if (bytes > OPERATION_BYTES) throw discardError("backup_quota");
        await quotas(req.workspaceId, bytes);
        for (const f of files) {
          await deps.store.put(operationId, f.fileId, f.before);
          put.push(f.fileId);
        }
        transact(() => {
          ready(req.workspaceId); // again: the awaits above let the workspace move on
          journalQuota(req.workspaceId, bytes);
          journal.discards.begin({
            id: operationId, workspaceId: req.workspaceId, kind: "discard", secretInBackup: req.secretFindingCount > 0, hunkCount: req.hunkCount,
            files: files.map((f) => ({ fileId: f.fileId, path: f.path, beforeDigest: contentDigest(f.before), afterDigest: f.afterDigest, bytes: f.before.length })),
          });
          auditRow(operationId, "start", req.secretFindingCount);
        });
        return { operationId, fileIds: files.map((f) => f.fileId) };
      } catch (e) {
        // Nothing was recorded: remove what was put (best effort; a blob left by a failed removal is an orphan for the sweep).
        for (const f of put) await deps.store.remove(operationId, f).catch(() => undefined);
        throw closed(e);
      }
    },

    /**
     * A restore's intent: its own file rows are built from the SOURCE discard's rows (its path; the source's after digest
     * as what the file holds now, its before digest as what the restore writes), never from the request. The reservation
     * is taken in the same transaction. An uncertain or restore_uncertain file needs `acceptUncertain`.
     */
    beginRestore(req: RestoreIntent): { readonly operationId: string } {
      try {
        ready(req.workspaceId);
        const source = journal.discardReads.detail(req.sourceOperationId);
        if (source === undefined || source.operation.kind !== "discard" || source.operation.workspaceId !== req.workspaceId) throw discardError("operation_not_found");
        if (source.operation.release !== "none") throw discardError("backup_released");
        if (!Array.isArray(req.fileIds) || req.fileIds.length === 0) throw discardError("not_allowed");
        const rows = new Map(journal.discardReads.privateFiles(req.sourceOperationId).map((f) => [f.fileId, f]));
        const picked = req.fileIds.map((id) => {
          const row = typeof id === "string" ? rows.get(id) : undefined;
          if (row === undefined) throw discardError("file_not_found");
          if ((row.state === "uncertain" || row.state === "restore_uncertain") && req.acceptUncertain !== true) throw discardError("uncertain_needs_decision");
          return { fileId: row.fileId, path: row.path, beforeDigest: row.afterDigest, afterDigest: row.beforeDigest, bytes: 0 };
        });
        const operationId = newId();
        transact(() => {
          journal.discards.begin({ id: operationId, workspaceId: req.workspaceId, kind: "restore", sourceOperationId: req.sourceOperationId, secretInBackup: false, hunkCount: picked.length, files: picked });
          journal.discards.reserve(operationId, picked.map((f) => f.fileId));
          auditRow(operationId, "start");
        });
        return { operationId };
      } catch (e) {
        throw closed(e);
      }
    },

    /** One file's step (no audit row: the final or settling transaction counts them). */
    mark(opId: string, fileId: string, step: FileStep, lostChange = false): void {
      try {
        transact(() => journal.discards.markFile(opId, fileId, step, lostChange));
      } catch (e) {
        throw closed(e);
      }
    },

    /** The final transaction of a call that ran to its end, with its `done` or `partial` audit row. */
    finish(opId: string): "done" | "partial" | "reconciled" | "open" {
      try {
        return transact(() => {
          const to = journal.discards.finish(opId);
          auditRow(opId, to === "done" ? "done" : "partial");
          return to;
        });
      } catch (e) {
        throw closed(e);
      }
    },

    /** Settlement of one operation with its `reconciled` audit row; a terminal operation is a no-op (false). */
    settle(opId: string, observe: (fileId: string) => "after" | "before" | "neither"): boolean {
      try {
        return transact(() => {
          const changed = journal.discards.settle(opId, observe);
          if (changed) auditRow(opId, "reconciled");
          return changed;
        });
      } catch (e) {
        throw closed(e);
      }
    },

    /**
     * A discard's backed-up bytes for one file, checked against the journal's before digest. Under a pending release the
     * blob may already be overwritten (all zero) or gone: `release_pending`, never `backup_missing`.
     */
    async readBlob(opId: string, fileId: string): Promise<Uint8Array> {
      try {
        const d = journal.discardReads.detail(opId);
        if (d === undefined || d.operation.kind !== "discard") throw discardError("operation_not_found");
        if (d.operation.release === "pending") throw discardError("release_pending");
        if (d.operation.release === "done") throw discardError("backup_released");
        const row = journal.discardReads.privateFiles(opId).find((f) => f.fileId === fileId);
        if (row === undefined) throw discardError("file_not_found");
        const bytes = await deps.store.read(opId, fileId).catch((e: unknown) => {
          // Only the store saying the blob is gone is a lost backup; anything else (unavailable, lock lost) is the store's.
          if ((e as { reason?: unknown } | null)?.reason !== "backup_missing") throw unavailable();
          return undefined;
        });
        // Read again after the store: a release that began meanwhile explains a missing or zeroed blob.
        const now = journal.discardReads.detail(opId)?.operation.release;
        if (now === "done") throw discardError("backup_released");
        if (now !== "none") throw discardError("release_pending");
        if (bytes === undefined || contentDigest(bytes) !== row.beforeDigest) throw discardError("backup_missing");
        return bytes;
      } catch (e) {
        throw closed(e);
      }
    },
  };
}
export type DiscardCore = ReturnType<typeof createDiscardCore>;
