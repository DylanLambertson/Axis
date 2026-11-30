// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `axis.worktrees/1.restoreBackup` (DC-4f, docs/design/discard-hunks.md section 10.2): not served yet (DC-4f's last PR
// serves the five methods together). It writes back, per named file, a discard's backed-up bytes. In order, each step
// refusing the whole call before anything is written:
//   1. a non-user caller: bare E_NOT_FOUND (outside `toWire`); the request parsed with its schema; a READY workspace;
//   2. under the project mutex from here on: live settlement (an ended call's operation settled, a running one
//      `operation_busy`);
//   3. the source: a discard of THIS workspace (`operation_not_found`, one answer, so no id is probed);
//   4. each review `fileId` matched to the source's journal row by `fileIdOf` of its stored path (`file_not_found`; the
//      core and the journal see only their own ids);
//   5. no run of the workspace (`run_active`);
//   6. intake through the discard's file system: each file read ONCE through the anchored root, its bytes required to be
//      the discard's after digest (`changed`); the same bytes are the replace's compare-and-swap base;
//   7. the running registry entered, the trust gate (`untrusted`), the last cancellation point, then the core's intent
//      with the ticket spent first and T1/T4 read again inside it (and the journal's own refusals: `already_restored`,
//      `not_applied`, `uncertain_needs_decision`, `backup_released`, `operation_busy`, `backup_quota`, `changed` for a file
//      last observed as `neither`);
//   8. every blob read and checked against the journal before any file is touched (`backup_missing`: then nothing is
//      written and the restore ends with its files not applied);
//   9. per file: T1/T4 again, `replacing`, the anchored replace with the backed-up bytes, its mark; a revoke between files
//      stops before the next one;
//  10. the final transaction (the source's marks), or settlement of a file left `replacing`; the reply by review `fileId`.
import { AxisError } from "@axis/audit";
import { DaemonError, type Handler, type HandlerContext } from "@axis/daemon";
import type { Journal } from "@axis/journal";
import { restoreBackupRequestSchema, restoreBackupResponseSchema } from "@axis/protocol";
import type { DiscardFs, DiscardWorkspace, IntakeFile } from "../bindings/discard-fs.js";
import { projectGated, trustCallOf, type ProjectTrustGate } from "../gate/project-trust.js";
import { fileIdOf } from "../handlers/review-wire.js";
import type { ProjectMutex } from "../worktrees/project-mutex.js";
import type { createDiscardCore } from "./core.js";
import { discardError } from "./errors.js";
import { cancelled, finishOrSettle, fsAnswer, trustReader } from "./handler-common.js";
import { notAvailable } from "./reads.js";
import type { RunningRegistry } from "./running.js";
import type { createDiscardSettlement, ObservePort } from "./settle.js";
import { toWire } from "./wire.js";

type Core = ReturnType<typeof createDiscardCore>;

export interface RestoreHandlerDeps {
  readonly journal: Pick<Journal, "getWorkspace" | "getProject" | "discardReads">;
  readonly runs: { hasActiveRun(workspaceId: string): boolean };
  readonly mutex: Pick<ProjectMutex, "exclusive">;
  readonly settlement: Pick<ReturnType<typeof createDiscardSettlement>, "settleWorkspace" | "ready">;
  readonly running: RunningRegistry;
  readonly gate: ProjectTrustGate;
  readonly revoked: { isRevoked(subject: { readonly windowId: string; readonly workspaceId?: string }): boolean };
  readonly core: Pick<Core, "beginRestore" | "readBlob" | "mark" | "finish" | "settle">;
  /** The discard's file system: only `withWorkspace` (its callback gets `intake` and `replace`), never its internals. */
  readonly fs: Pick<DiscardFs, "withWorkspace">;
  readonly observe: ObservePort;
  readonly onDefect?: (kind: "not_allowed" | "journal_refused" | "internal") => void;
}

interface Picked {
  readonly reviewFileId: string;
  readonly fileId: string;
  readonly path: string;
  /** The discard's after digest: what the file must hold now. */
  readonly afterDigest: string;
}

