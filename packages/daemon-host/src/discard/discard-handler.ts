// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `axis.worktrees/1.discardHunks` (DC-4e, docs/design/discard-hunks.md sections 3 to 7): not served yet (DC-4f serves the
// five methods together). In order, each step refusing the whole call before anything is written:
//   1. a non-user caller: bare E_NOT_FOUND (outside `toWire`); the request parsed with its schema (the selection resolver
//      relies on it); a READY workspace;
//   2. under the project mutex from here on, so a discard that finished meanwhile is what this call sees: live settlement
//      (an ended call's operation settled, a running one `operation_busy`);
//   3. a fresh review round through the resolver `build` uses (`resolveSelection`), each file's plan from that SAME round
//      (`discardPlan`), and the reply's shape checked;
//   4. no run of the workspace (`run_active`);
//   5. intake through the discard's file system: each file read ONCE through the anchored root; those bytes must hash, raw,
//      to the round's object id (`unsupported_conversion`: under a clean or eol filter the plan's object-form bytes are not
//      the work tree's), and the same bytes are the backup and the replace's compare-and-swap base;
//   6. the secret scanner over the backup (a finding counts, a failure is `backup_refused`);
//   7. the running registry entered, the trust gate (`untrusted`), the last cancellation point, then the core's intent with
//      the ticket spent first and T1/T4 read again inside it;
//   8. per file: T1/T4 again, then `replacing`, the anchored replace, its mark; a revoke between files stops before the next
//      one (its files marked `not_applied`, never touched);
//   9. the final transaction, or settlement of a file left `replacing`; the reply from the journal, by review `fileId`.
// Residual: an edit by another program between the round and intake (inside the mutex, milliseconds) also fails the raw
// round trip, and answers `unsupported_conversion` rather than `changed`; a retry answers truly.
import { createHash } from "node:crypto";
import { AxisError } from "@axis/audit";
import { DaemonError, type Handler, type HandlerContext } from "@axis/daemon";
import type { Journal } from "@axis/journal";
import { DISCARD_HUNKS_REASONS, discardHunksRequestSchema, discardHunksResponseSchema } from "@axis/protocol";
import { contentDigest } from "../bindings/backup-store.js";
import { DiscardFsRefusal, type DiscardFs, type DiscardWorkspace, type IntakeFile } from "../bindings/discard-fs.js";
import { projectGated, trustCallOf, type ProjectTrustGate } from "../gate/project-trust.js";
import { mapRefusal, type ReasonSet } from "../handlers/review-errors.js";
import { resolveSelection } from "../handlers/review-select.js";
import { fileIdOf } from "../handlers/review-wire.js";
import type { ReviewService } from "../ports/review.js";
import type { ProjectMutex } from "../worktrees/project-mutex.js";
import type { createDiscardCore } from "./core.js";
import { discardError } from "./errors.js";
import { notAvailable } from "./reads.js";
import type { BackupAdmission, RunningRegistry } from "./running.js";
import type { createDiscardSettlement, ObservePort } from "./settle.js";
import { toWire } from "./wire.js";

type Core = ReturnType<typeof createDiscardCore>;
type Settlement = ReturnType<typeof createDiscardSettlement>;

export interface DiscardHandlerDeps {
  readonly review: ReviewService;
  readonly journal: Pick<Journal, "getWorkspace" | "getProject" | "discardReads">;
  readonly runs: { hasActiveRun(workspaceId: string): boolean };
  /** The secret scanner over one file's text: the number of findings; a throw (an incomplete scan) is `backup_refused`. */
  readonly scan: (text: string) => Promise<number>;
  readonly mutex: Pick<ProjectMutex, "exclusive">;
  readonly settlement: Pick<Settlement, "settleWorkspace" | "ready">;
  readonly running: RunningRegistry;
  /** Section 9.3's daemon-wide backup admission (one per host). */
  readonly admission: BackupAdmission;
  readonly gate: ProjectTrustGate;
  /** The trust registry's synchronous revoke check (T4), as the gate reads it. */
  readonly revoked: { isRevoked(subject: { readonly windowId: string; readonly workspaceId?: string }): boolean };
  readonly core: Pick<Core, "beginDiscard" | "mark" | "finish" | "settle">;
  /** The discard's file system: only `withWorkspace` (its callback gets `intake` and `replace`), never its internals. */
  readonly fs: Pick<DiscardFs, "withWorkspace">;
  readonly observe: ObservePort;
  readonly onDefect?: (kind: "not_allowed" | "journal_refused" | "internal") => void;
}

