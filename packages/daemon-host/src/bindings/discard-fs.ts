// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4e (docs/design/discard-file-system.md): the discard's own file system, the only DC-4 code that reaches the broker.
// One call per workspace, as axis.files does: a slot of the per-project limit, DC-1a's admission of the workspace (its root
// as a descriptor), every lookup one name through a handle, the identity rechecked after intake and before each write, and
// settlement on every exit. Linux only (the anchored root needs descriptor paths); elsewhere every call refuses.
//
// What leaves this module is exactly four functions: `withWorkspace` (whose callback gets only `intake` and `replace`),
// `observe` and `sweepTemps`. The broker's writable file system and the call's descriptors never leave it.
//
// - `intake`: each selected file read ONCE through the anchored walk, with no link in any component (`symlink`), the git
//   directory refused (`unsafe_path`), one link (`hard_link`), two selections never one file (`alias`), at most the
//   per-file bound (`too_large`), owned as a new file in its directory would be (`not_owned`), and its directory writable
//   (`not_writable`). The bytes are copied out, at their own length: nothing larger is kept.
// - `replace`: DC-4a's anchored durable replace, its compare-and-swap on the digest of the bytes intake read, and the last
//   check through the handles right before the rename (the same file, one link, and the temporary file's ACTUAL owner and
//   group equal to the replaced file's); then a read-back through the anchor, no link followed.
import { access, constants, readFile } from "node:fs/promises";
import { BrokerError, contentDigest, nodeBrokerFs, openContained, openContainedDir, replaceAnchored, resolveTarget, type BrokerFs, type ContainDeps, type FileStat } from "@axis/broker";
import { createObserveIn, parentDir, ROOT_ID, sweepIn, type DiscardInner } from "./discard-fs-observe.js";

export { parentDir, ROOT_ID } from "./discard-fs-observe.js";
import { Admission, AdmissionRefusal, admitWorkspace, type AdmissionJournal, type FilesCallLimit } from "./files-admission.js";
import { admittedWritableFs } from "./files-fs.js";

export type DiscardFsReason = "symlink" | "alias" | "hard_link" | "not_owned" | "not_writable" | "too_large" | "changed" | "not_found" | "unsafe_path" | "unavailable" | "unsupported" | "busy";

/** A closed refusal of the discard's file system; the handler maps it to its wire reason. */
export class DiscardFsRefusal extends Error {
  constructor(readonly reason: DiscardFsReason) {
    super(reason);
    this.name = "DiscardFsRefusal";
  }
}
const refuse = (reason: DiscardFsReason): never => {
  throw new DiscardFsRefusal(reason);
};

export interface DiscardFsDeps {
  readonly journal: AdmissionJournal;
  readonly limit: FilesCallLimit;
  readonly platform: NodeJS.Platform;
  /** The per-file bound (section 9.3): a larger file is refused at intake and never read past it. */
  readonly maxFileBytes: number;
  readonly fs?: BrokerFs;
  /** The daemon's effective user and group (`geteuid`; the daemon is never setgid, so its real gid is the effective one). */
  readonly ids?: () => { readonly uid: number; readonly gid: number };
  /** `access(path, W_OK | X_OK)` of a directory's descriptor path (tests replace it). */
  readonly writable?: (fdPath: string) => Promise<boolean>;
  /** Milliseconds since the epoch, for the sweep's grace (tests replace it). */
  readonly now?: () => number;
  /** The mount id of an open descriptor (`/proc/self/fdinfo/<n>`, `mnt_id`), or undefined (tests replace it). */
  readonly mountId?: (fd: number) => Promise<string | undefined>;
}

/** A file as intake read it: the bytes are what the backup keeps; `digest` is the replace's compare-and-swap base. */
export interface IntakeFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly digest: string;
  /** `dev:ino` at intake, required again right before the rename. */
  readonly id: string;
}

/**
 * What a replace did. `not_placed`: refused before the rename, the file unchanged (it stays `replacing` until settled);
 * `tempLeft` when the temporary file could not be removed (the sweep removes it once the operation is settled).
 */
export type ReplaceOutcome =
  | { readonly kind: "written"; readonly lostChange: boolean }
  | { readonly kind: "possibly_written"; readonly lostChange: boolean }
  | { readonly kind: "not_placed"; readonly tempLeft: boolean };

/** What the discard handler gets inside one admitted workspace: nothing else. */
export interface DiscardWorkspace {
  /**
   * Reads the files. `reserve`, when given, is called with the sum of their sizes after one lookup each and BEFORE any
   * byte is read; it may throw (the operation's byte bound, the daemon-wide admission), and then nothing is read. A file
   * whose size changed between that lookup and its read is `changed`.
   */
  intake(paths: readonly string[], reserve?: (totalBytes: number) => void): Promise<IntakeFile[]>;
  replace(file: IntakeFile, data: Uint8Array): Promise<ReplaceOutcome>;
}

