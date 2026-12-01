// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard handler over real pieces (DC-4e): a repository with a linked worktree DC-1a admits, a file journal whose
// project and workspace rows match it, the backup store, the core, the release, the settlement, the review service and the
// discard's file system. The trust gate mints genuine tickets; its answer, the registry's revoke and the runs are the
// test's. `openHandlerRig(spec)` reopens the same data directory and worktree (the crash child, a restart).
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AuditLog, openDatabase, withTransaction, type DatabaseSync } from "@axis/audit";
import type { HandlerContext } from "@axis/daemon";
import { createNodeRunner, type GitOpsDeps } from "@axis/git-ops";
import { Journal } from "@axis/journal";
import { openBackupStore, type BackupStore } from "../src/bindings/backup-store.js";
import { createDiscardFs } from "../src/bindings/discard-fs.js";
import { FilesCallLimit } from "../src/bindings/files-admission.js";
import { createDiscardCore, FILE_BYTES } from "../src/discard/core.js";
import { createDiscardHunksHandler, type DiscardHandlerDeps } from "../src/discard/discard-handler.js";
import { createDiscardReads } from "../src/discard/reads.js";
import { createRestoreHandler } from "../src/discard/restore-handler.js";
import { createDiscardRelease, journalTx } from "../src/discard/release.js";
import { createBackupAdmission, createRunningRegistry } from "../src/discard/running.js";
import { createDiscardSettlement } from "../src/discard/settle.js";
import { mintTicket } from "../src/gate/project-ticket.js";
import { untrusted } from "../src/gate/project-trust.js";
import { fileIdOf, isProtected, versionIdOf } from "../src/handlers/review-wire.js";
import { createReviewService, createTempIndexProvider } from "../src/index.js";
import { ProjectMutex } from "../src/worktrees/project-mutex.js";
import { lockFor } from "./backup-store-lock.js";
import { git, world } from "./files-admission-rig.js";

const PATHS = process.env["PATH"] ?? "/usr/bin:/bin";
export const T = "2026-11-30T00:00:00.000Z";

/** Where a rig lives, so a child process or a restart can open the same one. */
export interface RigSpec {
  readonly root: string;
  readonly dir: string;
  readonly repo: { readonly path: string; readonly commonDir: string; readonly gitDirId: string };
  readonly wt: string;
  readonly workspaceId?: string;
}

/** A fresh repository, worktree and data directory; `files` are committed to the base, then `edits` written to the worktree. */
export function newHandlerWorld(files: Record<string, string | Buffer>): RigSpec {
  const w = world();
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(w.a.path, p)), { recursive: true });
    writeFileSync(join(w.a.path, p), c);
  }
  git(w.a.path, "add", "-A");
  git(w.a.path, "commit", "-q", "-m", "files");
  const wt = join(w.root, "ws1");
  git(w.a.path, "worktree", "add", "-q", "-b", "axis/ws1", wt);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "axis-discard-handler-")));
  return { root: w.root, dir, repo: w.a, wt };
}

export interface HandlerKnobs {
  untrusted?: boolean;
  revokedAfter?: number;
  runActive?: boolean;
  scan?: (text: string) => Promise<number>;
  wrapFs?: (fs: DiscardHandlerDeps["fs"]) => DiscardHandlerDeps["fs"];
  wrapCore?: (core: DiscardHandlerDeps["core"]) => DiscardHandlerDeps["core"];
  onAdmit?: () => void;
  sweepTemps?: DiscardHandlerDeps["sweepTemps"];
  /** The window the registry reports revoked, read at each check (undefined: none). */
  revokedWindow?: () => string | undefined;
  observe?: DiscardHandlerDeps["observe"];
  admission?: import("../src/discard/running.js").BackupAdmission;
  wrapRestoreCore?: (core: ReturnType<typeof createDiscardCore>) => ReturnType<typeof createDiscardCore>;
  /** Runs as the core reads the store's usage (inside the intent, before the puts). */
  onUsage?: () => void;
  /** The handlers' end deadline (sweep and observations). */
  endDeadlineMs?: number;
  /** Live settlement's sweep, around the file system's own, and its observation timeout. */
  settlementSweep?: (real: DiscardHandlerDeps["sweepTemps"], ...a: Parameters<DiscardHandlerDeps["sweepTemps"]>) => Promise<number>;
  settlementTimeoutMs?: number;
  /** The broker file system the discard's file system uses (hooks), and its clock for the sweep's grace. */
  brokerFs?: import("../src/bindings/files-fs.js").BrokerFs;
  fsNow?: () => number;
  /** The files call limit the discard's file system takes a slot of (the host's shared one; default a fresh one). */
  limit?: FilesCallLimit;
}

