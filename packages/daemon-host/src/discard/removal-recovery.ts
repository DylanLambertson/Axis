// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Startup recovery of interrupted removals (DC-4f, docs/design/discard-workspace-removal.md section 3): run once the
// discard settlement is ready, before any request is served. A `REMOVING` workspace whose git removal is DONE (its
// worktree can no longer be located) has its discard backups erased with no token (its `REMOVING` state, written only after
// the user's tier-4 confirmation, is the consent) and is then recorded `REMOVED` with its `worktree.remove` row. One whose
// worktree is still in place is left `REMOVING` for reconcile to report and for the next `remove` (with its own
// confirmation) to resume: git's removal did not happen, so nothing is erased. The only caller of `removal.recover`
// (a source pin).
import type { AuditEventInput } from "@axis/audit";
import type { Journal } from "@axis/journal";
import type { ProjectMutex } from "../worktrees/project-mutex.js";
import type { DiscardRemoval } from "./removal.js";

export interface RemovalRecoveryDeps {
  readonly journal: Pick<Journal, "listWorkspaces" | "getWorkspace" | "transitionWorkspace">;
  readonly removal: Pick<DiscardRemoval, "recover">;
  /** Answers when the workspace's worktree can be located; throws (or rejects) when it cannot. */
  readonly locate: (workspaceId: string) => Promise<unknown>;
  readonly mutex: Pick<ProjectMutex, "run">;
  readonly transact: <T>(fn: () => T) => T;
  readonly audit: { append(e: AuditEventInput): unknown };
}

/** What recovery did, by workspace: erased and recorded `REMOVED`, or left `REMOVING` (its worktree is still there). */
export interface RecoveryReport {
  readonly recovered: readonly string[];
  readonly left: readonly string[];
}

export async function recoverRemovals(deps: RemovalRecoveryDeps, signal: AbortSignal): Promise<RecoveryReport> {
  const recovered: string[] = [];
  const left: string[] = [];
  for (const ws of deps.journal.listWorkspaces().filter((w) => w.state === "REMOVING")) {
    if (signal.aborted) break;
    await deps.mutex.run(ws.projectId, async () => {
      if (deps.journal.getWorkspace(ws.id)?.state !== "REMOVING") return;
      const intact = await deps.locate(ws.id).then(() => true, () => false);
      if (intact) {
        left.push(ws.id);
        return;
      }
      const erased = await deps.removal.recover(ws.id, signal);
      if (!erased.done) {
        left.push(ws.id);
        return;
      }
      deps.transact(() => {
        deps.journal.transitionWorkspace(ws.id, "REMOVED", { actor: "daemon", expectedFrom: "REMOVING" });
        deps.audit.append({
          actor: "daemon", action: "worktree.remove", target: `workspace:${ws.id}`, outcome: "success",
          payload: { workspaceId: ws.id, releasedCount: erased.releasedCount, prunedCount: erased.prunedCount },
        });
      });
      recovered.push(ws.id);
    }, signal);
  }
  return { recovered, left };
}