/** One admitted workspace for the length of a call (module-internal). */
export interface DiscardCall {
  readonly deps: ContainDeps;
  readonly signal: AbortSignal;
  /** DC-1a's identity recheck: the same root, worktree and repository, through the same descriptors. */
  recheck(): Promise<void>;
}


const DEFAULT_IDS = (): { uid: number; gid: number } => ({ uid: process.geteuid?.() ?? -1, gid: process.getgid?.() ?? -1 });
const DEFAULT_WRITABLE = (p: string): Promise<boolean> => access(p, constants.W_OK | constants.X_OK).then(() => true, () => false);
/** The `mnt_id` line of a `/proc/self/fdinfo/<n>` text, or undefined for anything else (fail closed). */
export function parseMountId(text: string): string | undefined {
  return /^mnt_id:\s*(\d+)$/m.exec(text)?.[1];
}
/** The mount id of an open descriptor, read from the kernel; undefined when it cannot be read. */
export const readMountId = (fd: number): Promise<string | undefined> => readFile(`/proc/self/fdinfo/${fd}`, "utf8").then(parseMountId, () => undefined);

/**
 * The owner rule (section 2 of the note): a file is replaced only when the rename keeps its owner and group. The temporary
 * file is created by the daemon, so it gets the daemon's uid, and the gid a new file in that directory gets: the
 * directory's gid when the directory is setgid, else the daemon's gid. A file owned by another user (root's included), or
 * whose group differs from that gid, is refused, never chowned.
 */
export function ownedAsNew(file: FileStat, parent: FileStat, ids: { readonly uid: number; readonly gid: number }): boolean {
  if (file.uid === undefined || file.gid === undefined || parent.gid === undefined || parent.mode === undefined) return false;
  const newGid = (parent.mode & 0o2000) !== 0 ? parent.gid : ids.gid;
  return file.uid === ids.uid && file.gid === newGid;
}

/** The lexical and protected-path refusals of the broker, by the discard's closed reasons. */
const UNSAFE = new Set(["invalid-path", "dotdot", "backslash", "drive-prefix", "unc-or-device", "win-name", "outside-root", "protected-path"]);
const reasonOf = (e: unknown): DiscardFsReason => {
  if (e instanceof DiscardFsRefusal) return e.reason;
  if (!(e instanceof BrokerError)) return "unavailable";
  if (UNSAFE.has(e.reason)) return "unsafe_path";
  switch (e.reason) {
    case "symlink-escape":
    case "symlink-dangling":
      return "symlink";
    case "hardlink":
      return "hard_link";
    case "not-found":
      return "not_found";
    case "too-large":
      return "too_large";
    case "swapped":
    case "stale":
    case "not-regular":
      return "changed";
    default:
      return "unavailable";
  }
};

/** A sweep's options: its grace (0 to 60 s), and who is told the count of leftovers it found but could not remove. */
export interface SweepOptions {
  readonly graceMs?: number;
  readonly report?: (left: number) => void;
}