/** Opens (or reopens) the rig's journal, store and services. The first open records the project and the workspace. */
export async function openHandlerRig(spec: RigSpec, knobs: HandlerKnobs = {}) {
  const db: DatabaseSync = openDatabase(join(spec.dir, "axis.db"));
  const log = new AuditLog(db);
  const journal = Journal.open(db, { audit: log, now: () => new Date(T) });
  let workspaceId = spec.workspaceId;
  if (workspaceId === undefined) {
    db.prepare("INSERT INTO projects (id, path, display_name, trusted, common_dir, git_dir_id, created_at, updated_at) VALUES ('p', ?, 'P', 1, ?, ?, ?, ?)").run(spec.repo.path, spec.repo.commonDir, spec.repo.gitDirId, T, T);
    workspaceId = journal.createWorkspace({ projectId: "p", branch: "axis/ws1", baseRef: "main", baseSha: git(spec.repo.path, "rev-parse", "HEAD").trim(), createdBy: "user" }).value.id;
    journal.setWorktreePath(workspaceId, spec.wt, "user");
    journal.transitionWorkspace(workspaceId, "READY");
  }
  const clock = { t: 0 };
  const store: BackupStore = await openBackupStore(spec.dir, { lock: lockFor(spec.dir), uid: process.getuid?.(), platform: "linux" });
  const coreStore = knobs.onUsage === undefined ? store : { ...store, usage: async () => ((knobs.onUsage as () => void)(), store.usage()) };
  const rawCore = createDiscardCore({ journal, audit: { append: (e) => log.append(e) }, transact: (fn) => withTransaction(db, fn), store: coreStore, now: () => clock.t });
  const release = createDiscardRelease({ journal, audit: { append: (e) => log.append(e) }, tx: journalTx(db), store });
  const dfs = createDiscardFs({ journal, limit: knobs.limit ?? new FilesCallLimit(), platform: "linux", maxFileBytes: FILE_BYTES, ...(knobs.brokerFs === undefined ? {} : { fs: knobs.brokerFs }), ...(knobs.fsNow === undefined ? {} : { now: knobs.fsNow }) });
  const observe = dfs.observe;
  const settlement = createDiscardSettlement({
    journal, store, core: rawCore, release, observe,
    sweepTemps: knobs.settlementSweep === undefined ? dfs.sweepTemps : (...a) => (knobs.settlementSweep as NonNullable<typeof knobs.settlementSweep>)(dfs.sweepTemps, ...a),
    ...(knobs.settlementTimeoutMs === undefined ? {} : { observeTimeoutMs: knobs.settlementTimeoutMs }),
  });
  const running = createRunningRegistry();
  const home = join(spec.root, "home");
  if (!existsSync(home)) mkdirSync(home);
  const indexDir = join(spec.root, "indexes");
  if (!existsSync(indexDir)) mkdirSync(indexDir);
  const gitOps: GitOpsDeps = { runner: createNodeRunner({ allowPtyContext: true, allowUnpinnedGit: true }), env: { daemon: { PATH: PATHS, HOME: home }, pty: { PATH: PATHS, HOME: home } }, runHooks: false, isCliRunActive: () => false, assertNoDrift: async () => undefined };
  const ws = workspaceId;
  const review = createReviewService({
    git: gitOps,
    locator: { async locate(id: string) {
      if (id !== ws) throw Object.assign(new Error("unknown"), { code: "E_NOT_FOUND" });
      return { workTree: spec.wt, gitDir: join(spec.repo.commonDir, "worktrees", "ws1") };
    } },
    tempIndex: createTempIndexProvider(indexDir),
    fileExists: async (p) => existsSync(p),
  });
  let revokeChecks = 0;
  /** Review rounds opened, by any caller. */
  const rounds = { count: 0 };
  const counted = { open: (...a: Parameters<typeof review.open>) => (rounds.count++, review.open(...a)) };
  const deps: DiscardHandlerDeps = {
    review: counted,
    journal,
    // A run of THIS workspace only: any other id is not running.
    runs: { hasActiveRun: (id: string) => knobs.runActive === true && id === ws },
    scan: knobs.scan ?? (async () => 0),
    mutex: new ProjectMutex(),
    settlement,
    running,
    admission: knobs.admission ?? createBackupAdmission(),
    gate: { admit: async ({ projectId, workspaceId: w }) => {
      knobs.onAdmit?.();
      if (knobs.untrusted === true) throw untrusted();
      return mintTicket(projectId, w, clock.t);
    } },
    revoked: { isRevoked: (subject: { readonly windowId: string }) => (knobs.revokedWindow !== undefined ? subject.windowId === knobs.revokedWindow() : knobs.revokedAfter !== undefined && ++revokeChecks > knobs.revokedAfter) },
    core: knobs.wrapCore?.(rawCore) ?? rawCore,
    fs: knobs.wrapFs?.(dfs) ?? dfs,
    sweepTemps: knobs.sweepTemps ?? dfs.sweepTemps,
    ...(knobs.endDeadlineMs === undefined ? {} : { endDeadlineMs: knobs.endDeadlineMs }),
    observe: knobs.observe ?? observe,
  };
  const handler = createDiscardHunksHandler(deps);
  // The restore over the same pieces; its core is the whole one (it also begins restores and reads blobs).
  const restoreHandler = createRestoreHandler({ ...deps, core: knobs.wrapRestoreCore?.(rawCore) ?? rawCore });
  const reads = createDiscardReads({ journal });
  /** How many times a handler said its side effect may have happened (`effectPossible`). */
  const effects = { count: 0 };
  const context = (signal: AbortSignal = new AbortController().signal, actor = "user", o: { readonly hostWindowId?: string } = {}): HandlerContext =>
    ({ identity: { actor, windowId: "w1", connectionId: "c".repeat(22), clientKind: "desktop", ...o }, signal, effectPossible: () => void effects.count++ }) as unknown as HandlerContext;
  /** The selection of `hunks` (by index) of `path`, as `axis.review/1.hunks` would have shown them. */
  const select = async (path: string, hunks: readonly number[], ack = false) => {
    const round = await review.open(ws, { caller: { actor: "user", connectionId: "c".repeat(22), windowId: "w1" }, signal: new AbortController().signal });
    const f = round.files.find((x) => x.path === path);
    if (f === undefined) throw new Error(`${path} is not in the round`);
    const loaded = await round.hunks(path);
    const ids = loaded.kind === "hunks" ? hunks.map((i) => loaded.hunks[i]?.id as string) : ["0".repeat(64)];
    return { head: round.head, item: { fileId: fileIdOf(path), versionId: versionIdOf(f, isProtected(f)), hunkIds: ids, ...(ack ? { acknowledgedHunkIds: ids } : {}) } };
  };
  const discard = async (items: Array<{ head: string; item: unknown }>, signal?: AbortSignal, actor?: string) =>
    handler(context(signal, actor), { id: ws, head: (items[0] as { head: string }).head, selection: items.map((i) => i.item) } as never);
  /** A restore of `paths` (by review fileId) from the discard `operationId`. */
  const restore = async (operationId: string, paths: readonly string[], o: { acceptUncertain?: true; signal?: AbortSignal; actor?: string } = {}) =>
    restoreHandler(context(o.signal, o.actor), { id: ws, operationId, fileIds: paths.map(fileIdOf), ...(o.acceptUncertain ? { acceptUncertain: true } : {}) } as never);
  const rows = (): Array<{ action: string; actor: string; payload: Record<string, unknown> }> =>
    (db.prepare("SELECT action, actor, payload FROM audit_events WHERE action LIKE 'worktree.%' ORDER BY seq").all() as Array<{ action: string; actor: string; payload: string }>).map((r) => ({ action: r.action, actor: r.actor, payload: JSON.parse(r.payload) as Record<string, unknown> }));
  const close = async (): Promise<void> => {
    await store.close();
    db.close();
  };
  return { close, effects, rounds, restore, restoreHandler, spec: { ...spec, workspaceId: ws }, db, log, journal, store, core: rawCore, release, settlement, running, dfs, observe, review, handler, reads, deps, clock, context, select, discard, rows, workspaceId: ws };
}
export type HandlerRig = Awaited<ReturnType<typeof openHandlerRig>>;
