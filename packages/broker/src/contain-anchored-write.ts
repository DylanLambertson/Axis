// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4a (docs/design/discard-hunks.md section 0; files-contract.md section 3.2): the anchored, durable replace. Every step
// is a one-name lookup through a handle: the temporary file is created `O_CREAT | O_EXCL | O_NOFOLLOW` through the walk's
// retained parent handle, the base is checked through it, the temporary file is renamed (or, for a create, linked) over the
// name through it, and the parent is synced through it. Nothing here ever forms an absolute path. For DC-4's core only.
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { cancelled, checkLimit, type ContainDeps, type TargetGuard } from "./contain.js";
import { resolveTargetAnchored } from "./contain-anchored.js";
import { possiblyWritten, syncFile, tempLeft } from "./durable.js";
import { BrokerError, denied, invalid, toBrokerError } from "./errors.js";
import type { BrokerDir, BrokerFile, FileStat } from "./fs.js";
import { ABSENT, contentDigest, type SwapResult } from "./swap.js";
import { anchorClosed, checkAnchor, viaAnchor, walkAnchored } from "./walk.js";

/** Attempts at a fresh temporary name before the create refuses (`exists`): 128 random bits each, so a collision is an attack. */
export const TEMP_NAME_TRIES = 4;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const oneName = (n: string): boolean => n !== "" && n !== "." && n !== ".." && !n.includes("/") && !n.includes("\0");
const stale = (): BrokerError => new BrokerError("E_CONFLICT", "stale", "the file changed since it was last read");
const swapped = (): BrokerError => denied("swapped", "the directory changed while the file was being written");
const code = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

export interface AnchoredReplaceOptions {
  /** `absent`, or the `contentDigest` of the content the caller last saw at the name. */
  readonly base: string;
  readonly maxBytes: number;
  /** The caller's own refusal of a target (protected paths beyond `.git`), as the legacy writers take one. */
  readonly guard?: TargetGuard;
  readonly signal?: AbortSignal;
  /**
   * The caller's last check of a replace (not a create), immediately before the rename: the replaced file's `fstat`
   * through the descriptor `checkBase` opened through the parent handle, the parent directory's `fstat` through its
   * handle, and the temporary file's own `fstat` (taken after its mode was set and it was synced: the owner and group the
   * rename will give the name). Never a path lookup. Throwing a `BrokerError` refuses with nothing placed; the temporary
   * file is removed.
   */
  readonly beforeRename?: (replaced: FileStat, parent: FileStat, temp: FileStat) => void;
}

/**
 * Writes `data` at `path` under the anchored root only if the name still holds the content `o.base` names (`absent`:
 * nothing there), durably: the temporary file is written with mode 0600, given the replaced file's mode, synced and closed;
 * then the base is checked through the parent handle; then the rename (a create: a `link`, which never clobbers); then the
 * parent is synced.
 *
 * - A refusal before the rename leaves the name unchanged and removes the temporary file through the handle; if that
 *   removal fails, the call answers `temp-left` instead of hiding it.
 * - Once the rename or the link has been attempted, every failure is `possibly-written` (never written, unchanged or
 *   `temp-left`), whatever the cleanup does: the rename, the link (other than `EEXIST`), a create's removal of its
 *   temporary name (done before the directory sync), and the parent sync.
 * - The single-writer residual, as for the legacy swap (`swap.ts` item 4): a writer outside the caller's lock that acts
 *   between the last check (one `lstat` through the handle) and the rename is not refused. Node has no
 *   `renameat2(RENAME_EXCHANGE)`; no atomic compare-and-rename is claimed. The caller holds the workspace's write lock.
 * - The guarantee is the walk's: capability traversal (files-contract.md section 3.9, RR-115).
 */