export function createDiscardFs(deps: DiscardFsDeps) {
  const inner = deps.fs ?? nodeBrokerFs;
  const ids = deps.ids ?? DEFAULT_IDS;
  const writable = deps.writable ?? DEFAULT_WRITABLE;
  const max = deps.maxFileBytes;
  if (!Number.isSafeInteger(max) || max < 1) throw new TypeError("maxFileBytes must be a positive integer");
  const serves = (): boolean => deps.platform === "linux" && process.platform === "linux";

  /** One call end to end: the slot, admission, the work, and settlement on every exit. */
  async function withCall<T>(workspaceId: string, signal: AbortSignal, work: (call: DiscardCall) => Promise<T>): Promise<T> {
    if (!serves()) return refuse("unsupported");
    if (signal.aborted) return refuse("unavailable");
    const projectId = deps.journal.getWorkspace(workspaceId)?.projectId;
    if (projectId === undefined) return refuse("not_found");
    let adm: Admission;
    try {
      adm = new Admission(deps.limit, projectId);
    } catch (e) {
      // The shared files call limit is full (all calls, or this project's): `busy`, before anything is read or written.
      return refuse(e instanceof AdmissionRefusal && e.reason === "budget" ? "busy" : "unavailable");
    }
    try {
      const got = await admitWorkspace({ journal: deps.journal, platform: deps.platform, uid: process.getuid?.(), signal }, workspaceId, adm).catch((e: unknown) =>
        refuse(e instanceof AdmissionRefusal && e.code === "E_UNAVAILABLE" ? "unavailable" : "not_found"),
      );
      const registry = { get: (id: string) => (id === ROOT_ID ? { id: ROOT_ID, root: got.root, gitDir: "" } : undefined), repositoryRoots: () => [] };
      return await work({
        deps: { registry, fs: admittedWritableFs(adm, inner), platform: "linux", anchor: got.anchor },
        signal,
        recheck: () => got.recheck().catch(() => refuse("unavailable")),
      });
    } finally {
      const settled = adm.settle();
      if (adm.pending === 0) await settled;
    }
  }

  /** The directory a path is in, opened through the anchor; never through a link. */
  async function parentOf(call: DiscardCall, path: string): Promise<{ readonly stat: FileStat; readonly fdPath: string; close(): Promise<void> }> {
    const t = await resolveTarget(call.deps, ROOT_ID, parentDir(path), "dir");
    if (t.realSegments.join("/") !== t.segments.join("/")) return refuse("symlink");
    const open = await openContainedDir(call.deps, t);
    const fdPath = open.dir.childBase();
    if (fdPath === undefined) {
      await open.dir.close();
      return refuse("unsupported");
    }
    return { stat: open.stat, fdPath, close: () => open.dir.close() };
  }

  /** Reads one selected file under every intake rule; never more than its own size plus one byte is read or kept. */
  /** One lookup through the anchor, no link followed: the size the file has now (bounded by the per-file limit). */
  async function sizeOf(call: DiscardCall, path: string): Promise<number> {
    const t = await resolveTarget(call.deps, ROOT_ID, path, "read");
    if (t.protected?.gitDir === true) return refuse("unsafe_path");
    if (t.realSegments.join("/") !== t.segments.join("/")) return refuse("symlink");
    const size = t.before?.size;
    if (t.before?.kind !== "file" || size === undefined) return refuse("changed");
    if (size > max) return refuse("too_large");
    return size;
  }

  async function readOne(call: DiscardCall, path: string, planned: number): Promise<IntakeFile> {
    const t = await resolveTarget(call.deps, ROOT_ID, path, "read");
    if (t.protected?.gitDir === true) return refuse("unsafe_path");
    // A link anywhere in the path: the real segments differ from the requested ones.
    if (t.realSegments.join("/") !== t.segments.join("/")) return refuse("symlink");
    const o = await openContained(call.deps, t, "read");
    try {
      if (o.stat.kind !== "file") return refuse("changed");
      if (o.stat.nlink !== 1) return refuse("hard_link");
      // Not the size the reservation was made for: the file changed since its lookup (grown past the bound included).
      if (o.stat.size !== planned) return refuse("changed");
      if (o.stat.size > max) return refuse("too_large"); // unreachable while the lookup's own bound holds
      const parent = await parentOf(call, path);
      try {
        if (!(await writable(parent.fdPath))) return refuse("not_writable");
        if (!ownedAsNew(o.stat, parent.stat, ids())) return refuse("not_owned");
      } finally {
        await parent.close();
      }
      // One byte past the size it had: a file that grew while it was read is seen, and nothing larger is allocated.
      const read = await o.file.read(o.stat.size + 1);
      const last = await o.file.stat();
      if (last.id !== o.stat.id || last.size !== o.stat.size || last.mtime !== o.stat.mtime || read.length !== last.size || last.nlink !== 1) return refuse("changed");
      // A copy of its own length (never a view of a larger buffer), private to this object: `bytes` hands out a copy, so the
      // backup, the digest and the compare-and-swap base cannot be changed through the object intake returned.
      const own = new Uint8Array(read);
      const digest = contentDigest(own);
      return Object.freeze({ path, digest, id: last.id, get bytes(): Uint8Array {
        return own.slice();
      } });
    } finally {
      await o.file.close().catch(() => undefined);
    }
  }

  async function intake(call: DiscardCall, paths: readonly string[], reserve?: (totalBytes: number) => void): Promise<IntakeFile[]> {
    // The sizes first, one lookup each, and the caller's reservation of their sum before any byte is read.
    const sizes: number[] = [];
    for (const path of paths) {
      if (call.signal.aborted) return refuse("unavailable");
      sizes.push(await sizeOf(call, path).catch((e: unknown) => refuse(reasonOf(e))));
    }
    reserve?.(sizes.reduce((n, s) => n + s, 0));
    const out: IntakeFile[] = [];
    const seen = new Set<string>();
    for (const [i, path] of paths.entries()) {
      if (call.signal.aborted) return refuse("unavailable");
      const f = await readOne(call, path, sizes[i] as number).catch((e: unknown) => refuse(reasonOf(e)));
      if (seen.has(f.id)) return refuse("alias"); // two selections on one dev:ino
      seen.add(f.id);
      out.push(f);
    }
    await call.recheck();
    return out;
  }

  /**
   * DC-4a's anchored replace of one file: the base is the digest intake read, and right before the rename the same file
   * (`dev:ino`), one link, and the temporary file's actual owner and group equal to the replaced file's are checked again
   * through the handles. Then the result is read back. No signal: once a file is marked `replacing` its write completes or
   * is settled.
   */
  async function replace(call: DiscardCall, file: IntakeFile, data: Uint8Array): Promise<ReplaceOutcome> {
    try {
      await call.recheck();
      const r = await replaceAnchored(call.deps, ROOT_ID, file.path, data, {
        base: file.digest,
        maxBytes: max,
        beforeRename: (replaced, parent, temp) => {
          const sameOwner = temp.uid !== undefined && temp.gid !== undefined && temp.uid === replaced.uid && temp.gid === replaced.gid;
          if (replaced.id !== file.id || replaced.nlink !== 1 || !sameOwner || !ownedAsNew(replaced, parent, ids())) throw new BrokerError("E_CONFLICT", "stale", "the file is not the one read");
        },
      });
      const back = await readBack(call, file.path);
      return back === contentDigest(data) ? { kind: "written", lostChange: r.lostChange } : { kind: "possibly_written", lostChange: r.lostChange };
    } catch (e) {
      if (e instanceof BrokerError && e.reason === "possibly-written") return { kind: "possibly_written", lostChange: e.details["lostChange"] === true };
      return { kind: "not_placed", tempLeft: e instanceof BrokerError && e.reason === "temp-left" };
    }
  }

  /** The digest of what the name holds now, through the anchor with no link followed; undefined otherwise. */
  async function readBack(call: DiscardCall, path: string): Promise<string | undefined> {
    try {
      const t = await resolveTarget(call.deps, ROOT_ID, path, "read");
      if (t.realSegments.join("/") !== t.segments.join("/")) return undefined;
      const o = await openContained(call.deps, t, "read");
      try {
        if (o.stat.kind !== "file" || o.stat.size > max) return undefined;
        const bytes = await o.file.read(o.stat.size + 1);
        return bytes.length !== o.stat.size ? undefined : contentDigest(bytes);
      } finally {
        await o.file.close().catch(() => undefined);
      }
    } catch {
      return undefined;
    }
  }

  const innerApi: DiscardInner = { withCall, max, ids, now: deps.now ?? Date.now, mountId: deps.mountId ?? readMountId };
  return {
    /**
     * One admitted workspace: the callback gets `intake` and `replace`, nothing else. `replace` takes only a file object
     * this call's `intake` returned (frozen); anything else is refused. Every `intake` and `replace` the callback starts is
     * tracked: once the callback returns, new calls are refused, and the call waits for the ones still running before
     * the workspace's handles are settled, so no write can land after `withWorkspace` resolved (outside the caller's mutex).
     */
    withWorkspace<T>(workspaceId: string, signal: AbortSignal, work: (w: DiscardWorkspace) => Promise<T>): Promise<T> {
      return withCall(workspaceId, signal, async (call) => {
        const produced = new WeakSet<IntakeFile>();
        const running = new Set<Promise<unknown>>();
        let open = true;
        const ended = (): Promise<never> => Promise.reject(new DiscardFsRefusal("unavailable"));
        const track = <R>(p: Promise<R>): Promise<R> => {
          running.add(p);
          void p.then(() => running.delete(p), () => running.delete(p));
          return p;
        };
        const w: DiscardWorkspace = Object.freeze({
          intake: (paths: readonly string[], reserve?: (totalBytes: number) => void) =>
            open
              ? track(intake(call, paths, reserve).then((files) => {
                  for (const f of files) produced.add(f); // each already frozen, its bytes handed out as copies
                  return files;
                }))
              : ended(),
          replace: (file: IntakeFile, data: Uint8Array) => (open && produced.has(file) ? track(replace(call, file, data)) : ended()),
        });
        try {
          return await work(w);
        } finally {
          open = false;
          while (running.size > 0) await Promise.allSettled([...running]);
        }
      });
    },
    observe: createObserveIn(innerApi),
    /**
     * The sweep of one ended operation's directories. `graceMs` (default 60 s) is lowered only under the project mutex
     * (the handler that just ended the operation, or live settlement's retry), where no write that makes such a file can
     * run (docs/design/discard-file-system.md section 5). `report` is told how many matching leftovers it could not remove.
     */
    sweepTemps: (workspaceId: string, paths: readonly string[], signal: AbortSignal, o: SweepOptions = {}): Promise<number> => sweepIn(innerApi, workspaceId, paths, signal, o.graceMs, o.report),
  };
}

export type DiscardFs = ReturnType<typeof createDiscardFs>;
