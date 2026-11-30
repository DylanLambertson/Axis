// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4e (docs/design/discard-hunks.md sections 4, 5 and 9): the discard's own file system, the only DC-4 code that reaches
// the broker. One call per workspace, as axis.files does: a slot of the per-project limit, DC-1a's admission of the
// workspace (its root as a descriptor), every lookup one name through a handle, the identity rechecked before each write,
// and settlement on every exit. Linux only (the anchored root needs descriptor paths); elsewhere every call refuses.
//
// - `intake`: each selected file read through the anchored walk, with no link in any component (`symlink`), one link
//   (`hard_link`), two selections never one file (`alias`), at most the per-file bound (`too_large`), owned as a new file
//   in its directory would be (`not_owned`), and its directory writable (`not_writable`), before anything is backed up.
// - `replace`: DC-4a's anchored durable replace, its compare-and-swap on the digest of the bytes intake read, and the last
//   check through the handles right before the rename (the same file, one link, still owned); then a read-back.
import { access, constants } from "node:fs/promises";
import { posix } from "node:path";
import { BrokerError, contentDigest, nodeBrokerFs, openContained, openContainedDir, replaceAnchored, resolveTarget, type BrokerFs, type ContainDeps, type FileStat } from "@axis/broker";
import { Admission, AdmissionRefusal, admitWorkspace, type AdmissionJournal, type FilesCallLimit } from "./files-admission.js";
import { admittedWritableFs } from "./files-fs.js";

export type DiscardFsReason = "symlink" | "alias" | "hard_link" | "not_owned" | "not_writable" | "too_large" | "changed" | "not_found" | "unavailable" | "unsupported";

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
  /** The daemon's effective user and group (`geteuid`, `getegid`). */
  readonly ids?: () => { readonly uid: number; readonly gid: number };
  /** `access(path, W_OK | X_OK)` of a directory's descriptor path (tests replace it). */
  readonly writable?: (fdPath: string) => Promise<boolean>;
  /** Milliseconds since the epoch, for the sweep's grace (tests replace it). */
  readonly now?: () => number;
}

/** A file as intake read it: the bytes are what the backup keeps; `digest` is the replace's compare-and-swap base. */
export interface IntakeFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly digest: string;
  /** `dev:ino` at intake, required again right before the rename. */
  readonly id: string;
}

/** What a replace did. `not_placed`: refused before the rename, the file unchanged (it stays `replacing` until settled). */
export type ReplaceOutcome =
  | { readonly kind: "written"; readonly lostChange: boolean }
  | { readonly kind: "possibly_written"; readonly lostChange: boolean }
  | { readonly kind: "not_placed" };

/** One admitted workspace for the length of a call. */
export interface DiscardCall {
  readonly deps: ContainDeps;
  readonly signal: AbortSignal;
  /** DC-1a's identity recheck: the same root, worktree and repository, through the same descriptors. */
  recheck(): Promise<void>;
}

export const ROOT_ID = "discard-root";
// The daemon is never a setgid program, so its real gid is the effective one a new file gets.
const DEFAULT_IDS = (): { uid: number; gid: number } => ({ uid: process.geteuid?.() ?? -1, gid: process.getgid?.() ?? -1 });
const DEFAULT_WRITABLE = (p: string): Promise<boolean> => access(p, constants.W_OK | constants.X_OK).then(() => true, () => false);

/**
 * The owner rule (section 4): a file is replaced only when the rename keeps its owner and group. The temporary file is
 * created by the daemon, so it gets the daemon's uid, and the gid a new file in that directory gets: the directory's gid
 * when the directory is setgid, else the daemon's effective gid. A file owned by another user (root included), or whose
 * group differs from that gid (a supplementary group in a directory that is not setgid), is refused, never chowned.
 */
export function ownedAsNew(file: FileStat, parent: FileStat, ids: { readonly uid: number; readonly gid: number }): boolean {
  if (file.uid === undefined || file.gid === undefined || parent.gid === undefined || parent.mode === undefined) return false;
  const newGid = (parent.mode & 0o2000) !== 0 ? parent.gid : ids.gid;
  return file.uid === ids.uid && file.gid === newGid;
}

