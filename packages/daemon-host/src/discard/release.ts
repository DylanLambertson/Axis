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
import type { AuditEventInput } from "@axis/audit";
import { OPERATION_ID, type Journal } from "@axis/journal";
import type { BackupStore } from "../bindings/backup-store.js";
import { closed, discardError } from "./errors.js";

/**
 * The approval of ONE release call, given by DC-4f's tier-4 path (packages/challenge/src/manager.ts:114,
 * packages/daemon-host/src/gate/approvals.ts:269). Called at most once per call, inside the intent's transaction, with the
 * operation it releases; anything but `true` (or a throw) refuses the call and records nothing.
 */
export interface ReleaseApproval {
  consume(operationId: string): boolean;
}

export interface DiscardReleaseDeps {
  readonly journal: Pick<Journal, "discards" | "discardReads">;
  /** The sealed writer, sharing the journal's database (as for the core). */
  readonly audit: { append(e: AuditEventInput): unknown };
  readonly transact: <T>(fn: () => T) => T;
  /**
   * True while a transaction is open on the journal's database handle (`() => db.isTransaction`). A release must start at
   * the top level: inside an open transaction its intent would not be committed when the blobs are removed, and a later
   * rollback would leave the blobs gone with no release recorded.
   */
  readonly inTransaction: () => boolean;
  readonly store: Pick<BackupStore, "remove">;
}

export function createDiscardRelease(deps: DiscardReleaseDeps) {
  const { journal, transact } = deps;
  const row = (workspaceId: string, operationId: string, phase: "start" | "done", actor: "user" | "daemon"): void =>
    void deps.audit.append({ actor, action: "worktree.release_backup", target: `workspace:${workspaceId}`, outcome: "success", payload: { workspaceId, operationId, phase } });
  /** At the top level only, with a well-formed id: anything else is refused before any effect. */
  const entry = (operationId: unknown): string => {
    if (typeof operationId !== "string" || !OPERATION_ID.test(operationId)) throw discardError("not_allowed");
    if (deps.inTransaction()) throw discardError("not_allowed");
    return operationId;
  };
  /** The release state as COMMITTED: read only at the top level, so an uncommitted intent is never taken for one. */
  const committedRelease = (operationId: string): string | undefined => {
    if (deps.inTransaction()) throw discardError("not_allowed");
    return journal.discardReads.detail(operationId)?.operation.release;
  };

  /**
   * Steps 2 and 3 of a recorded intent: delete every blob, then finalise once. Before EACH removal the committed state is
   * read again and must still be `pending`. A blob already gone is a no-op. The `done` row is the caller's: the user's for
   * a release call, the daemon's for settlement.
   */
  /** Completions in flight, by operation: a second one joins the first instead of removing the same blobs again. */
  const completing = new Map<string, Promise<void>>();
  const complete = (operationId: string, actor: "user" | "daemon"): Promise<void> => {
    const running = completing.get(operationId);
    if (running !== undefined) return running;
    const p = completeOnce(operationId, actor).finally(() => completing.delete(operationId));
    completing.set(operationId, p);
    return p;
  };
  const completeOnce = async (operationId: string, actor: "user" | "daemon"): Promise<void> => {
    const d = journal.discardReads.detail(operationId);
    if (d === undefined || d.operation.kind !== "discard") throw discardError("operation_not_found");
    if (committedRelease(operationId) === "done") return;
    if (committedRelease(operationId) !== "pending") throw discardError("not_allowed");
    for (const f of journal.discardReads.privateFiles(operationId)) {
      if (committedRelease(operationId) !== "pending") throw discardError("not_allowed");
      await deps.store.remove(operationId, f.fileId);
    }
    transact(() => {
      const now = journal.discardReads.detail(operationId)?.operation.release;
      if (now === "done") return; // another settlement finished first: its row is the one
      journal.discards.releaseDone(operationId);
      row(d.operation.workspaceId, operationId, "done", actor);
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