export async function replaceAnchored(deps: ContainDeps, worktreeId: string, path: string, data: Uint8Array, o: AnchoredReplaceOptions): Promise<SwapResult> {
  const anchor = deps.anchor;
  if (anchor === undefined) throw invalid("invalid-call", "the anchored replace needs an anchored root");
  if ((deps.platform ?? process.platform) !== "linux" || process.platform !== "linux") throw denied("anchor-unsupported", "an anchored write needs descriptor paths");
  const max = checkLimit(o.maxBytes);
  if (!(data instanceof Uint8Array) || data.length > max) throw denied("too-large", "the content is larger than the limit");
  const base = o.base;
  if (typeof base !== "string" || (base !== ABSENT && !DIGEST.test(base))) throw invalid("invalid-args", "the base of the write is not valid");
  const fs = deps.fs;
  const { rename: renameF, link: linkF, unlink: unlinkF, openDir, readlink } = fs;
  if (renameF === undefined || linkF === undefined || unlinkF === undefined || openDir === undefined || readlink === undefined) throw denied("fs-error", "the file system cannot replace files");
  const rename = renameF.bind(fs);
  const link = linkF.bind(fs);
  const unlink = unlinkF.bind(fs);
  cancelled(o.signal);
  const target = await resolveTargetAnchored(deps, worktreeId, path, "upsert");
  if (target.protected?.gitDir === true) throw denied("protected-path", "the path is inside a Git directory");
  o.guard?.(target);
  // The whole call is ONE pending lookup with the owner: it cannot close the handles under the write, so a cleanup always
  // runs. Each step still asks live() first, so an owner that started closing stops the write before the rename.
  if (!anchor.live()) throw anchorClosed();
  const hold = anchor.enter();
  try {
    // The REQUESTED names, the final one not followed: a link at the name is refused, never written through.
    const w = await walkAnchored(fs, anchor, target.root, target.segments, false);
    let rootDir: BrokerDir | undefined;
    try {
      if (!oneName(w.name)) throw invalid("invalid-path", "the name is not one directory entry");
      if (w.before?.kind === "symlink") throw denied("symlink-escape", "the name is a symlink");
      if (w.before !== undefined && w.before.kind !== "file") throw denied("not-regular", "the name is not a regular file");
      if ((base === ABSENT) !== (w.before === undefined)) throw stale();
      const at = (n: string): string => `${w.parentBase}/${n}`;
      // The directory the rename lands in, synced after it: its handle, or the root opened through the anchor. Whether it
      // CAN be synced is known before anything is created: a file system that cannot refuses with nothing changed.
      // A raw file-system error here could carry a /proc/self/fd path: only a closed broker reason leaves this function.
      const dir = w.parent ?? (rootDir = await viaAnchor(anchor, () => openDir(at("."))).catch((e: unknown) => {
        throw e instanceof BrokerError ? e : denied("fs-error", "the root directory could not be opened to sync");
      }));
      if (dir.sync === undefined) throw denied("fs-error", "the file system cannot sync a directory");
      const parentPath = posix.join(target.root, ...target.segments.slice(0, -1));
      return await place(deps, { at, base: w.parentBase, name: w.name, before: w.before, dir, parentPath, root: target.root }, { rename, link, unlink, readlink }, data, base, max, o, target.rel);
    } finally {
      await rootDir?.close().catch(() => undefined);
      await w.parent?.close().catch(() => undefined);
    }
  } finally {
    hold();
  }
}

interface Spot {
  readonly at: (n: string) => string;
  /** `/proc/self/fd/<parent>`: the handle whose own path must still be `parentPath`. */
  readonly base: string;
  readonly name: string;
  readonly before: FileStat | undefined;
  readonly dir: BrokerDir;
  /** Where the parent must still be, under the registered root, right before the rename. */
  readonly parentPath: string;
  readonly root: string;
}
interface Ops {
  rename(a: string, b: string): Promise<void>;
  link(a: string, b: string): Promise<void>;
  unlink(p: string): Promise<void>;
  readlink(p: string): Promise<string>;
}

async function place(deps: ContainDeps, s: Spot, ops: Ops, data: Uint8Array, base: string, max: number, o: AnchoredReplaceOptions, rel: string): Promise<SwapResult> {
  const anchor = deps.anchor as NonNullable<ContainDeps["anchor"]>;
  const { at } = s;
  const tmp = await createTemp(deps, at);
  let open = true;
  // The replaced file, kept open until after the rename: a change made to it in the residual window is seen (lostChange).
  let cur: { readonly file: BrokerFile; readonly stat: FileStat } | undefined;
  // "before": nothing placed, the temporary file must go (a failed removal is temp-left). "placing": the rename or link
  // was attempted, so the name's content is unknown whatever the cleanup does: possibly-written, never temp-left.
  let phase: "before" | "placing" | "placed" = "before";
  const notClosing = (): void => {
    if (!anchor.live()) throw anchorClosed(); // the owner started closing: the rename never starts
  };
  try {
    await tmp.file.write(data);
    if (s.before?.mode !== undefined) {
      if (tmp.file.chmod === undefined) throw denied("fs-error", "the file system cannot set a mode");
      await tmp.file.chmod(s.before.mode & 0o777); // created 0600; the permission bits of the replaced file, never setuid/setgid
    }
    await syncFile(tmp.file);
    const tempStat = await tmp.file.stat();
    open = false;
    await tmp.file.close();
    cancelled(o.signal);
    // After the temporary file is durable and before the rename: the root at its registered path and the base, through
    // the handles; then, last of all, the parent still at its place under the root (`parentStill`).
    if ((await checkAnchor(deps.fs, anchor)) !== s.root) throw swapped();
    /**
     * The parent's own descriptor path is the registered root plus its segments, checked immediately before the rename or
     * link: a parent moved out of the root before this refuses. One moved in the instant after it is not (RR-115).
     */
    const parentStill = async (): Promise<void> => {
      if ((await ops.readlink(s.base).catch(() => "")) !== s.parentPath) throw swapped();
    };
    if (base === ABSENT) {
      if ((await viaAnchor(anchor, () => deps.fs.lstat(at(s.name))).catch((e: unknown) => (code(e) === "ENOENT" ? undefined : mapSwap(e)))) !== undefined) throw stale();
      await parentStill();
      notClosing();
      phase = "placing";
      await ops.link(at(tmp.name), at(s.name)).catch((e: unknown) => {
        if (code(e) !== "EEXIST") throw possiblyWritten();
        phase = "before"; // the link was refused: nothing was placed
        throw stale();
      });
      // The temporary name goes BEFORE the directory sync, so a crash cannot bring back a second link to the new file.
      await ops.unlink(at(tmp.name)).catch(() => {
        throw possiblyWritten();
      });
    } else {
      cur = await checkBase(deps, at(s.name), s.before as FileStat, base, max);
      if (cur.stat.mode !== s.before?.mode) throw stale(); // the mode given to the temporary file is still the file's
      if (o.beforeRename !== undefined) o.beforeRename(cur.stat, await s.dir.stat(), tempStat);
      await parentStill();
      notClosing();
      phase = "placing";
      await ops.rename(at(tmp.name), at(s.name)).catch(() => {
        throw possiblyWritten();
      });
    }
    phase = "placed";
    // The residual window: the old file is still open, so a change made to it IN PLACE since the last check is seen. It is
    // measured before the directory sync, so a sync failure (possibly-written) still says whether another change was lost.
    let lostChange = false;
    if (cur !== undefined) {
      const was = cur.stat;
      const last = await cur.file.stat().catch(() => undefined);
      const bytes = await cur.file.read(max + 1).catch(() => undefined);
      lostChange = last === undefined || last.size !== was.size || last.mtime !== was.mtime || bytes === undefined || bytes.length > max || contentDigest(bytes) !== base;
    }
    await (s.dir.sync as () => Promise<void>)().catch(() => {
      throw possiblyWritten(lostChange);
    });
    return { bytes: data.length, rel, digest: contentDigest(data), lostChange };
  } catch (e) {
    if (open) await tmp.file.close().catch(() => undefined);
    if (phase === "before") {
      // Before the rename the temporary file is never left behind; a failed removal is said, not swallowed. The call holds
      // its pending lookup, so this runs even when the owner started closing.
      const refused = toBrokerError(e);
      await ops.unlink(at(tmp.name)).catch((u: unknown) => {
        if (code(u) !== "ENOENT") throw tempLeft(refused.reason);
      });
      throw refused;
    }
    if (phase === "placing") {
      await ops.unlink(at(tmp.name)).catch(() => undefined); // best effort; the answer stays possibly-written
      throw possiblyWritten();
    }
    throw toBrokerError(e);
  } finally {
    await cur?.file.close().catch(() => undefined);
  }
}

