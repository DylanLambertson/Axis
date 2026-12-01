// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import type { AuditLog } from "@axis/audit";
import { DaemonError, type ApprovalContentHook } from "@axis/daemon";
import type { Journal, Workspace } from "@axis/journal";
import {
  WorktreeManager,
  createExecGitRunner,
  isWorktreeError,
  resolveRepo,
  type DiscardConfirmation,
  type GitRunner,
  verifyMerged,
} from "@axis/worktrees";
import type { RandomSource } from "../ports/random.js";
import type { RunsService } from "../ports/runs.js";
import type { WorktreeLocator } from "../ports/worktree-locator.js";
import type { WorktreesService } from "../ports/worktrees.js";
import { fromWorktreeError, worktreeFailure } from "../worktrees/errors.js";
import { createWorktreeContentHooks } from "../worktrees/hooks.js";
import { assertSafeRestorePath } from "../worktrees/restore-paths.js";
import type { WorkspaceTerminals } from "../worktrees/guards.js";
import { createWorktreeLocator } from "../worktrees/locator.js";
import { ProjectMutex } from "../worktrees/project-mutex.js";
import { gitRemovalDone } from "../worktrees/removal-proof.js";
import { createWorktreesService, type ServiceJournal, type WorktreesServiceDeps } from "../worktrees/service.js";
import type { ManagerShape } from "../worktrees/shapes.js";

export interface WorktreesBindingDeps {
  readonly journal: ServiceJournal & Pick<Journal, "getWorkspace" | "listRuns">;
  readonly audit: Pick<AuditLog, "append">;
  /** Runs `fn` in one database transaction (nested calls join it): `(fn) => withTransaction(db, fn)` from `@axis/audit`. */
  readonly transact: <T>(fn: () => T) => T;
  readonly random: RandomSource;
  readonly runs: Pick<RunsService, "hasActiveRun">;
  /** DC-3a: the plain terminals, closed before finalise and remove. */
  readonly terminals?: WorkspaceTerminals;
  /** Monotonic milliseconds for the project trust ticket: the SAME clock the gate mints on (`clock.monotonic`). */
  readonly now: () => number;
  /** The ONE absolute git path of `HostServices.gitPath` (design step 5a, FU-GIT-RESOLVE): never looked up again. */
  readonly gitPath: string;
  /** A copy of the environment the git runner builds GIT-ENV-1 from. The host never reads `process.env` itself. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  /** The managed worktree root of `HostConfig`. */
  readonly worktreeRoot: string;
  /** How long a mutating call waits for another process's workspace lock (default: the package's own). */
  readonly lockTimeoutMs?: number;
  /** Told what a discard would lose, for the native dialog (`createWorktreesApprovals().onPreview`). */
  readonly onPreview?: (target: string, contentDigest: string, text: string, fingerprint?: string) => void;
  /** DC-4f: the erase of a removed workspace's discard backups (`discard/removal.ts`); absent: none to erase. */
  readonly discardRemoval?: WorktreesServiceDeps["discardRemoval"];
  /** DC-4f: the discard composition's readiness: `remove` refuses, before any spend, unless it is ready. */
  readonly discardReady?: WorktreesServiceDeps["discardReady"];
  /** The host's one project mutex, when the composition built it first (the discard composition takes the same one). */
  readonly mutex?: ProjectMutex;
}

/**
 * Test seams: replace the on-disk restore path check, wrap the manager shape, force the case rule. They are NOT accepted by
 * `createWorktreesBinding` and not exported from the package index; only `createWorktreesBindingForTest` takes them, so no
 * production caller can switch a check off or reach the raw manager.
 */
export interface WorktreesTestSeams {
  readonly restorePathCheck?: (workTree: string, rel: string, platform: NodeJS.Platform) => Promise<void>;
  readonly wrapManager?: (manager: ManagerShape) => ManagerShape;
  readonly caseInsensitiveFs?: boolean;
  readonly maxReports?: number;
}

