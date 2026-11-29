// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 4 (docs/design/files-contract.md sections 2 and 3.8): the files admission. One owner per call holds every
// descriptor the call opens, admits the root by the RECORDED repository identity (never by rediscovery or by the trust flag),
// and settles: no descriptor is closed while a lookup through it is pending, each is closed exactly once, and an open that
// completes after closing began is closed on arrival.
import { constants } from "node:fs";
import { lstat, open, readlink, realpath, type FileHandle } from "node:fs/promises";
import { posix } from "node:path";
import type { RootAnchor } from "@axis/broker";
import { bindingMatches, readRepositoryBinding, type BindingFs } from "../projects/binding.js";

/** Descriptors one call may hold at once (section 3.8: 4 admission, 2 listing, 2 walk). */
export const MAX_CALL_DESCRIPTORS = 8;
/** Files calls in flight or still settling, daemon-wide. */
export const MAX_FILES_CALLS = 32;
/** Of those, per project: one dead mount (a syscall that never returns keeps its call's slot) cannot take every slot. */
export const MAX_PROJECT_CALLS = 8;
/** The largest `.git` pointer, `commondir` or `gitdir` file admission reads. */
const MAX_SMALL = 4096;

/** A refusal of admission, as the files mapper (PR 5) turns it into the wire's closed codes. */
export class AdmissionRefusal extends Error {
  constructor(
    readonly code: "E_NOT_FOUND" | "E_UNAVAILABLE",
    readonly reason: "not_found" | "unavailable" | "anchor_closed" | "budget",
  ) {
    super("admission refused");
    this.name = "AdmissionRefusal";
  }
}
const notFound = (): AdmissionRefusal => new AdmissionRefusal("E_NOT_FOUND", "not_found");
const unavailable = (): AdmissionRefusal => new AdmissionRefusal("E_UNAVAILABLE", "unavailable");

/** The limits of section 3.8, daemon-wide and per project: a call over either refuses at once and opens nothing. */
export class FilesCallLimit {
  #active = 0;
  readonly #per = new Map<string, number>();
  constructor(
    readonly max = MAX_FILES_CALLS,
    readonly perProject = MAX_PROJECT_CALLS,
  ) {}
  get active(): number {
    return this.#active;
  }
  activeFor(projectId: string): number {
    return this.#per.get(projectId) ?? 0;
  }
  /** Takes a slot or refuses. The slot is released by the call's `Admission.settle`, never earlier. */
  acquire(projectId: string): () => void {
    const mine = this.#per.get(projectId) ?? 0;
    if (this.#active >= this.max || mine >= this.perProject) throw new AdmissionRefusal("E_UNAVAILABLE", "budget");
    this.#active++;
    this.#per.set(projectId, mine + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#active--;
      const left = (this.#per.get(projectId) ?? 1) - 1;
      if (left === 0) this.#per.delete(projectId);
      else this.#per.set(projectId, left);
    };
  }
}

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const idOf = (s: { dev: bigint; ino: bigint }): string => `${s.dev}:${s.ino}`;

export interface OwnedDir {
  readonly handle: FileHandle;
  readonly fd: number;
  readonly id: string;
  /** The anchor the broker borrows: live until settlement starts, every lookup registered as pending. */
  readonly anchor: RootAnchor;
}

/** Anything a call owns and must close: a file handle, or a broker file, directory or enumeration it opened. */
export interface Owned {
  close(): Promise<void>;
}

/** One call's descriptors and their settlement (section 3.8). */
export class Admission {
  readonly #handles = new Set<Owned>();
  readonly #closed = new Set<Owned>();
  #closing = false;
  #pending = 0;
  #idle: Array<() => void> = [];
  #settling: Promise<void> | undefined;
  #peak = 0;
  readonly #release: () => void;
  /** The project this call is charged to; admission refuses any other project (the per-project limit depends on it). */
  readonly projectId: string;
  /** Close calls made, per handle: a test asserts each is exactly one. */
  readonly closes = new Map<Owned, number>();