function mapSwap(e: unknown): never {
  if (e instanceof BrokerError) throw e;
  throw swapped();
}

/** A fresh temporary name through the parent handle: CSPRNG names, `O_EXCL`, a bounded number of collisions. */
async function createTemp(deps: ContainDeps, at: (n: string) => string): Promise<{ readonly name: string; readonly file: BrokerFile }> {
  const anchor = deps.anchor as NonNullable<ContainDeps["anchor"]>;
  for (let i = 0; i < TEMP_NAME_TRIES; i++) {
    const name = `.axis-swap-${randomBytes(16).toString("hex")}.tmp`;
    try {
      return { name, file: await viaAnchor(anchor, () => deps.fs.open(at(name), "create")) };
    } catch (e) {
      if (code(e) !== "EEXIST") throw toBrokerError(e);
    }
  }
  throw denied("exists", "no fresh temporary name");
}

/** The replaced file, through the parent handle: the same file as at the walk, one link, the base's content, unchanged twice. */
async function checkBase(deps: ContainDeps, name: string, before: FileStat, base: string, max: number): Promise<{ readonly file: BrokerFile; readonly stat: FileStat }> {
  const anchor = deps.anchor as NonNullable<ContainDeps["anchor"]>;
  // An owner that started closing is anchor-closed, never stale: only the file itself decides staleness.
  const keepAnchor = (e: unknown): void => {
    if (e instanceof BrokerError && e.reason.startsWith("anchor-")) throw e;
  };
  const cur = await viaAnchor(anchor, () => deps.fs.open(name, "read")).catch((e: unknown) => {
    keepAnchor(e);
    throw stale();
  });
  let kept = false;
  try {
    const st = await cur.stat();
    if (st.id !== before.id || st.kind !== "file") throw stale();
    if (st.nlink > 1) throw denied("hardlink", "the file has more than one link");
    const digest = async (): Promise<string | undefined> => {
      const bytes = await cur.read(max + 1);
      return bytes.length > max ? undefined : contentDigest(bytes);
    };
    if ((await digest()) !== base) throw stale();
    const again = await cur.stat();
    if (again.id !== st.id || again.size !== st.size || again.mtime !== st.mtime || again.ctime !== st.ctime || again.nlink > 1) throw stale();
    if ((await digest()) !== base) throw stale();
    const named = await viaAnchor(anchor, () => deps.fs.lstat(name)).catch((e: unknown) => (keepAnchor(e), undefined));
    if (named === undefined || named.kind !== "file" || named.id !== before.id) throw stale();
    kept = true;
    return { file: cur, stat: { ...again, ...(named.mode === undefined ? {} : { mode: named.mode }) } };
  } finally {
    if (!kept) await cur.close().catch(() => undefined);
  }
}
