// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A workspace removal's erase of its discard backups (DC-4f, docs/design/discard-workspace-removal.md): run by `remove`
// AFTER git's removal (so a refused git removal never leaves a workspace whose backups are gone), with the project mutex
// already held by its caller. In order, each step's progress committed as it goes, so a call stopped at its budget (or a
// crash) is continued by the next `remove` (with its own tier-4 confirmation) or by startup recovery:
//   R1. live settlement of the workspace's one unresolved operation (a call still running: `operation_busy`);
//   R2. every discard whose release is `none`, oldest first, released through the ONE release with this removal's token
//       (startup recovery: `RECOVERY`); an intent already recorded is completed;
//   R3. every history unit pruned.
// Only this module imports `mintRemovalToken` and `RECOVERY` (a source pin): no request can mint either.
import type { Journal } from "@axis/journal";
import { worktreeFailure } from "../worktrees/errors.js";
import { endRemovalToken, mintRemovalToken, RECOVERY } from "./removal-token.js";
import type { DiscardRelease } from "./release.js";
import type { RunningRegistry } from "./running.js";
import type { DiscardSettlement } from "./settle.js";

export interface DiscardRemovalDeps {
  readonly journal: Pick<Journal, "discardReads">;
  readonly settlement: Pick<DiscardSettlement, "settleWorkspace">;
  readonly release: Pick<DiscardRelease, "releaseForRemoval">;
  readonly running: Pick<RunningRegistry, "has">;
  /** The monotonic clock of the budget (ms). */
  readonly now?: () => number;
}

/** What one call did: whether everything is erased, and what THIS call released and pruned. */
export interface ErasedCounts {
  readonly done: boolean;
  readonly releasedCount: number;
  readonly prunedCount: number;
}

/** How long one call may erase before it stops with `done: false` (under `remove`'s own 30 s deadline). */
export const REMOVAL_BUDGET_MS = 20_000;

/** The erase itself, shared by a request's removal (with a token) and startup recovery (with `RECOVERY`). */
function eraser(deps: DiscardRemovalDeps) {
  const { journal } = deps;
  const now = deps.now ?? (() => performance.now());

  /** The workspace's discards whose release is still to make (none) or to finish (pending), oldest first. */
  const toRelease = (workspaceId: string): string[] => {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = journal.discardReads.list(workspaceId, cursor === undefined ? {} : { cursor });
      for (const o of page.items) if (o.kind === "discard" && o.release !== "done") ids.push(o.operationId);
      if (page.next === null) break;
      cursor = page.next;
    }
    return ids.reverse();
  };

  const run = async (workspaceId: string, authority: unknown, signal: AbortSignal, budgetMs: number): Promise<ErasedCounts> => {
    const ends = now() + budgetMs;
    const out = (done: boolean, releasedCount: number, prunedCount: number): ErasedCounts => ({ done, releasedCount, prunedCount });
    let released = 0;
    let pruned = 0;
    // R1: the one unresolved operation settled (a call of this process still running it refuses the removal).
    await deps.settlement.settleWorkspace(workspaceId, () => deps.running.has(workspaceId));
    // R2: release, serially (the one-unresolved-operation rule holds throughout).
    for (const op of toRelease(workspaceId)) {
      if (signal.aborted || now() >= ends) return out(false, released, pruned);
      const r = await deps.release.releaseForRemoval(op, authority);
      if (r !== "skipped") released++;
    }
    // R3: prune every unit.
    for (;;) {
      if (signal.aborted || now() >= ends) return out(false, released, pruned);
      const unit = journal.discardReads.pruneOldestUnit(workspaceId);
      if (unit === undefined) break;
      pruned += unit.operations;
    }
    // Done only when nothing is left: an operation that could not be pruned is reported (its own closed reason: not a
    // busy workspace, so a retry is not offered as if it would pass), never hidden.
    if (journal.discardReads.list(workspaceId, { limit: 1 }).items.length > 0) throw worktreeFailure("E_CONFLICT", "history_stuck");
    return out(true, released, pruned);
  };

  return run;
}

/**
 * The capability a removal REQUEST gets (the worktrees service's `discardRemoval`): the busy check, the counts, and the
 * erase with a token minted for, and ended after, one call. It carries no recovery: a request path cannot reach it.
 */
export function createDiscardRemoval(deps: DiscardRemovalDeps) {
  const { journal } = deps;
  const run = eraser(deps);
  return Object.freeze({
    /** A call of this process still runs an operation of the workspace (checked before `REMOVING` is written). */
    busy: (workspaceId: string): boolean => deps.running.has(workspaceId),
    counts: (workspaceId: string): { readonly operations: number; readonly bytes: number } => journal.discardReads.retained(workspaceId),
    /** The erase of a confirmed removal: a token for this workspace, live only during this call. */
    async erase(workspaceId: string, signal: AbortSignal, budgetMs = REMOVAL_BUDGET_MS): Promise<ErasedCounts> {
      const token = mintRemovalToken(workspaceId);
      try {
        return await run(workspaceId, token, signal, budgetMs);
      } finally {
        endRemovalToken(token);
      }
    },
  });
}
export type DiscardRemoval = ReturnType<typeof createDiscardRemoval>;

/**
 * Startup recovery's capability, a SEPARATE factory (only the composition's startup builds it, a pin): the erase under
 * `RECOVERY`, no token, for a `REMOVING` workspace whose git removal is proven done (`removal-recovery.ts`).
 */
export function createRemovalRecovery(deps: DiscardRemovalDeps) {
  const run = eraser(deps);
  return Object.freeze({
    recover: (workspaceId: string, signal: AbortSignal, budgetMs = Number.MAX_SAFE_INTEGER): Promise<ErasedCounts> => run(workspaceId, RECOVERY, signal, budgetMs),
  });
}
export type RemovalRecovery = ReturnType<typeof createRemovalRecovery>;