/** The discard's closed reasons as the review's refusal mapper takes a set: anything else is dropped (a defect). */
const DISCARD_REASONS: ReasonSet = (() => {
  const all = new Set<string>(Object.values(DISCARD_HUNKS_REASONS).flat());
  return { safeParse: (v: unknown) => (typeof v === "string" && all.has(v) ? { success: true as const, data: v } : { success: false as const }) };
})();
/** A refusal of the review or the resolver (a DaemonError with a closed reason) as the AxisError `toWire` maps. */
const reviewAnswer = (e: unknown): never => {
  try {
    mapRefusal(e, DISCARD_REASONS);
  } catch (d) {
    if (d instanceof DaemonError) {
      if (d.code === "E_CANCELLED") throw d;
      throw new AxisError(d.code, "refused", d.details?.["reason"] === undefined ? {} : { reason: d.details["reason"] as string });
    }
  }
  throw new AxisError("E_UNAVAILABLE", "refused");
};
/** The discard file system's refusal by its wire reason. */
const FS_REASONS: Readonly<Record<DiscardFsRefusal["reason"], [string, string | undefined]>> = {
  symlink: ["E_CONFLICT", "symlink"], alias: ["E_CONFLICT", "alias"], hard_link: ["E_CONFLICT", "hard_link"], not_owned: ["E_CONFLICT", "not_owned"],
  not_writable: ["E_CONFLICT", "not_writable"], too_large: ["E_CONFLICT", "backup_quota"], changed: ["E_CONFLICT", "changed"],
  not_found: ["E_NOT_FOUND", "file_not_found"], unsafe_path: ["E_CONFLICT", "unsafe_path"], unavailable: ["E_UNAVAILABLE", undefined], unsupported: ["E_UNAVAILABLE", undefined],
};
const fsAnswer = (e: unknown): never => {
  if (e instanceof DiscardFsRefusal) {
    const [code, reason] = FS_REASONS[e.reason];
    throw new AxisError(code as "E_CONFLICT", "refused", reason === undefined ? {} : { reason });
  }
  throw e;
};
/** The id git gives these exact bytes as a blob, raw (no filter): SHA-1 or SHA-256 by the round's id length. */
export function rawBlobOid(bytes: Uint8Array, idLength: number): string {
  const h = createHash(idLength === 64 ? "sha256" : "sha1");
  h.update(`blob ${bytes.length}\0`);
  h.update(bytes);
  return h.digest("hex");
}
const cancelled = (): DaemonError => new DaemonError("E_CANCELLED", "The discard was cancelled");

interface PlannedFile {
  readonly path: string;
  readonly reviewFileId: string;
  readonly newOid: string;
  readonly hunkIds: readonly string[];
  readonly plan: Uint8Array;
  readonly hunkCount: number;
}