export function createDiscardFs(deps: DiscardFsDeps) {
  const inner = deps.fs ?? nodeBrokerFs;
  const ids = deps.ids ?? DEFAULT_IDS;
  const writable = deps.writable ?? DEFAULT_WRITABLE;
  const max = deps.maxFileBytes;
  if (!Number.isSafeInteger(max) || max < 1) throw new TypeError("maxFileBytes must be a positive integer");
  const serves = (): boolean => deps.platform === "linux" && process.platform === "linux";

  /** One call end to end: the slot, admission, the work, and settlement on every exit. */
  async function withWorkspace<T>(workspaceId: string, signal: AbortSignal, work: (call: DiscardCall) => Promise<T>): Promise<T> {
    if (!serves()) return refuse("unsupported");
    if (signal.aborted) return refuse("unavailable");
    const projectId = deps.journal.getWorkspace(workspaceId)?.projectId;
    if (projectId === undefined) return refuse("not_found");
    let adm: Admission;
    try {
      adm = new Admission(deps.limit, projectId);
    } catch {
      return refuse("unavailable");
    }
    try {
      const got = await admitWorkspace({ journal: deps.journal, platform: deps.platform, uid: process.getuid?.(), signal }, workspaceId, adm).catch((e: unknown) =>
        refuse(e instanceof AdmissionRefusal && e.code === "E_UNAVAILABLE" ? "unavailable" : "not_found"),
      );
      const registry = { get: (id: string) => (id === ROOT_ID ? { id: ROOT_ID, root: got.root, gitDir: "" } : undefined), repositoryRoots: () => [] };
      const call: DiscardCall = {
        deps: { registry, fs: admittedWritableFs(adm, inner), platform: "linux", anchor: got.anchor },
        signal,
        recheck: () => got.recheck().catch(() => refuse("unavailable")),
      };
      return await work(call);
    } finally {
      const settled = adm.settle();
      if (adm.pending === 0) await settled;
    }
  }

  /** The broker's refusal as a closed reason (no text, path or digest leaves). */
  const reasonOf = (e: unknown): DiscardFsReason => {
    if (e instanceof DiscardFsRefusal) return e.reason;
    if (!(e instanceof BrokerError)) return "unavailable";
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

  /** The directory a path is in, opened through the anchor; never through a link. */
  async function parentOf(call: DiscardCall, path: string): Promise<{ readonly stat: FileStat; readonly fdPath: string; close(): Promise<void> }> {
    const dir = posix.dirname(path);
    const t = await resolveTarget(call.deps, ROOT_ID, dir === "." ? "." : dir, "dir");
    if (t.realSegments.join("/") !== t.segments.join("/")) return refuse("symlink");
    const open = await openContainedDir(call.deps, t);
    const fdPath = open.dir.childBase();
    if (fdPath === undefined) {
      await open.dir.close();
      return refuse("unsupported");
    }
    return { stat: open.stat, fdPath, close: () => open.dir.close() };
  }

  /** Reads one selected file under every intake rule; the bytes are bounded by the per-file limit before any read. */
  async function readOne(call: DiscardCall, path: string): Promise<IntakeFile> {
    const t = await resolveTarget(call.deps, ROOT_ID, path, "read");
    // A link anywhere in the path: the real segments differ from the requested ones.
    if (t.realSegments.join("/") !== t.segments.join("/") || t.protected?.gitDir === true) return refuse("symlink");
    const o = await openContained(call.deps, t, "read");
    try {
      if (o.stat.kind !== "file") return refuse("changed");
      if (o.stat.nlink !== 1) return refuse("hard_link");
      if (o.stat.size > max) return refuse("too_large");
      const parent = await parentOf(call, path);
      try {
        if (!(await writable(parent.fdPath))) return refuse("not_writable");
        if (!ownedAsNew(o.stat, parent.stat, ids())) return refuse("not_owned");
      } finally {
        await parent.close();
      }
      const bytes = await o.file.read(max + 1);
      if (bytes.length > max) return refuse("too_large");
      const last = await o.file.stat();
      if (last.id !== o.stat.id || last.size !== o.stat.size || last.mtime !== o.stat.mtime || bytes.length !== last.size || last.nlink !== 1) return refuse("changed");
      return { path, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length), digest: contentDigest(bytes), id: last.id };
    } finally {
      await o.file.close().catch(() => undefined);
    }
  }

  async function intake(call: DiscardCall, paths: readonly string[]): Promise<IntakeFile[]> {
    const out: IntakeFile[] = [];
    const seen = new Set<string>();
    for (const path of paths) {
      if (call.signal.aborted) return refuse("unavailable");
      const f = await readOne(call, path).catch((e: unknown) => refuse(reasonOf(e)));
      if (seen.has(f.id)) return refuse("alias"); // two selections on one dev:ino
      seen.add(f.id);
      out.push(f);
    }
    await call.recheck();
    return out;
  }

  /**
   * DC-4a's anchored replace of one file: the base is the digest intake read, and right before the rename the same file
   * (`dev:ino`), one link and the owner rule are checked again through the handles. Then the result is read back. No
   * signal: once a file is marked `replacing` its write completes or is settled.
   */
  async function replace(call: DiscardCall, file: IntakeFile, data: Uint8Array): Promise<ReplaceOutcome> {
    try {
      await call.recheck();
      const r = await replaceAnchored(call.deps, ROOT_ID, file.path, data, {
        base: file.digest,
        maxBytes: max,
        beforeRename: (replaced, parent) => {
          if (replaced.id !== file.id || replaced.nlink !== 1 || !ownedAsNew(replaced, parent, ids())) throw new BrokerError("E_CONFLICT", "stale", "the file is not the one read");
        },
      });
      const back = await readBack(call, file.path);
      return back === contentDigest(data) ? { kind: "written", lostChange: r.lostChange } : { kind: "possibly_written", lostChange: r.lostChange };
    } catch (e) {
      if (e instanceof BrokerError && e.reason === "possibly-written") return { kind: "possibly_written", lostChange: e.details["lostChange"] === true };
      return { kind: "not_placed" };
    }
  }

  async function readBack(call: DiscardCall, path: string): Promise<string | undefined> {
    try {
      const t = await resolveTarget(call.deps, ROOT_ID, path, "read");
      const o = await openContained(call.deps, t, "read");
      try {
        const bytes = await o.file.read(max + 1);
        return bytes.length > max ? undefined : contentDigest(bytes);
      } finally {
        await o.file.close().catch(() => undefined);
      }
    } catch {
      return undefined;
    }
  }

  return { withWorkspace, intake, replace, readBack, reasonOf, parentOf, serves, max, ids, now: deps.now ?? Date.now };
}

export type DiscardFs = ReturnType<typeof createDiscardFs>;