export interface WorktreesBinding {
  readonly service: WorktreesService;
  readonly locator: WorktreeLocator;
  /** For `daemon.register("axis.worktrees", 1, handlers, { content })`. */
  readonly content: { readonly finalise: ApprovalContentHook; readonly remove: ApprovalContentHook };
  /** For `createWorktreesHandlers`. */
  readonly needsAttention: (workspaceId: string, method?: string) => boolean;
  /** The one project mutex (also taken by the git handlers of ticket H9). */
  readonly mutex: ProjectMutex;
  /** The GIT-SNAP-1 re-take for a registered worktree (refuses by throwing, a closed `DaemonError`): `GitOpsDeps.assertNoDrift` of ticket H9. */
  readonly assertNoDrift: (worktree: { readonly workTree: string }) => Promise<void>;
  /** DC-4f: the positive proof that git's removal of a REMOVING workspace is done (`removal-proof.ts`), for recovery. */
  readonly gitRemovalDone: (ws: Pick<Workspace, "id" | "projectId" | "worktreePath" | "branch">) => Promise<boolean>;
}

/** Runs one manager call and turns what the package throws into the closed `DaemonError` set (no message is forwarded). */
async function mapped<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof DaemonError) throw e;
    if (isWorktreeError(e)) throw fromWorktreeError(e.code, e.details["reason"]);
    throw worktreeFailure("E_INTERNAL");
  }
}

const REF_NAME = /^[^\s\0-\x1f\x7f-]\S{0,254}$/;