export function createDiscardHunksHandler(deps: DiscardHandlerDeps): Handler {
  const { journal } = deps;
  // A project-gated row (`userRule(2, "project")`): its handler reaches its side effect only through the trust gate.
  return projectGated(async (context: HandlerContext, payload: never) => {
    if (context.identity.actor !== "user") throw notAvailable();
    const req = discardHunksRequestSchema.safeParse(payload);
    if (!req.success) throw new DaemonError("E_INVALID_ARGUMENT", "The request is not valid");
    if (context.signal.aborted) throw cancelled();
    const { id: workspaceId, head, selection } = req.data;
    try {
      const ws = journal.getWorkspace(workspaceId);
      if (ws === undefined || ws.state !== "READY") throw discardError("workspace_not_ready");
      const projectId = ws.projectId;
      // Everything from the round on runs under the project mutex: a discard that finished meanwhile is in this round.
      return await deps.mutex.exclusive(projectId, () => underMutex(context, workspaceId, projectId, head, selection), context.signal);
    } catch (e) {
      if (e instanceof DaemonError) throw e;
      if (context.signal.aborted && !(e instanceof AxisError && e.code !== "E_CANCELLED")) throw cancelled();
      throw toWire("discardHunks", e, deps.onDefect);
    }
  });

  async function underMutex(context: HandlerContext, workspaceId: string, projectId: string, head: string, selection: Parameters<typeof resolveSelection>[2]["selection"]) {
    // 4 (first). Live settlement, before this call registers itself: an ended call's operation is settled, a running one is busy.
    if (!deps.settlement.ready()) throw new AxisError("E_UNAVAILABLE", "refused");
    await deps.settlement.settleWorkspace(workspaceId, () => deps.running.has(workspaceId));
    // 2. The review round, the resolver build uses, and each file's plan from that same round.
    const resolved = await resolveSelection({ review: deps.review, journal }, context, { workspaceId, head, selection }, reviewAnswer).catch(reviewAnswer);
    const planned: PlannedFile[] = [];
    for (const p of resolved.planned) {
      const item = p.item as { readonly hunkIds: readonly string[]; readonly acknowledgedHunkIds?: readonly string[] };
      const plan = await resolved.round.discardPlan(p.at.file.path, item.hunkIds, { acknowledged: item.acknowledgedHunkIds ?? [] }).catch(reviewAnswer);
      planned.push({ path: p.at.file.path, reviewFileId: p.at.fileId, newOid: p.at.file.newOid, hunkIds: item.hunkIds, plan: plan.bytes, hunkCount: plan.hunkCount });
    }
    // The reply's shape, checked before any effect with every file as discarded.
    const sample = { operationId: "A".repeat(22), discarded: planned.map((f) => ({ fileId: f.reviewFileId, hunkIds: [...f.hunkIds] })), lostChange: [], secretInBackup: false };
    if (!discardHunksResponseSchema.safeParse(sample).success) throw new AxisError("E_INTERNAL", "the reply would not fit");
    // 3. No run of the workspace.
    if (deps.runs.hasActiveRun(workspaceId)) throw new AxisError("E_CONFLICT", "refused", { reason: "run_active" });
    return deps.fs.withWorkspace(workspaceId, context.signal, async (call) => {
      const files = await call.intake(planned.map((f) => f.path)).catch(fsAnswer);
      // The same bytes, read once: they must be, raw, the object the round showed (no conversion between the two).
      files.forEach((f, i) => {
        const p = planned[i] as PlannedFile;
        if (rawBlobOid(f.bytes, p.newOid.length) !== p.newOid) throw new AxisError("E_CONFLICT", "refused", { reason: "unsupported_conversion" });
      });
      // 5. The scanner over what the backup will hold.
      let findings = 0;
      for (const f of files) {
        try {
          const n = await deps.scan(Buffer.from(f.bytes).toString("utf8"));
          findings += Number.isSafeInteger(n) && n > 0 ? n : 0;
        } catch {
          throw new AxisError("E_CONFLICT", "refused", { reason: "backup_refused" });
        }
      }
      // 6. Registered before the core's first effect; left in the finally whatever happens.
      const leave = deps.running.enter(workspaceId);
      try {
        const ticket = await deps.gate.admit({ projectId, caller: trustCallOf(context.identity as never), workspaceId, signal: context.signal }).catch((e: unknown) => {
          if (e instanceof AxisError && e.code === "E_POLICY_DENIED") throw discardError("untrusted");
          throw e;
        });
        if (context.signal.aborted) throw cancelled(); // the last point at which nothing has been put
        const stillTrusted = trustReader(context, projectId, workspaceId);
        // The daemon-wide admission, held while the backup is put: a call over it refuses at once, nothing written.
        const admitted = deps.admission.acquire(files.reduce((n, f) => n + f.bytes.length, 0));
        if (admitted === undefined) throw new AxisError("E_UNAVAILABLE", "refused");
        const begun = await deps.core.beginDiscard({
          ticket, stillTrusted, workspaceId,
          hunkCount: planned.reduce((n, f) => n + f.hunkCount, 0),
          secretFindingCount: findings,
          files: files.map((f, i) => ({ path: f.path, before: f.bytes, afterDigest: contentDigest((planned[i] as PlannedFile).plan) })),
        }).finally(admitted);
        return await writeAll(call, begun, files, planned, stillTrusted, workspaceId, findings > 0);
      } finally {
        leave();
      }
    });
  }

  /** T1 and T4, synchronously: the project still trusted, and no revoke of the caller's window(s) for this workspace. */
  function trustReader(context: HandlerContext, projectId: string, workspaceId: string): () => boolean {
    const identity = context.identity as { readonly windowId: string; readonly hostWindowId?: string };
    const windows = identity.hostWindowId === undefined ? [identity.windowId] : [identity.windowId, identity.hostWindowId];
    return () => journal.getProject(projectId)?.trusted === true && windows.every((w) => !deps.revoked.isRevoked({ windowId: w, workspaceId }));
  }

  async function writeAll(
    call: DiscardWorkspace,
    begun: { readonly operationId: string; readonly fileIds: readonly string[] },
    files: readonly IntakeFile[],
    planned: readonly PlannedFile[],
    stillTrusted: () => boolean,
    workspaceId: string,
    secretInBackup: boolean,
  ) {
    const op = begun.operationId;
    const lost = new Set<number>();
    const placed = new Set<number>();
    let unsettled = false;
    for (let i = 0; i < files.length; i++) {
      // 7. A revoke between files stops before the next one: it stays pending, so not_applied.
      if (!stillTrusted()) {
        // Every file not yet begun is not applied: it was never marked, so nothing of it was touched.
        for (let k = i; k < files.length; k++) deps.core.mark(op, begun.fileIds[k] as string, "not_applied");
        break;
      }
      const fileId = begun.fileIds[i] as string;
      deps.core.mark(op, fileId, "replacing");
      const out = await call.replace(files[i] as IntakeFile, (planned[i] as PlannedFile).plan);
      if (out.kind === "written") {
        deps.core.mark(op, fileId, "written", out.lostChange);
        placed.add(i);
        if (out.lostChange) lost.add(i);
      } else if (out.kind === "possibly_written") {
        deps.core.mark(op, fileId, "possibly_written", out.lostChange);
      } else {
        unsettled = true; // refused before the rename: unchanged, observed by the settle below
      }
    }
    // 8. The final transaction, or the settle of what is still replacing.
    if (unsettled) {
      const priv = new Map(journal.discardReads.privateFiles(op).map((f) => [f.fileId, f] as const));
      const seen = new Map<string, "after" | "before" | "neither">();
      for (const fileId of begun.fileIds) {
        const f = priv.get(fileId);
        if (f === undefined || f.state !== "replacing") continue;
        const got = await deps.observe(workspaceId, f.path, new AbortController().signal).catch(() => null);
        seen.set(fileId, got === f.afterDigest ? "after" : got === f.beforeDigest ? "before" : "neither");
      }
      deps.core.settle(op, (fileId) => seen.get(fileId) ?? "neither");
    } else {
      deps.core.finish(op);
    }
    if (placed.size === 0) throw discardError("changed");
    const reply = {
      operationId: op,
      discarded: [...placed].map((i) => ({ fileId: fileIdOf((planned[i] as PlannedFile).path), hunkIds: [...(planned[i] as PlannedFile).hunkIds] })),
      lostChange: [...lost].map((i) => fileIdOf((planned[i] as PlannedFile).path)),
      secretInBackup,
    };
    const parsed = discardHunksResponseSchema.safeParse(reply);
    if (!parsed.success) throw new AxisError("E_INTERNAL", "a reply did not fit its schema");
    return parsed.data;
  }
}
