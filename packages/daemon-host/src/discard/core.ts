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
// Every argument is read once and checked before step 2, and a refusal or failure after it (the journal's busy check
// included) removes what was put, so a refused intent leaves no blob; a crash after step 2 leaves orphan blobs, deleted
// by the next start's sweep. A journal row never exists without its blob. The workspace state and the journal's side of the quota are checked again inside the transaction;
// the orphan side is read before the blobs (DC-4f's project mutex keeps one discard per workspace at a time).
import { randomBytes } from "node:crypto";
import { AxisError, type AuditEventInput } from "@axis/audit";
import { OPERATION_ID, type FileState, type Journal } from "@axis/journal";
import { contentDigest, type BackupStore } from "../bindings/backup-store.js";
import { consumeTicket } from "../gate/project-trust.js";
import { closed, discardError, internal, unavailable } from "./errors.js";

export const WORKSPACE_BYTES = 256 * 1024 * 1024;
export const WORKSPACE_OPERATIONS = 1_000;
export const OPERATION_BYTES = 16 * 1024 * 1024;
export const FILE_BYTES = 1024 * 1024;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const TYPED = Object.getPrototypeOf(Uint8Array.prototype) as object;
/** The intrinsic brand check (%TypedArray%.prototype[@@toStringTag]): undefined for anything not a real typed array. */
const brandOf = Object.getOwnPropertyDescriptor(TYPED, Symbol.toStringTag)?.get as (this: unknown) => string | undefined;
const byteLengthOf = Object.getOwnPropertyDescriptor(TYPED, "byteLength")?.get as (this: unknown) => number;
/** A private copy of a real Uint8Array's own bytes (no own or inherited getter consulted), or undefined. */
const copyBytes = (v: unknown, max: number): Uint8Array | "too_large" | undefined => {
  try {
    if (brandOf.call(v) !== "Uint8Array") return undefined;
    const n = byteLengthOf.call(v);
    if (n > max) return "too_large";
    const out = new Uint8Array(n);
    out.set(v as Uint8Array); // reads the internal slots; a source that grew past n throws
    return out;
  } catch {
    return undefined;
  }
};
interface Snapshot { readonly path: string; readonly afterDigest: string; readonly before: Uint8Array }

export interface DiscardCoreDeps {
  readonly journal: Pick<Journal, "discards" | "discardReads" | "getWorkspace">;
  /** The SEALED writer (`compose.ts` composerWriter): refuses after shutdown began. It shares the journal's database. */
  readonly audit: { append(e: AuditEventInput): unknown };
  /** `(fn) => withTransaction(db, fn)` on the journal's database; nested calls join it. */
  readonly transact: <T>(fn: () => T) => T;
  readonly store: Pick<BackupStore, "put" | "read" | "remove" | "usage" | "sweepState">;
  /** Tests: deterministic ids. Production: the CSPRNG. */
  readonly random?: (n: number) => Uint8Array;
  /** The project trust gate's own clock (the host's monotonic milliseconds), against which a ticket's age is judged. */
  readonly now: () => number;
}
export interface DiscardFile {
  /** Journal-private: stored in the journal only, never in a reply or an audit row. */
  readonly path: string;
  /** The bytes the discard replaces: backed up before anything is recorded. */
  readonly before: Uint8Array;
  readonly afterDigest: string;
}
export interface DiscardIntent {
  /**
   * The project trust gate's ticket for this workspace's project and this workspace, spent as the first statement of
   * `beginDiscard`, before any read, quota or put: a spent, stale or foreign one refuses `untrusted` with nothing done.
   */
  readonly ticket: unknown;
  /**
   * The trust conditions that can be read synchronously (the journal's trust record, T1, and the registry's revoke, T4),
   * read again INSIDE the intent's transaction: false (or a throw) refuses `untrusted` and rolls the intent back, its blobs
   * removed. The asynchronous ones (T2, W, T3) are the accepted window from the gate's admission to the commit.
   */
  readonly stillTrusted: () => boolean;
  /** The call's signal: checked once more after the quota reads, the last point before the first blob. */
  readonly signal?: AbortSignal;
  readonly workspaceId: string;
  readonly hunkCount: number;
  /** The scanner's findings: only the count, in the audit row; the journal keeps a flag. */
  readonly secretFindingCount: number;
  readonly files: readonly DiscardFile[];
}
export interface RestoreIntent {
  /** As a discard's: spent as the first statement of `beginRestore`, before anything else. */
  readonly ticket: unknown;
  /** As a discard's: T1 and T4 read again inside the restore's intent transaction. */
  readonly stillTrusted: () => boolean;
  readonly workspaceId: string;
  readonly sourceOperationId: string;
  readonly fileIds: readonly string[];
  readonly acceptUncertain?: boolean;
}
/**
 * What the sweep of an operation's directories did, for its closing row: the files it removed (a count, never an
 * attempt) and those it found but could not remove (`sweepLeft`, when any), or that it could not run. Absent: no sweep.
 */
