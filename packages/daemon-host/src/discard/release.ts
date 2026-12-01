// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The release of a discard's backup (DC-4c; docs/design/discard-hunks.md sections 9.4 and 10.3), in three steps:
//   1. the intent, ONE transaction: the approval hook consumes the caller's tier-4 approval, the journal's release becomes
//      `pending`, and the release's `start` audit row is written. A hook that refuses or throws rolls it all back: nothing
//      is recorded and nothing deleted;
//   2. the deletion, through the store: every blob of the operation overwritten, synced and unlinked;
//   3. the finalisation, ONE transaction: the release becomes `done` (the bytes leave the quota) with its `done` audit row,
//      written exactly once (the journal refuses a second finalisation).
// The intent commits before the first removal, so a crash in between leaves `release: pending` with the blobs intact, and
// settlement repeats steps 2 and 3 from the recorded intent without a new approval.
import { withTransaction, type AuditEventInput, type DatabaseSync } from "@axis/audit";
import { OPERATION_ID, type Journal } from "@axis/journal";
import type { BackupStore } from "../bindings/backup-store.js";
import { closed, discardError } from "./errors.js";
import { removalActor } from "./removal-token.js";

/**
 * The approval of ONE release call, given by DC-4f's tier-4 path (`ChallengeManager.prepare` and its spend,
 * `executeDeferred` in packages/daemon-host/src/gate/approvals-deferred.ts). Called at most once per call, inside the intent's transaction, with the
 * operation it releases; anything but `true` (or a throw) refuses the call and records nothing.
 */
export interface ReleaseApproval {
  consume(operationId: string): boolean;
}

export interface DiscardReleaseDeps {
  readonly journal: Pick<Journal, "discards" | "discardReads" | "getWorkspace">;
  /** The sealed writer, sharing the journal's database (as for the core). */
  readonly audit: { append(e: AuditEventInput): unknown };
  /** The journal handle's transaction pair, from `journalTx(db)` only. */
  readonly tx: JournalTx;
  readonly store: Pick<BackupStore, "remove">;
}

/**
 * One database handle's transactions: `transact` (nested calls join it) and `inTransaction` (true while one is open).
 * A release must start at the top level: inside an open transaction its intent would not be committed when the blobs are
 * removed, and a rollback would leave the blobs gone with no release recorded. Both are built from ONE handle here, so a
 * miswiring cannot check one handle and write through another; the release takes only a pair this factory made.
 */
export interface JournalTx {
  readonly transact: <T>(fn: () => T) => T;
  readonly inTransaction: () => boolean;
}
const minted = new WeakSet<object>();
export function journalTx(db: DatabaseSync): JournalTx {
  const pair: JournalTx = Object.freeze({ transact: <T>(fn: () => T): T => withTransaction(db, fn), inTransaction: () => db.isTransaction });
  minted.add(pair);
  return pair;
}

