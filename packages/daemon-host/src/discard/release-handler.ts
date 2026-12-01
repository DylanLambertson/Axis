// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `axis.worktrees/1.releaseBackup` (DC-4f, docs/design/discard-hunks.md section 10.3; docs/design/discard-handler.md
// section 7): not served yet (DC-4f's last PR serves the five methods together). Tier 4, with the approval spent by
// this handler itself (`approvalSpend: "in-handler"`), synchronously, inside the release's intent transaction, after
// every refusal the journal can make, so a release that cannot proceed costs the user nothing. In order:
//   1. a non-user caller: bare E_NOT_FOUND (outside `toWire`); the request parsed with its schema;
//   2. under the project mutex from here on: live settlement (an ended call's operation settled, a running one
//      `operation_busy`);
//   3. the operation: a discard of THIS workspace (`operation_not_found`, one answer, so no id is probed), checked before
//      anything is spent;
//   4. the running registry entered (left in a `finally`), then the ONE shared release's `releaseBackup`: its intent
//      transaction makes the journal's refusals first (`operation_busy`, `operation_not_found`), writes the start row, and
//      only then calls the approval hook, which spends the approval. A release already pending was completed by the
//      live settlement of step 2; one already done is a new tier-4 decision that answers `released: true` (spec 10.3);
//   5. the deletion and the finalisation; the reply `{ released: true }`.
// Not project-gated: the native confirmation of tier 4 is the user's decision about this one operation.
import { AxisError } from "@axis/audit";
import { DaemonError, type Handler, type HandlerContext } from "@axis/daemon";
import type { Journal } from "@axis/journal";
import { releaseBackupRequestSchema } from "@axis/protocol";
import type { ProjectMutex } from "../worktrees/project-mutex.js";
import { discardError } from "./errors.js";
import { cancelled } from "./handler-common.js";
import { notAvailable } from "./reads.js";
import type { DiscardRelease } from "./release.js";
import type { RunningRegistry } from "./running.js";
import type { createDiscardSettlement } from "./settle.js";
import { toWire } from "./wire.js";

export interface ReleaseHandlerDeps {
  readonly journal: Pick<Journal, "getWorkspace" | "discardReads">;
  /**
   * Taken with `run`, the re-entrant form: under the pipeline, the call runs inside `releaseBackup`'s content hook, which
   * already holds this project's mutex (`release-content.ts`), and nests in that one hold.
   */
  readonly mutex: Pick<ProjectMutex, "run">;
  readonly settlement: Pick<ReturnType<typeof createDiscardSettlement>, "settleWorkspace" | "ready">;
  readonly running: RunningRegistry;
  /** The ONE release instance of the host (shared with settlement and the workspace removal flow). */
  readonly release: Pick<DiscardRelease, "releaseBackup">;
  readonly onDefect?: (kind: "not_allowed" | "journal_refused" | "internal") => void;
}

/** The gate refused the spend itself (the approval was withdrawn, expired or used meanwhile): confirm again. */
const approvalGone = (): DaemonError => new DaemonError("E_CONFLICT", "The confirmation is no longer valid; confirm again");

export function createReleaseHandler(deps: ReleaseHandlerDeps): Handler {
  const { journal } = deps;
  return async (context: HandlerContext, payload: never) => {
    if (context.identity.actor !== "user") throw notAvailable();
    const req = releaseBackupRequestSchema.safeParse(payload);
    if (!req.success) throw new DaemonError("E_INVALID_ARGUMENT", "The request is not valid");
    if (context.signal.aborted) throw cancelled();
    const { id: workspaceId, operationId } = req.data;
    try {
      const ws = journal.getWorkspace(workspaceId);
      if (ws === undefined) throw discardError("operation_not_found");
      return await deps.mutex.run(ws.projectId, () => underMutex(context, workspaceId, operationId), context.signal);
    } catch (e) {
      if (e instanceof DaemonError) throw e;
      if (context.signal.aborted && !(e instanceof AxisError && e.code !== "E_CANCELLED" && e.code !== "E_UNAVAILABLE")) throw cancelled();
      throw toWire("releaseBackup", e, deps.onDefect);
    }
  };

  async function underMutex(context: HandlerContext, workspaceId: string, operationId: string): Promise<{ readonly released: true }> {
    if (!deps.settlement.ready()) throw new AxisError("E_UNAVAILABLE", "refused");
    await deps.settlement.settleWorkspace(workspaceId, () => deps.running.has(workspaceId));
    // 3. The operation: a discard of this workspace, before anything can be spent.
    const d = journal.discardReads.detail(operationId);
    if (d === undefined || d.operation.kind !== "discard" || d.operation.workspaceId !== workspaceId) throw discardError("operation_not_found");
    if (context.signal.aborted) throw cancelled(); // the last point before the intent
    const spend = context.spendApproval;
    let refusedSpend = false;
    const leave = deps.running.enter(workspaceId);
    try {
      return await deps.release.releaseBackup(operationId, {
        // Called once, inside the intent's transaction, after the journal's refusals and the start row.
        consume: (op: string): boolean => {
          if (op !== operationId || typeof spend !== "function") return false;
          let covered: { readonly method: string; readonly target: string };
          try {
            covered = spend();
          } catch (e) {
            refusedSpend = true;
            throw e;
          }
          // What the spent approval covers: this method, on this workspace (the content hook's target; its digest bound the
          // operation and its files).
          if (covered.method !== "releaseBackup" || covered.target !== `workspace:${workspaceId}`) return false;
          // Spent: if anything fails from here (the commit, the deletion), the key is kept outcome-unknown.
          context.effectPossible?.();
          return true;
        },
      });
    } catch (e) {
      if (refusedSpend) throw approvalGone();
      throw e;
    } finally {
      leave();
    }
  }
}