export type SweepOutcome = { readonly removed: number; readonly left?: number } | "failed";
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const sweepPayload = (s: SweepOutcome | undefined): Record<string, number> =>
  s === undefined ? {} : s === "failed" || !count(s.removed) ? { sweepFailed: 1 } : { sweptCount: s.removed, ...(count(s.left) && s.left > 0 ? { sweepLeft: s.left } : {}) };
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
  /**
   * This core's intents between their first blob and their transaction: their blobs are counted by their own `adding`.
   * The set lives in this core, so DC-4f builds ONE core per backup store.
   */
  const inFlight = new Set<string>();
  /** An id from a caller, checked as a primitive of its exact pattern before any journal call: a mistake is `not_allowed`. */
  const id = (v: unknown): string => {
    if (typeof v !== "string" || !OPERATION_ID.test(v)) throw discardError("not_allowed");
    return v;
  };

  /** The `phase` audit row of one operation: ids and counts only (section 10.4); the finding count on the start row only. */
  const auditRow = (opId: string, phase: "start" | "done" | "partial" | "reconciled", actor: "user" | "daemon", secretFindingCount?: number, sweep?: SweepOutcome): void => {
    const d = journal.discardReads.detail(opId);
    if (d === undefined) throw discardError("operation_not_found");
    const counts: Record<string, number> = {};
    for (const f of d.files) {
      const key = COUNT_KEYS[f.state];
      if (key !== undefined) counts[key] = (counts[key] ?? 0) + 1;
    }
    deps.audit.append({
      actor,
      action: ACTIONS[d.operation.kind],
      target: `workspace:${d.operation.workspaceId}`,
      outcome: phase === "start" || phase === "done" ? "success" : "failure",
      payload: {
        workspaceId: d.operation.workspaceId, operationId: opId, fileCount: d.operation.fileCount, hunkCount: d.operation.hunkCount, phase, ...counts,
        lostChangeCount: d.operation.lostChangeCount, ...(secretFindingCount === undefined ? {} : { secretFindingCount }), ...sweepPayload(sweep),
      },
    });
  };
  /** The store's startup sweep must have ended `done`: a call before it would start the store and disable the sweep. */
  const swept = (): void => {
    if (deps.store.sweepState() !== "done") throw unavailable();
  };
  /**
   * A discard's request, read ONCE into private plain data and checked before any effect: each top-level field once, the
   * files array by one length read and an indexed loop, each file's fields once, its backup branded and copied from its
   * internal slots. Nothing the journal would refuse reaches the store. (The workspace's busy state is the journal's,
   * checked in the intent's transaction; a refusal there removes the blobs.)
   */
  const snapshot = (req: DiscardIntent, workspaceId: unknown): { workspaceId: string; hunkCount: number; secretFindingCount: number; files: Snapshot[] } => {
    if (req === null || typeof req !== "object") throw discardError("not_allowed");
    const { hunkCount, secretFindingCount, files } = req as { hunkCount: unknown; secretFindingCount: unknown; files: unknown };
    if (typeof workspaceId !== "string") throw discardError("workspace_not_ready");
    if (typeof secretFindingCount !== "number" || !Number.isSafeInteger(secretFindingCount) || secretFindingCount < 0) throw discardError("not_allowed");
    if (typeof hunkCount !== "number" || !Number.isSafeInteger(hunkCount) || hunkCount < 1 || hunkCount > 100_000) throw discardError("not_allowed");
    if (!Array.isArray(files)) throw discardError("not_allowed");
    const n: unknown = files.length;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > 200) throw discardError("not_allowed");
    const out: Snapshot[] = [];
    for (let i = 0; i < n; i++) {
      const f: unknown = files[i];
      if (f === null || typeof f !== "object") throw discardError("not_allowed"); // a hole, null, a scalar
      const { path, afterDigest, before } = f as { path: unknown; afterDigest: unknown; before: unknown };
      if (typeof path !== "string" || path.length === 0 || path.length > 4096 || path.includes("\0") || !(path as unknown as { isWellFormed(): boolean }).isWellFormed()) throw discardError("not_allowed");
      if (typeof afterDigest !== "string" || !DIGEST.test(afterDigest)) throw discardError("not_allowed");
      const bytes = copyBytes(before, FILE_BYTES);
      if (bytes === "too_large") throw discardError("backup_quota");
      if (bytes === undefined) throw discardError("not_allowed");
      out.push({ path, afterDigest, before: bytes });
    }
    if (new Set(out.map((f) => f.path)).size !== out.length) throw discardError("not_allowed");
    return { workspaceId, hunkCount, secretFindingCount, files: out };
  };
  /** The journal's side of the workspace quota, again inside the intent's transaction (another call may have committed since). */
  const journalQuota = (workspaceId: string, adding: number): void => {
    const kept = journal.discardReads.retained(workspaceId);
    if (kept.operations + 1 > WORKSPACE_OPERATIONS || kept.bytes + adding > WORKSPACE_BYTES) throw discardError("backup_quota");
  };
  /** The workspace exists and is READY (a missing one answers the same, so an id is not probed; DC-4d sets the wire code). */
  const ready = (workspaceId: string): void => {
    const w = journal.getWorkspace(workspaceId);
    if (w === undefined || w.state !== "READY") throw discardError("workspace_not_ready");
  };
  /**
   * Section 9.3's workspace quotas, before any effect: the journal's retained bytes and operations, plus every orphan blob
   * (an operation with no live journal row, and not one of this core's intents in flight, which count by their `adding`).
   */
  const quotas = async (workspaceId: string, adding: number): Promise<void> => {
    const usage = await deps.store.usage().catch(() => Promise.reject(unavailable()));
    let orphans = 0;
    for (const [op, bytes] of usage) {
      if (!Number.isFinite(bytes) || bytes < 0) throw unavailable();
      if (!inFlight.has(op) && !journal.discardReads.isLive(op)) orphans += bytes;
    }
    const kept = journal.discardReads.retained(workspaceId);
    if (kept.operations + 1 > WORKSPACE_OPERATIONS || kept.bytes + orphans + adding > WORKSPACE_BYTES) throw discardError("backup_quota");
  };

  /**
   * An intent's trust, first: the ticket, the workspace and the trust check read ONCE from the request, the ticket spent
   * for the workspace's project before anything else is done (a spent, stale or foreign one is `untrusted`), and the
   * synchronous re-check (T1, T4) returned for the intent's transaction: anything but `true`, or a throw, is `untrusted`.
   */
  const spendTicket = (req: unknown): { readonly ws: unknown; readonly trusted: () => void; readonly signal: unknown } => {
    const { ticket, stillTrusted, workspaceId: ws, signal } = (req ?? {}) as { ticket?: unknown; stillTrusted?: unknown; workspaceId?: unknown; signal?: unknown };
    try {
      const projectId = typeof ws === "string" ? journal.getWorkspace(ws)?.projectId : undefined;
      consumeTicket(ticket, { projectId: projectId ?? "", ...(typeof ws === "string" ? { workspaceId: ws } : {}) }, deps.now);
    } catch {
      throw discardError("untrusted");
    }
    if (typeof stillTrusted !== "function") throw discardError("untrusted");
    const trusted = (): void => {
      let ok: unknown = false;
      try {
        ok = (stillTrusted as () => unknown)();
      } catch {
        ok = false;
      }
      if (ok !== true) throw discardError("untrusted");
    };
    return { ws, trusted, signal };
  };

  return {
    /** A discard's intent: checks and quotas, the blobs, then one transaction (operation, files, start audit). */
    async beginDiscard(req: DiscardIntent): Promise<{ readonly operationId: string; readonly fileIds: readonly string[] }> {
      // The ticket first: read once with the workspace and the trust check, and spent before anything else is done.
      const { ws, trusted, signal } = spendTicket(req);
      const aborted = (): boolean => signal instanceof AbortSignal && signal.aborted;
      const operationId = newId();
      const put: string[] = [];
      try {
        trusted(); // a revoke already recorded refuses before any put, not after them
        swept();
        const r = snapshot(req, ws);
        ready(r.workspaceId);
        const files = r.files.map((f) => ({ ...f, fileId: newId() }));
        const bytes = files.reduce((n, f) => n + f.before.length, 0);
        if (bytes > OPERATION_BYTES) throw discardError("backup_quota");
        await quotas(r.workspaceId, bytes);
        // The last cancellation point: after the store's usage read, before the first blob.
        if (aborted()) throw new AxisError("E_CANCELLED", "The discard was cancelled");
        inFlight.add(operationId);
        for (const f of files) {
          const stored = await deps.store.put(operationId, f.fileId, f.before);
          put.push(f.fileId);
          if (stored.digest !== contentDigest(f.before)) throw internal(); // the store wrote other bytes than these
        }
        transact(() => {
          trusted(); // T1 and T4 again, inside the intent: a revoke recorded since the gate rolls it back
          ready(r.workspaceId); // again: the awaits above let the workspace move on
          journalQuota(r.workspaceId, bytes);
          journal.discards.begin({
            id: operationId, workspaceId: r.workspaceId, kind: "discard", secretInBackup: r.secretFindingCount > 0, hunkCount: r.hunkCount,
            files: files.map((f) => ({ fileId: f.fileId, path: f.path, beforeDigest: contentDigest(f.before), afterDigest: f.afterDigest, bytes: f.before.length })),
          });
          auditRow(operationId, "start", "user", r.secretFindingCount);
        });
        return { operationId, fileIds: files.map((f) => f.fileId) };
      } catch (e) {
        // Nothing was recorded: remove what was put (best effort; a blob left by a failed removal is an orphan for the sweep).
        // The id leaves the in-flight set first, so its blobs count as orphans while they are being removed.
        inFlight.delete(operationId);
        for (const f of put) await deps.store.remove(operationId, f).catch(() => undefined);
        throw closed(e);
      } finally {
        inFlight.delete(operationId);
      }
    },

    /**
     * A restore's intent: its own file rows are built from the SOURCE discard's rows (its path; the source's after digest
     * as what the file holds now, its before digest as what the restore writes; no blob of its own), never from the
     * request. The reservation is taken in the same transaction. An uncertain or restore_uncertain file needs
     * `acceptUncertain: true`.
     */
    beginRestore(req: RestoreIntent): { readonly operationId: string } {
      // The ticket first, as a discard's: spent before anything else is done.
      const { ws: workspaceId, trusted } = spendTicket(req);
      try {
        swept();
        if (req === null || typeof req !== "object") throw discardError("not_allowed");
        const { sourceOperationId, fileIds, acceptUncertain } = req as { sourceOperationId: unknown; fileIds: unknown; acceptUncertain: unknown };
        if (typeof workspaceId !== "string") throw discardError("workspace_not_ready");
        ready(workspaceId);
        const sourceOpId = id(sourceOperationId);
        const source = journal.discardReads.detail(sourceOpId);
        if (source === undefined || source.operation.kind !== "discard" || source.operation.workspaceId !== workspaceId) throw discardError("operation_not_found");
        // One internal vocabulary with readBlob: going is `release_pending`, gone is `backup_released` (both
        // `backup_released` at the wire).
        if (source.operation.release === "pending") throw discardError("release_pending");
        if (source.operation.release !== "none") throw discardError("backup_released");
        if (!Array.isArray(fileIds)) throw discardError("not_allowed");
        const n: unknown = fileIds.length;
        if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > 200) throw discardError("not_allowed");
        const rows = new Map(journal.discardReads.privateFiles(sourceOpId).map((f) => [f.fileId, f]));
        const picked: { fileId: string; path: string; beforeDigest: string; afterDigest: string; bytes: number }[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < n; i++) {
          const fileId = id(fileIds[i]);
          if (seen.has(fileId)) throw discardError("not_allowed"); // one file named twice
          seen.add(fileId);
          const row = rows.get(fileId);
          if (row === undefined) throw discardError("file_not_found");
          if ((row.state === "uncertain" || row.state === "restore_uncertain") && acceptUncertain !== true) throw discardError("uncertain_needs_decision");
          picked.push({ fileId: row.fileId, path: row.path, beforeDigest: row.afterDigest, afterDigest: row.beforeDigest, bytes: 0 });
        }
        const operationId = newId();
        transact(() => {
          trusted(); // T1 and T4 again, inside the restore's intent
          ready(workspaceId);
          journal.discards.begin({ id: operationId, workspaceId, kind: "restore", sourceOperationId: sourceOpId, secretInBackup: false, hunkCount: picked.length, files: picked });
          journal.discards.reserve(operationId, picked.map((f) => f.fileId));
          auditRow(operationId, "start", "user");
        });
        return { operationId };
      } catch (e) {
        throw closed(e);
      }
    },

    /** One file's step (no audit row: the final or settling transaction counts them). */
    mark(opId: string, fileId: string, step: FileStep, lostChange = false): void {
      try {
        const op = id(opId);
        const file = id(fileId);
        transact(() => journal.discards.markFile(op, file, step, lostChange));
      } catch (e) {
        throw closed(e);
      }
    },

    /** The final transaction of a call that ran to its end, with its `done` or `partial` audit row, by the user. */
    finish(opId: string, sweep?: SweepOutcome): "done" | "partial" | "reconciled" | "open" {
      try {
        const op = id(opId);
        return transact(() => {
          const to = journal.discards.finish(op);
          auditRow(op, to === "done" ? "done" : "partial", "user", undefined, sweep);
          return to;
        });
      } catch (e) {
        throw closed(e);
      }
    },

    /**
     * Settlement of one operation with its `reconciled` audit row, by the daemon (startup and live settlement are its own
     * acts); a terminal operation is a no-op (false). `sweptCount`: the crash leftovers removed in its directories, a count.
     */
    settle(opId: string, observe: (fileId: string) => "after" | "before" | "neither", sweep?: SweepOutcome, actor: "user" | "daemon" = "daemon"): boolean {
      try {
        const op = id(opId);
        return transact(() => {
          const changed = journal.discards.settle(op, observe);
          if (changed) auditRow(op, "reconciled", actor === "user" ? "user" : "daemon", undefined, sweep);
          return changed;
        });
      } catch (e) {
        throw closed(e);
      }
    },

    /**
     * The backed-up bytes a restore writes: those of the source file this restore reserved, in this workspace, checked
     * against the journal's before digest. Anything else is `not_allowed`. (An open restore blocks its source's release, so
     * a reserved file's blob is never under a pending release; the release state is checked again after the store anyway.)
     */
    async readBlob(workspaceId: string, restoreOperationId: string, fileId: string): Promise<Uint8Array> {
      try {
        swept();
        const restore = journal.discardReads.detail(id(restoreOperationId));
        if (restore === undefined || restore.operation.kind !== "restore" || restore.operation.state !== "open" || restore.operation.workspaceId !== workspaceId) throw discardError("not_allowed");
        const sourceId = restore.operation.sourceOperationId;
        if (sourceId === null || journal.discardReads.reservedBy(sourceId, id(fileId)) !== restoreOperationId) throw discardError("not_allowed");
        const row = journal.discardReads.privateFiles(sourceId).find((f) => f.fileId === fileId);
        if (row === undefined) throw discardError("file_not_found");
        let storeFailed = false;
        const bytes = await deps.store.read(sourceId, fileId).catch((e: unknown) => {
          // The store saying the blob is gone, or bigger than any blob it wrote, is a lost backup; anything else is the store's.
          const why = (e as { reason?: unknown } | null)?.reason;
          if (why !== "backup_missing" && why !== "too_large") storeFailed = true;
          return undefined;
        });
        const now = journal.discardReads.detail(sourceId)?.operation.release;
        if (now === "done") throw discardError("backup_released");
        if (now !== "none") throw discardError("release_pending");
        if (storeFailed) throw unavailable();
        if (bytes === undefined || contentDigest(bytes) !== row.beforeDigest) throw discardError("backup_missing");
        return bytes;
      } catch (e) {
        throw closed(e);
      }
    },
  };
}
export type DiscardCore = ReturnType<typeof createDiscardCore>;