  /** `projectId` is the call's project (a workspace's own project), charged against the per-project limit. */
  constructor(limit: FilesCallLimit, projectId: string) {
    this.#release = limit.acquire(projectId);
    this.projectId = projectId;
  }

  get live(): boolean {
    return !this.#closing;
  }
  get open(): number {
    return this.#handles.size;
  }
  /** The most descriptors this call held at once (section 3.8: never more than 8). */
  get peak(): number {
    return this.#peak;
  }
  get pending(): number {
    return this.#pending;
  }

  /** Registers one lookup that uses this call's descriptors; refused once closing. Release in `finally`. */
  enter(): () => void {
    if (this.#closing) throw new AdmissionRefusal("E_UNAVAILABLE", "anchor_closed");
    this.#pending++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#pending--;
      if (this.#pending === 0) for (const w of this.#idle.splice(0)) w();
    };
  }

  /** Adopts a handle the call opened. A handle that arrives after closing began is closed at once (a late open). */
  async adopt<T extends Owned>(h: T): Promise<T> {
    if (this.#closing) {
      await this.#closeOnce(h);
      throw new AdmissionRefusal("E_UNAVAILABLE", "anchor_closed");
    }
    if (this.#handles.size >= MAX_CALL_DESCRIPTORS) {
      await this.#closeOnce(h);
      throw new AdmissionRefusal("E_UNAVAILABLE", "budget");
    }
    this.#handles.add(h);
    this.#peak = Math.max(this.#peak, this.#handles.size);
    return h;
  }

  /** Opens a directory by path `O_DIRECTORY | O_NOFOLLOW` and owns it, with its identity and an anchor over it. */
  async openDir(path: string): Promise<OwnedDir> {
    const release = this.enter();
    try {
      const h = await this.adopt(await open(path, DIR_FLAGS));
      const id = idOf(await h.stat({ bigint: true }));
      return { handle: h, fd: h.fd, id, anchor: this.anchorOver(h.fd, id) };
    } finally {
      release();
    }
  }

  anchorOver(fd: number, id: string): RootAnchor {
    return { fd, id, live: () => this.live, enter: () => this.enter() };
  }

  /** Closes one adopted handle early (a transient read), exactly once, and gives its budget back. */
  async settleOne(h: Owned): Promise<void> {
    this.#handles.delete(h);
    await this.#closeOnce(h);
  }

  async #closeOnce(h: Owned): Promise<void> {
    if (this.#closed.has(h)) return;
    this.#closed.add(h);
    this.closes.set(h, (this.closes.get(h) ?? 0) + 1);
    await h.close().catch(() => undefined);
  }

  /**
   * Settlement, on every exit: stop new lookups, wait until every pending lookup has settled (a timed-out binding read included),
   * then close each descriptor exactly once, then release the call's slot. The reply may already have been sent.
   */
  settle(): Promise<void> {
    // Every caller waits for the same settlement: a second settle() never returns before the pending lookups drained.
    this.#settling ??= this.#settle();
    return this.#settling;
  }

  async #settle(): Promise<void> {
    this.#closing = true;
    if (this.#pending > 0) await new Promise<void>((r) => this.#idle.push(r));
    for (const h of [...this.#handles]) await this.#closeOnce(h);
    this.#handles.clear();
    this.#release();
  }
}

/** The project and workspace rows admission reads (the journal's). */
export interface AdmissionJournal {
  getProject(id: string): { readonly path: string; readonly commonDir: string | null; readonly gitDirId: string | null } | undefined;
  getWorkspace(id: string): { readonly projectId: string; readonly worktreePath: string | null; readonly state: string } | undefined;
}
export interface AdmissionDeps {
  readonly journal: AdmissionJournal;
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  /**
   * The call's own deadline or cancellation. Admission stops at its next step and refuses `unavailable`. A file system call
   * already in flight cannot be interrupted: its lookup stays pending, so the call's descriptors and slot stay charged until
   * it returns, and the per-project limit bounds how many slots one hung mount can hold.
   */
  readonly signal?: AbortSignal;
}
const step = (deps: AdmissionDeps): void => {
  if (deps.signal?.aborted === true) throw unavailable();
};
const own = (e: unknown): never => {
  throw e instanceof AdmissionRefusal ? e : notFound();
};
/** Runs a check with its descriptor lookups registered as pending, so settlement cannot close them underneath it. */
async function held<T>(adm: Admission, fn: () => Promise<T>): Promise<T> {
  const release = adm.enter();
  try {
    return await fn();
  } finally {
    release();
  }
}
/** What a successful admission gives the call: the root, its anchor, and the identity recheck to run after the last read. */
export interface Admitted {
  readonly root: string;
  readonly anchor: RootAnchor;
  recheck(): Promise<void>;
}

/**
 * A `BindingFs` whose lookups under the project path go through the project root's descriptor: the binding's `.git` checks
 * then read the admitted directory, not whatever the path names now. The project path itself is still checked by name: that
 * is the registered-path invariant (it must be its own real path).
 */
function bindingThrough(dir: OwnedDir, path: string, adm: Admission): BindingFs {
  const via = (p: string): string => (p.startsWith(`${path}/`) ? `/proc/self/fd/${dir.fd}/${p.slice(path.length + 1)}` : p);
  return {
    realpath: (p) => realpath(p),
    lstat: async (p) => {
      const release = adm.enter();
      try {
        return await lstat(via(p), { bigint: true });
      } finally {
        release();
      }
    },
  };
}

/** The registered path still names the directory the descriptor holds, and is its own real path. */
async function samePlace(path: string, dir: OwnedDir): Promise<void> {
  const [real, at] = await Promise.all([realpath(path), lstat(path, { bigint: true })]).catch(() => {
    throw notFound();
  });
  if (real !== path || idOf(at) !== dir.id) throw notFound();
}

async function boundProject(deps: AdmissionDeps, projectId: string, adm: Admission): Promise<{ readonly row: NonNullable<ReturnType<AdmissionJournal["getProject"]>>; readonly dir: OwnedDir; check(): Promise<void> }> {
  if (deps.platform !== "linux" || process.platform !== "linux") throw unavailable();
  // The call's slot must be charged to the project admitted, or one dead mount could escape the per-project limit.
  if (adm.projectId !== projectId) throw unavailable();
  const row = deps.journal.getProject(projectId);
  if (row === undefined || row.commonDir === null || row.gitDirId === null) throw notFound();
  step(deps);
  const dir = await adm.openDir(row.path).catch(own);
  const check = (): Promise<void> =>
    held(adm, async () => {
      step(deps);
      await samePlace(row.path, dir);
      const o = { platform: deps.platform, uid: deps.uid, fs: bindingThrough(dir, row.path, adm) };
      const b = await readRepositoryBinding(row.path, deps.signal === undefined ? o : { ...o, signal: deps.signal });
      if (!b.ok) throw b.reason === "unavailable" ? unavailable() : notFound();
      if (!bindingMatches(row, b.binding)) throw notFound();
    });
  await check();
  return { row, dir, check };
}

/** `{ projectId }`: the registered path, admitted only by its recorded repository identity (section 2). */
export async function admitCheckout(deps: AdmissionDeps, projectId: string, adm: Admission): Promise<Admitted> {
  const p = await boundProject(deps, projectId, adm);
  return { root: p.row.path, anchor: p.dir.anchor, recheck: p.check };
}

const GITDIR = /^gitdir: (.+?)\r?\n?$/;

/** Reads a small file through a directory handle: one name, never followed. */
async function readSmall(dirFd: number, name: string, adm: Admission): Promise<string> {
  const release = adm.enter();
  try {
    const h = await adm.adopt(await open(`/proc/self/fd/${dirFd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
    try {
      const st = await h.stat();
      if (!st.isFile() || st.size > MAX_SMALL) throw notFound();
      // Bounded by the buffer, not by the size seen above: a writer may grow the file in between.
      const buf = Buffer.alloc(MAX_SMALL + 1);
      let n = 0;
      while (n < buf.length) {
        const { bytesRead } = await h.read(buf, n, buf.length - n, n);
        if (bytesRead === 0) break;
        n += bytesRead;
      }
      if (n > MAX_SMALL) throw notFound();
      return buf.subarray(0, n).toString("utf8");
    } finally {
      await adm.settleOne(h);
    }
  } finally {
    release();
  }
}

/**
 * `{ workspaceId }`: its own project's bound repository, and the workspace root a linked worktree of it, checked through the
 * opened common and admin directories, independently of the trust flag (section 2). This is the membership test of the trust
 * gate's `worktreeBelongs`, reimplemented through descriptors (that helper is path-based), and stricter: the admin directory
 * is reached one no-follow name at a time from the common directory's handle, matched by its own path and `dev:ino`, and
 * its `gitdir` back-pointer must name this root's `.git`.
 *
 * Only an absolute `gitdir:` pointer is accepted. A worktree made with relative paths (`worktree.useRelativePaths`) is
 * refused: that fails closed.
 *
 * Descriptors: the project root, the common directory, the workspace root and the admin directory are held (4); `worktrees`
 * and each small read are transient, one at a time, so admission peaks at 5 and a recheck adds 1.
 */
export async function admitWorkspace(deps: AdmissionDeps, workspaceId: string, adm: Admission): Promise<Admitted> {
  const ws = deps.journal.getWorkspace(workspaceId);
  if (ws === undefined || ws.worktreePath === null || ws.state !== "READY") throw notFound();
  const root = ws.worktreePath;
  const p = await boundProject(deps, ws.projectId, adm);
  const commonDir = p.row.commonDir as string;
  step(deps);
  const common = await adm.openDir(commonDir).catch(own);
  step(deps);
  const wt = await adm.openDir(root).catch(own);
  const target = GITDIR.exec(await readSmall(wt.fd, ".git", adm).catch(own))?.[1];
  if (target === undefined || !posix.isAbsolute(target)) throw notFound();
  const name = posix.basename(target);
  const adminPath = posix.join(commonDir, "worktrees", name);
  if (target !== adminPath || name === "" || name === "." || name === ".." || name.includes("\0")) throw notFound();
  // One no-follow name at a time from the common directory's handle: `worktrees` itself may not be a link.
  step(deps);
  const trees = await adm.openDir(`/proc/self/fd/${common.fd}/worktrees`).catch(own);
  let admin: OwnedDir;
  try {
    admin = await adm.openDir(`/proc/self/fd/${trees.fd}/${name}`).catch(own);
  } finally {
    await adm.settleOne(trees.handle);
  }
  const check = (): Promise<void> =>
    held(adm, async () => {
      await p.check();
      step(deps);
      const at = async (fd: number): Promise<{ readonly path: string; readonly id: string | undefined }> => ({
        path: await readlink(`/proc/self/fd/${fd}`).catch(() => ""),
        id: await lstat(`/proc/self/fd/${fd}/.`, { bigint: true }).then(idOf, () => undefined),
      });
      const c = await at(common.fd);
      if (c.path !== commonDir || c.id !== p.row.gitDirId) throw notFound();
      // The descriptor's path ties it to its name; the name's own identity, looked up now, must be the descriptor's.
      const a = await at(admin.fd);
      const named = await lstat(adminPath, { bigint: true }).then(idOf, () => undefined);
      if (a.path !== adminPath || named !== admin.id) throw notFound();
      await samePlace(root, wt);
      const text = (await readSmall(admin.fd, "commondir", adm).catch(own)).trim();
      if (posix.resolve(adminPath, text) !== commonDir) throw notFound();
      const back = (await readSmall(admin.fd, "gitdir", adm).catch(own)).trim();
      if (back !== posix.join(root, ".git")) throw notFound();
      const pointer = GITDIR.exec(await readSmall(wt.fd, ".git", adm).catch(own))?.[1];
      if (pointer !== target) throw notFound();
    });
  await check();
  return { root, anchor: wt.anchor, recheck: check };
}
