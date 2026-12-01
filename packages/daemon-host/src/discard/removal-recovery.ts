// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Startup recovery of interrupted removals (DC-4f, docs/design/discard-workspace-removal.md section 3): run once the
// discard settlement is ready, before any request is served. A `REMOVING` workspace whose git removal is PROVEN done (the
// recorded path absent and git no longer listing it: `worktrees/removal-proof.ts`; a worktree that merely cannot be
// located is not proof) has its discard backups erased with no token (its `REMOVING` state, written only after the user's
// tier-4 confirmation, is the consent) and is then recorded `REMOVED` with its `worktree.remove` row. Any other is left
// `REMOVING` for reconcile to report and for the next `remove` (with its own confirmation) to resume: nothing is erased.
// Each workspace on its own: one that fails is reported (a closed word) and left, and the others go on. The only caller of
// the removal's `recover` (a pin).
import type { AuditEventInput } from "@axis/audit";
import type { Journal, Workspace } from "@axis/journal";
import type { ProjectMutex } from "../worktrees/project-mutex.js";
import type { RemovalRecovery } from "./removal.js";

export interface RemovalRecoveryDeps {
  readonly journal: Pick<Journal, "listWorkspaces" | "getWorkspace" | "transitionWorkspace">;
  readonly removal: Pick<RemovalRecovery, "recover">;
  /** The positive proof that git's removal is done (`gitRemovalDone`): true only when it is. */
  readonly gitRemovalDone: (ws: Workspace) => Promise<boolean>;
  readonly mutex: Pick<ProjectMutex, "run">;
  readonly transact: <T>(fn: () => T) => T;
  readonly audit: { append(e: AuditEventInput): unknown };
  /** Told, by a closed word, that one workspace could not be recovered (it is left REMOVING, the next start retries). */
  readonly onDiagnostic?: (kind: "removal_recovery_failed") => void;
}

/** What recovery did, by workspace: erased and recorded `REMOVED`; left `REMOVING` (no proof, or unfinished); failed. */
export interface RecoveryReport {
  readonly recovered: readonly string[];
  readonly left: readonly string[];
  readonly failed: readonly string[];
}

export async function recoverRemovals(deps: RemovalRecoveryDeps, signal: AbortSignal): Promise<RecoveryReport> {
  const recovered: string[] = [];
  const left: string[] = [];
  const failed: string[] = [];
  for (const ws of deps.journal.listWorkspaces().filter((w) => w.state === "REMOVING")) {
    if (signal.aborted) break;
    try {
      await deps.mutex.run(ws.projectId, async () => {
        const now = deps.journal.getWorkspace(ws.id);
        if (now?.state !== "REMOVING") return; // re-read under the mutex: another path already moved it
        if (!(await deps.gitRemovalDone(now))) {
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
    } catch {
      failed.push(ws.id);
      try {
        deps.onDiagnostic?.("removal_recovery_failed");
      } catch {
        // a failing diagnostic never stops the others
      }
    }
  }
  return { recovered, left, failed };
}