export function createDiscardRelease(deps: DiscardReleaseDeps) {
  if (!minted.has(deps.tx)) throw new TypeError("the release takes the transaction pair of journalTx(db) only");
  const { journal } = deps;
  const { transact, inTransaction } = deps.tx;
  const row = (workspaceId: string, operationId: string, phase: "start" | "done", actor: "user" | "daemon"): void =>
    void deps.audit.append({ actor, action: "worktree.release_backup", target: `workspace:${workspaceId}`, outcome: "success", payload: { workspaceId, operationId, phase } });
  /** At the top level only, with a well-formed id: anything else is refused before any effect. */
  const entry = (operationId: unknown): string => {
    if (typeof operationId !== "string" || !OPERATION_ID.test(operationId)) throw discardError("not_allowed");
    if (inTransaction()) throw discardError("not_allowed");
    return operationId;
  };
  /** The release state as COMMITTED: read only at the top level, so an uncommitted intent is never taken for one. */
  const committedRelease = (operationId: string): string | undefined => {
    if (inTransaction()) throw discardError("not_allowed");
    return journal.discardReads.detail(operationId)?.operation.release;
  };

  /**
   * Steps 2 and 3 of a recorded intent: delete every blob, then finalise once. Before EACH removal the committed state is
   * read again and must still be `pending`. A blob already gone is a no-op. The `done` row is the caller's: the user's for
   * a release call, the daemon's for settlement.
   */
  /** Completions in flight, by operation: a second one joins the first instead of removing the same blobs again. */
  const completing = new Map<string, Promise<void>>();
  const complete = (operationId: string, actor: "user" | "daemon", rows = true): Promise<void> => {
    const running = completing.get(operationId);
    if (running !== undefined) return running;
    const p = completeOnce(operationId, actor, rows).finally(() => completing.delete(operationId));
    completing.set(operationId, p);
    return p;
  };
  const completeOnce = async (operationId: string, actor: "user" | "daemon", rows: boolean): Promise<void> => {
    const d = journal.discardReads.detail(operationId);
    if (d === undefined || d.operation.kind !== "discard") throw discardError("operation_not_found");
    if (committedRelease(operationId) === "done") return;
    if (committedRelease(operationId) !== "pending") throw discardError("not_allowed");
    for (const f of journal.discardReads.privateFiles(operationId)) {
      const now = committedRelease(operationId);
      if (now === "done") return; // another release instance finished it: released, as this call asked
      if (now !== "pending") throw discardError("not_allowed");
      await deps.store.remove(operationId, f.fileId);
    }
    // The finalisation at the top level too: inside a caller's transaction a rollback could undo the done row after the
    // call answered released.
    if (inTransaction()) throw discardError("not_allowed");
    transact(() => {
      const now = journal.discardReads.detail(operationId)?.operation.release;
      if (now === "done") return; // another settlement finished first: its row is the one
      journal.discards.releaseDone(operationId);
      if (rows) row(d.operation.workspaceId, operationId, "done", actor);
    });
  };

  return {
    /**
     * One release call. The approval is required and consumed once inside the intent's transaction, for an operation
     * that may still be released, or for one whose release is already pending or done (a new call is a new tier-4
     * decision; it records no second intent). Then the deletion and the finalisation. Answers `released: true` once done.
     * The hook's `consume` is read once; it must answer exactly `true`, and a throw is a refusal whatever it throws.
     */
    async releaseBackup(operationId: string, approval: ReleaseApproval | undefined): Promise<{ readonly released: true }> {
      try {
        const op = entry(operationId);
        const consume: unknown = approval !== null && typeof approval === "object" ? (approval as { consume?: unknown }).consume : undefined;
        if (typeof consume !== "function") throw discardError("not_allowed");
        transact(() => {
          const d = journal.discardReads.detail(op);
          if (d === undefined || d.operation.kind !== "discard") throw discardError("operation_not_found");
          // The journal's refusals (busy, not terminal) come first, so no approval is consumed for a call that cannot
          // proceed; the start row is written before the hook, so once the approval is consumed only the commit can fail.
          const state = journal.discards.releaseIntent(op);
          if (state === "pending") row(d.operation.workspaceId, op, "start", "user");
          let answer: unknown;
          try {
            answer = (consume as (id: string) => unknown).call(approval, op);
          } catch {
            throw discardError("not_allowed"); // a throwing hook never chooses the caller's answer
          }
          if (answer !== true) throw discardError("not_allowed");
        });
        await complete(op, "user");
        return { released: true };
      } catch (e) {
        throw closed(e);
      }
    },
    /**
     * A workspace removal's release of one operation (docs/design/discard-workspace-removal.md sections 2 and 3), with
     * no approval: its authority is the removal's live token for this workspace, or startup recovery's `RECOVERY`
     * (`removal-token.ts`; only the removal imports it). Inside the intent's transaction, from the journal: the
     * authority, the workspace still `REMOVING`, the operation a discard of it, and its release `none` (an intent
     * already recorded, by a release call or an interrupted removal, is completed instead; a done one is skipped). An
     * operation that holds bytes gets its `start` and `done` rows, as a release call's; one without gets none (the
     * removal's own row counts it). Answers whether this call recorded the intent.
     */
    async releaseForRemoval(operationId: string, authority: unknown): Promise<"released" | "completed" | "skipped"> {
      try {
        const op = entry(operationId);
        const d = journal.discardReads.detail(op);
        if (d === undefined || d.operation.kind !== "discard") throw discardError("operation_not_found");
        const workspaceId = d.operation.workspaceId;
        const holds = journal.discardReads.privateFiles(op).reduce((n, f) => n + f.bytes, 0) > 0;
        const actor = removalActor(authority, workspaceId);
        if (actor === undefined) throw discardError("not_allowed");
        const recorded = transact((): "released" | "completed" | "skipped" => {
          if (removalActor(authority, workspaceId) !== actor) throw discardError("not_allowed"); // ended meanwhile
          if (journal.getWorkspace(workspaceId)?.state !== "REMOVING") throw discardError("workspace_not_ready");
          const now = journal.discardReads.detail(op)?.operation.release;
          if (now === "done") return "skipped";
          if (now === "pending") return "completed";
          if (journal.discards.releaseIntent(op) !== "pending") throw discardError("not_allowed");
          if (holds) row(workspaceId, op, "start", actor);
          return "released";
        });
        if (recorded !== "skipped") await complete(op, actor, holds);
        return recorded;
      } catch (e) {
        throw closed(e);
      }
    },
    /** Settlement of a recorded intent (startup, or before a conflicting admission): no approval, steps 2 and 3 only. */
    async completePending(operationId: string): Promise<void> {
      try {
        await complete(entry(operationId), "daemon");
      } catch (e) {
        throw closed(e);
      }
    },
  };
}
export type DiscardRelease = ReturnType<typeof createDiscardRelease>;