function adapt(manager: WorktreeManager, runner: GitRunner): ManagerShape {
  const git = (cwd: string, args: readonly string[]): Promise<{ code: number; stdout: string }> => runner.run(args, { cwd, timeoutMs: 30_000 });
  const cap = (c: unknown): DiscardConfirmation | undefined => c as DiscardConfirmation | undefined;
  return {
    resolveCommit: (repoPath, ref) =>
      mapped(async () => {
        if (!REF_NAME.test(ref) || ref.includes("..")) throw worktreeFailure("E_INVALID_ARGUMENT");
        const out = await git(repoPath, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
        const sha = out.stdout.trim();
        if (out.code !== 0 || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) throw worktreeFailure("E_NOT_FOUND", "base_ref");
        return sha;
      }),
    isMerged: (repoPath, headSha, baseBranch, baseTip) =>
      mapped(async () => (await verifyMerged({ cwd: repoPath, run: (args, extraEnv) => runner.run(args, { cwd: repoPath, timeoutMs: 30_000, extraEnv }) }, headSha, baseBranch, baseTip)) === "merged"),
    listRefs: (repoPath, prefix) =>
      mapped(async () => {
        const out = await git(repoPath, ["for-each-ref", "--format=%(refname)", "--", prefix]);
        if (out.code !== 0) throw worktreeFailure("E_INTERNAL");
        return new Set(out.stdout.split("\n").filter((l) => l !== ""));
      }),
    list: (repoPath) => mapped(() => manager.list(repoPath)),
    create: ({ repoPath, slug, baseRef, id }) =>
      mapped(async () => {
        const made = await manager.create({ repoPath, slug, baseRef, id });
        return { id: made.id, branch: made.branch, path: made.path, baseSha: made.baseSha, baseBranch: made.baseBranch };
      }),
    status: (p, expected) => mapped(() => manager.status(p, expected)),
    previewDiscard: (p, expected) => mapped(() => manager.previewDiscard(p, expected)),
    assertNoDrift: (p, expected) => mapped(() => manager.assertNoDrift(p, expected)),
    finalise: ({ path, expectedWorktree, outcome, discardConfirmation, trustedBaseBranch, trustedBaseTip }) =>
      mapped(() => manager.finalise({ path, expectedWorktree, outcome, trustedBaseBranch, trustedBaseTip, ...(discardConfirmation === undefined ? {} : { discardConfirmation: cap(discardConfirmation) as DiscardConfirmation }) })),
    remove: ({ path, expectedWorktree, deleteBranch, discardConfirmation }) =>
      mapped(() => manager.remove({ path, expectedWorktree, deleteBranch, ...(discardConfirmation === undefined ? {} : { discardConfirmation: cap(discardConfirmation) as DiscardConfirmation }) })),
    restoreFromRunBase: ({ path, runId, expectedWorktree }) => mapped(() => manager.restoreFromRunBase({ path, runId, expectedWorktree })),
  };
}

/**
 * Binds the real `@axis/worktrees` (design section 7, ticket H8): the one file that imports it. It builds ONE
 * `WorktreeManager` over a git runner pinned to the host's single `gitPath`, so nothing here (or in the package) looks
 * for git again; the worktree root and the project registry's roots are what the manager protects; and
 * `refuseIfActiveRun` asks the run supervisor, so `finalise`, `remove` and restore refuse while a run is live.
 * Ids become paths only through the journal and the locator.
 */
export function createWorktreesBinding(deps: WorktreesBindingDeps): WorktreesBinding {
  return build(deps, {});
}

/** The same binding with test seams. Not exported from `src/index.ts`. */
export function createWorktreesBindingForTest(deps: WorktreesBindingDeps, seams: WorktreesTestSeams): WorktreesBinding {
  return build(deps, seams);
}

function build(deps: WorktreesBindingDeps, seams: WorktreesTestSeams): WorktreesBinding {
  const runner = createExecGitRunner({ gitPath: deps.gitPath, baseEnv: deps.env, platform: deps.platform });
  const manager = new WorktreeManager({
    runner,
    worktreeRoot: deps.worktreeRoot,
    platform: deps.platform,
    registeredRepos: () => deps.journal.listProjects().map((p) => p.path),
    refuseIfActiveRun: (workspaceId) => {
      try {
        return deps.runs.hasActiveRun(workspaceId);
      } catch {
        return true; // fail closed: a supervisor that cannot answer counts as active
      }
    },
    ...(deps.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: deps.lockTimeoutMs }),
  });
  const shape = seams.wrapManager?.(adapt(manager, runner)) ?? adapt(manager, runner);
  const mutex = deps.mutex ?? new ProjectMutex();
  const locator = createWorktreeLocator({
    journal: deps.journal,
    worktreeRoot: deps.worktreeRoot,
    platform: deps.platform,
    resolveRepo: (p) => resolveRepo(p),
  });
  // DC-4f: the counts `remove`'s hook confirmed, handed to `remove` under the same mutex (one per workspace, taken once).
  const confirmed = new Map<string, { readonly operations: number; readonly bytes: number }>();
  const runtime = createWorktreesService({
    confirmedCounts: { take: (id) => {
      const c = confirmed.get(id);
      confirmed.delete(id);
      return c;
    } },
    journal: deps.journal,
    audit: deps.audit,
    transact: deps.transact,
    manager: shape,
    locator,
    mutex,
    runs: deps.runs,
    ...(deps.terminals === undefined ? {} : { terminals: deps.terminals }),
    ...(deps.discardRemoval === undefined ? {} : { discardRemoval: deps.discardRemoval }),
    ...(deps.discardReady === undefined ? {} : { discardReady: deps.discardReady }),
    now: deps.now,
    random: deps.random,
    platform: deps.platform,
    restorePathCheck: seams.restorePathCheck ?? assertSafeRestorePath,
    ...(seams.maxReports === undefined ? {} : { maxReports: seams.maxReports }),
    caseInsensitiveFs: seams.caseInsensitiveFs ?? (deps.platform === "win32" || deps.platform === "darwin"),
  });
  /** The git port knows a worktree by path only: the journal names the workspace that path was registered for. */
  const driftFor = (workTree: string): Promise<void> => {
    const owners = deps.journal.listWorkspaces().filter((w) => w.worktreePath === workTree);
    const only = owners.length === 1 ? owners[0] : undefined;
    return only === undefined ? Promise.reject(worktreeFailure("E_NOT_FOUND")) : shape.assertNoDrift(workTree, { path: workTree, id: only.id });
  };
  const content = createWorktreeContentHooks({
    journal: deps.journal,
    runs: deps.runs,
    locator,
    manager: shape,
    mutex,
    needsAttention: runtime.needsAttention,
    confirmCounts: (id, counts) => void confirmed.set(id, counts),
    ...(deps.discardRemoval === undefined ? {} : { discardBusy: (id: string) => (deps.discardRemoval as NonNullable<typeof deps.discardRemoval>).busy(id) }),
    ...(deps.discardReady === undefined ? {} : { discardReady: deps.discardReady }),
    ...(deps.onPreview === undefined ? {} : { onPreview: deps.onPreview }),
  });
  return { service: runtime.service, locator, content, needsAttention: runtime.needsAttention, mutex, assertNoDrift: (w) => driftFor(w.workTree), gitRemovalDone: (ws) => gitRemovalDone({ journal: deps.journal, manager: shape }, ws) };
}
