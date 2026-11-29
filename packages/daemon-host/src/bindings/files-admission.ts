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

/** The daemon-wide limit of section 3.8: a call over it refuses at once and opens nothing. */
export class FilesCallLimit {
  #active = 0;
  constructor(readonly max = MAX_FILES_CALLS) {}
  get active(): number {
    return this.#active;
  }
  /** Takes a slot or refuses. The slot is released by the call's `Admission.settle`, never earlier. */
  acquire(): () => void {
    if (this.#active >= this.max) throw new AdmissionRefusal("E_UNAVAILABLE", "budget");
    this.#active++;
    let done = false;
    return () => {
      if (!done) this.#active--;
      done = true;
    };
  }
}

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const idOf = (s: { dev: bigint; ino: bigint }): string => `${s.dev}:${s.ino}`;

export interface OwnedDir {
  readonly fd: number;
  readonly id: string;
  /** The anchor the broker borrows: live until settlement starts, every lookup registered as pending. */
  readonly anchor: RootAnchor;
}

/** One call's descriptors and their settlement (section 3.8). */
export class Admission {
  readonly #handles = new Set<FileHandle>();
  readonly #closed = new Set<FileHandle>();
  #closing = false;
  #pending = 0;
  #idle: Array<() => void> = [];
  readonly #release: () => void;
  /** Close calls made, per handle: a test asserts each is exactly one. */
  readonly closes = new Map<FileHandle, number>();

  constructor(limit: FilesCallLimit) {
    this.#release = limit.acquire();
  }

  get live(): boolean {
    return !this.#closing;
  }
  get open(): number {
    return this.#handles.size;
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
  async adopt(h: FileHandle): Promise<FileHandle> {
    if (this.#closing) {
      await this.#closeOnce(h);
      throw new AdmissionRefusal("E_UNAVAILABLE", "anchor_closed");
    }
    if (this.#handles.size >= MAX_CALL_DESCRIPTORS) {
      await this.#closeOnce(h);
      throw new AdmissionRefusal("E_UNAVAILABLE", "budget");
    }
    this.#handles.add(h);
    return h;
  }

  /** Opens a directory by path `O_DIRECTORY | O_NOFOLLOW` and owns it, with its identity and an anchor over it. */
  async openDir(path: string): Promise<OwnedDir> {
    const release = this.enter();
    try {
      const h = await this.adopt(await open(path, DIR_FLAGS));
      const id = idOf(await h.stat({ bigint: true }));
      return { fd: h.fd, id, anchor: this.anchorOver(h.fd, id) };
    } finally {
      release();
    }
  }

  anchorOver(fd: number, id: string): RootAnchor {
    return { fd, id, live: () => this.live, enter: () => this.enter() };
  }

  /** Closes one adopted handle early (a transient read), exactly once, and gives its budget back. */
  async settleOne(h: FileHandle): Promise<void> {
    this.#handles.delete(h);
    await this.#closeOnce(h);
  }

  async #closeOnce(h: FileHandle): Promise<void> {
    if (this.#closed.has(h)) return;
    this.#closed.add(h);
    this.closes.set(h, (this.closes.get(h) ?? 0) + 1);
    await h.close().catch(() => undefined);
  }

  /**
   * Settlement, on every exit: stop new lookups, wait until every pending lookup has settled (a timed-out binding read included),
   * then close each descriptor exactly once, then release the call's slot. The reply may already have been sent.
   */
  async settle(): Promise<void> {
    if (this.#closing && this.#handles.size === 0) return;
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
  const row = deps.journal.getProject(projectId);
  if (row === undefined || row.commonDir === null || row.gitDirId === null) throw notFound();
  const dir = await adm.openDir(row.path).catch((e: unknown) => {
    throw e instanceof AdmissionRefusal ? e : notFound();
  });
  const check = async (): Promise<void> => {
    await samePlace(row.path, dir);
    const b = await readRepositoryBinding(row.path, { platform: deps.platform, uid: deps.uid, fs: bindingThrough(dir, row.path, adm) });
    if (!b.ok) throw b.reason === "unavailable" ? unavailable() : notFound();
    if (!bindingMatches(row, b.binding)) throw notFound();
  };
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
      if (!st.isFile() || st.size > 4096) throw notFound();
      return (await h.readFile()).toString("utf8");
    } finally {
      await adm.settleOne(h);
    }
  } finally {
    release();
  }
}

/**
 * `{ workspaceId }`: its own project's bound repository, and the workspace root a linked worktree of it, checked through the
 * opened common and admin directories, independently of the trust flag (section 2).
 */
export async function admitWorkspace(deps: AdmissionDeps, workspaceId: string, adm: Admission): Promise<Admitted> {
  const ws = deps.journal.getWorkspace(workspaceId);
  if (ws === undefined || ws.worktreePath === null || ws.state !== "READY") throw notFound();
  const root = ws.worktreePath;
  const p = await boundProject(deps, ws.projectId, adm);
  const commonDir = p.row.commonDir as string;
  const common = await adm.openDir(commonDir).catch((e: unknown) => {
    throw e instanceof AdmissionRefusal ? e : notFound();
  });
  const wt = await adm.openDir(root).catch((e: unknown) => {
    throw e instanceof AdmissionRefusal ? e : notFound();
  });
  // The admin directory is opened through the common directory's handle, so it is the bound repository's own.
  const m = GITDIR.exec(await readSmall(wt.fd, ".git", adm).catch((e: unknown) => {
    throw e instanceof AdmissionRefusal ? e : notFound();
  }));
  const target = m?.[1];
  if (target === undefined || !posix.isAbsolute(target)) throw notFound();
  const name = posix.basename(target);
  if (posix.dirname(target) !== posix.join(commonDir, "worktrees") || name === "" || name === "." || name === "..") throw notFound();
  const admin = await adm.openDir(`/proc/self/fd/${common.fd}/worktrees/${name}`).catch((e: unknown) => {
    throw e instanceof AdmissionRefusal ? e : notFound();
  });
  const check = async (): Promise<void> => {
    await p.check();
    if ((await readlink(`/proc/self/fd/${common.fd}`).catch(() => "")) !== commonDir) throw notFound();
    const st = await lstat(`/proc/self/fd/${common.fd}/.`, { bigint: true }).catch(() => undefined);
    if (st === undefined || idOf(st) !== p.row.gitDirId) throw notFound();
    await samePlace(root, wt);
    const text = (await readSmall(admin.fd, "commondir", adm).catch((e: unknown) => {
      throw e instanceof AdmissionRefusal ? e : notFound();
    })).trim();
    if (posix.resolve(posix.join(commonDir, "worktrees", name), text) !== commonDir) throw notFound();
    const pointer = GITDIR.exec(await readSmall(wt.fd, ".git", adm).catch(() => ""))?.[1];
    if (pointer !== target) throw notFound();
  };
  await check();
  return { root, anchor: wt.anchor, recheck: check };
}