export function createRestoreHandler(deps: RestoreHandlerDeps): Handler {
  const { journal } = deps;
  // A project-gated row (`userRule(2, "project")`): its handler reaches its side effect only through the trust gate.
  return projectGated(async (context: HandlerContext, payload: never) => {
    if (context.identity.actor !== "user") throw notAvailable();
    const req = restoreBackupRequestSchema.safeParse(payload);
    if (!req.success) throw new DaemonError("E_INVALID_ARGUMENT", "The request is not valid");
    if (context.signal.aborted) throw cancelled();
    const { id: workspaceId, operationId, fileIds, acceptUncertain } = req.data;
    try {
      const ws = journal.getWorkspace(workspaceId);
      if (ws === undefined || ws.state !== "READY") throw discardError("workspace_not_ready");
      const projectId = ws.projectId;
      return await deps.mutex.exclusive(projectId, () => underMutex(context, workspaceId, projectId, operationId, fileIds, acceptUncertain === true), context.signal);
    } catch (e) {
      if (e instanceof DaemonError) throw e;
      if (context.signal.aborted && !(e instanceof AxisError && e.code !== "E_CANCELLED")) throw cancelled();
      throw toWire("restoreBackup", e, deps.onDefect);
    }
  });

  async function underMutex(context: HandlerContext, workspaceId: string, projectId: string, sourceId: string, reviewIds: readonly string[], acceptUncertain: boolean) {
    if (!deps.settlement.ready()) throw new AxisError("E_UNAVAILABLE", "refused");
    await deps.settlement.settleWorkspace(workspaceId, () => deps.running.has(workspaceId));
    // 3. The source: a discard of this workspace.
    const source = journal.discardReads.detail(sourceId);
    if (source === undefined || source.operation.kind !== "discard" || source.operation.workspaceId !== workspaceId) throw discardError("operation_not_found");
    // 4. Review ids to the source's own rows, by the one shared derivation.
    const rows = new Map(journal.discardReads.privateFiles(sourceId).map((f) => [fileIdOf(f.path), f] as const));
    const picked: Picked[] = reviewIds.map((rid) => {
      const row = rows.get(rid);
      if (row === undefined) throw discardError("file_not_found");
      return { reviewFileId: rid, fileId: row.fileId, path: row.path, afterDigest: row.afterDigest };
    });
    // 4b. The file states whose own answer the byte comparison below would hide (their bytes are not the discarded
    // version, so it would say `changed`): a file already restored, never applied, or uncertain without the user's
    // decision. The intent re-checks these, and the rest (a released backup, a reserved file, one last observed as
    // `neither`), in its transaction with the same answers.
    const states = new Map(source.files.map((f) => [f.fileId, f.state] as const));
    for (const p of picked) {
      const state = states.get(p.fileId);
      if (state === "restored") throw discardError("already_restored");
      if (state === "not_applied") throw discardError("not_applied");
      if ((state === "uncertain" || state === "restore_uncertain") && !acceptUncertain) throw discardError("uncertain_needs_decision");
    }
    // 5. No run of the workspace.
    if (deps.runs.hasActiveRun(workspaceId)) throw new AxisError("E_CONFLICT", "refused", { reason: "run_active" });
    return deps.fs.withWorkspace(workspaceId, context.signal, async (call) => {
      // 6. Read once; those bytes must be the discarded version, and they are the compare-and-swap base.
      const files = await call.intake(picked.map((p) => p.path)).catch(fsAnswer);
      files.forEach((f, i) => {
        if (f.digest !== (picked[i] as Picked).afterDigest) throw discardError("changed");
      });
      // 7. Registered before the core's first effect; left in the finally whatever happens.
      const leave = deps.running.enter(workspaceId);
      try {
        const ticket = await deps.gate.admit({ projectId, caller: trustCallOf(context.identity as never), workspaceId, signal: context.signal }).catch((e: unknown) => {
          if (e instanceof AxisError && e.code === "E_POLICY_DENIED") throw discardError("untrusted");
          throw e;
        });
        if (context.signal.aborted) throw cancelled(); // the last point at which nothing has been recorded
        const stillTrusted = trustReader(journal, deps.revoked, context, projectId, workspaceId);
        const { operationId } = deps.core.beginRestore({ ticket, stillTrusted, workspaceId, sourceOperationId: sourceId, fileIds: picked.map((p) => p.fileId), ...(acceptUncertain ? { acceptUncertain: true } : {}) });
        return await writeAll(call, operationId, files, picked, stillTrusted, workspaceId);
      } finally {
        leave();
      }
    });
  }

  async function writeAll(call: DiscardWorkspace, op: string, files: readonly IntakeFile[], picked: readonly Picked[], stillTrusted: () => boolean, workspaceId: string) {
    // 8. Every blob first: a missing or wrong one refuses before any file is touched.
    const blobs: Uint8Array[] = [];
    try {
      for (const p of picked) blobs.push(await deps.core.readBlob(workspaceId, op, p.fileId));
    } catch (e) {
      for (const p of picked) deps.core.mark(op, p.fileId, "not_applied");
      deps.core.finish(op);
      throw e;
    }
    const lost = new Set<number>();
    const placed = new Set<number>();
    let unsettled = false;
    for (let i = 0; i < files.length; i++) {
      // 9. A revoke between files stops before the next one: the files not begun are not applied, never touched.
      if (!stillTrusted()) {
        for (let k = i; k < files.length; k++) deps.core.mark(op, (picked[k] as Picked).fileId, "not_applied");
        break;
      }
      const fileId = (picked[i] as Picked).fileId;
      deps.core.mark(op, fileId, "replacing");
      const out = await call.replace(files[i] as IntakeFile, blobs[i] as Uint8Array);
      if (out.kind === "written") {
        deps.core.mark(op, fileId, "written", out.lostChange);
        placed.add(i);
        if (out.lostChange) lost.add(i);
      } else if (out.kind === "possibly_written") {
        deps.core.mark(op, fileId, "possibly_written", out.lostChange);
      } else {
        unsettled = true;
      }
    }
    // 10. The final transaction (the source's marks), or the settle of what is still replacing.
    await finishOrSettle(deps, op, workspaceId, unsettled);
    if (placed.size === 0) throw discardError("changed");
    const reply = {
      operationId: op,
      restored: [...placed].map((i) => (picked[i] as Picked).reviewFileId),
      lostChange: [...lost].map((i) => (picked[i] as Picked).reviewFileId),
    };
    const parsed = restoreBackupResponseSchema.safeParse(reply);
    if (!parsed.success) throw new AxisError("E_INTERNAL", "a reply did not fit its schema");
    return parsed.data;
  }
}
