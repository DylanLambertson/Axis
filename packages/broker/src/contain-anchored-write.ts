// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4a (docs/design/discard-hunks.md section 0; files-contract.md section 3.2): the anchored, durable replace. Every step
// is a one-name lookup through a handle: the temporary file is created `O_CREAT | O_EXCL | O_NOFOLLOW` through the walk's
// retained parent handle, the base is checked through it, the temporary file is renamed (or, for a create, linked) over the
// name through it, and the parent is synced through it. Nothing here ever forms an absolute path. For DC-4's core only.
import { randomBytes } from "node:crypto";
import { cancelled, checkLimit, type ContainDeps } from "./contain.js";
import { resolveTargetAnchored } from "./contain-anchored.js";
import { possiblyWritten, syncFile, syncHandle, tempLeft } from "./durable.js";
import { BrokerError, denied, invalid, toBrokerError } from "./errors.js";
import type { BrokerFile, FileStat } from "./fs.js";
import { ABSENT, contentDigest, type SwapResult } from "./swap.js";
import { checkAnchor, viaAnchor, walkAnchored } from "./walk.js";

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
  readonly signal?: AbortSignal;
}

/**
 * Writes `data` at `path` under the anchored root only if the name still holds the content `o.base` names (`absent`:
 * nothing there), durably: the temporary file is written with mode 0600, given the replaced file's mode, synced and closed;
 * then the base is checked through the parent handle; then the rename (a create: a `link`, which never clobbers); then the
 * parent is synced.
 *
 * - A refusal before the rename leaves the name unchanged and removes the temporary file through the handle; if that
 *   removal fails, the call answers `temp-left` instead of hiding it.
 * - A failure of the rename, the link (other than `EEXIST`), or the parent sync is `possibly-written`, never written or
 *   unchanged. So is a create whose temporary name cannot be removed after the link (`temp-left`: written, a leftover).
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
  if (fs.rename === undefined || fs.link === undefined || fs.unlink === undefined || fs.openDir === undefined) throw denied("fs-error", "the file system cannot replace files");
  const rename = fs.rename.bind(fs);
  const link = fs.link.bind(fs);
  const unlink = fs.unlink.bind(fs);
  cancelled(o.signal);
  const target = await resolveTargetAnchored(deps, worktreeId, path, "upsert");
  if (target.protected?.gitDir === true) throw denied("protected-path", "the path is inside a Git directory");
  // The REQUESTED names, the final one not followed: a link at the name is refused, never written through.
  const w = await walkAnchored(fs, anchor, target.root, target.segments, false);
  try {
    if (!oneName(w.name)) throw invalid("invalid-path", "the name is not one directory entry");
    if (w.before?.kind === "symlink") throw denied("symlink-escape", "the name is a symlink");
    if (w.before !== undefined && w.before.kind !== "file") throw denied("not-regular", "the name is not a regular file");
    if ((base === ABSENT) !== (w.before === undefined)) throw stale();
    const at = (n: string): string => `${w.parentBase}/${n}`;
    const dirId = (await viaAnchor(anchor, () => fs.lstat(at("."))).catch(map)).id;
    const tmp = await createTemp(deps, at);
    let open = true;
    let placed = false;
    try {
      await tmp.file.write(data);
      if (w.before?.mode !== undefined) {
        if (tmp.file.chmod === undefined) throw denied("fs-error", "the file system cannot set a mode");
        await tmp.file.chmod(w.before.mode); // created 0600; the replacement keeps the replaced file's permissions
      }
      await syncFile(tmp.file);
      open = false;
      await tmp.file.close();
      cancelled(o.signal);
      // The base, through the parent handle, after the temporary file is durable and before the rename.
      await checkAnchor(fs, anchor);
      if ((await viaAnchor(anchor, () => fs.lstat(at("."))).catch(map)).id !== dirId) throw swapped();
      if (base === ABSENT) {
        if ((await viaAnchor(anchor, () => fs.lstat(at(w.name))).catch((e: unknown) => (code(e) === "ENOENT" ? undefined : map(e)))) !== undefined) throw stale();
        await viaAnchor(anchor, () => link(at(tmp.name), at(w.name))).catch((e: unknown) => {
          throw code(e) === "EEXIST" ? stale() : possiblyWritten();
        });
      } else {
        await checkBase(deps, at(w.name), w.before as FileStat, base, max);
        await viaAnchor(anchor, () => rename(at(tmp.name), at(w.name))).catch(() => {
          throw possiblyWritten();
        });
      }
      placed = true;
      await syncParent(deps, w.parent, at);
      if (base === ABSENT) {
        await viaAnchor(anchor, () => unlink(at(tmp.name))).catch(() => {
          throw tempLeft();
        });
      }
      return { bytes: data.length, rel: target.rel, digest: contentDigest(data), lostChange: false };
    } catch (e) {
      if (open) await tmp.file.close().catch(() => undefined);
      if (!placed) {
        // Before the rename the temporary file is never left behind; a failed removal is said, not swallowed.
        await viaAnchor(anchor, () => unlink(at(tmp.name))).catch((u: unknown) => {
          if (code(u) !== "ENOENT") throw tempLeft();
        });
      }
      throw toBrokerError(e);
    }
  } finally {
    await w.parent?.close().catch(() => undefined);
  }

  function map(e: unknown): never {
    if (e instanceof BrokerError) throw e;
    throw swapped();
  }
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
async function checkBase(deps: ContainDeps, name: string, before: FileStat, base: string, max: number): Promise<void> {
  const anchor = deps.anchor as NonNullable<ContainDeps["anchor"]>;
  const cur = await viaAnchor(anchor, () => deps.fs.open(name, "read")).catch(() => {
    throw stale();
  });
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
  } finally {
    await cur.close().catch(() => undefined);
  }
  const named = await viaAnchor(anchor, () => deps.fs.lstat(name)).catch(() => undefined);
  if (named === undefined || named.kind !== "file" || named.id !== before.id) throw stale();
}

/** Step 5 through the parent handle (the root itself, opened through the anchor, when the leaf is at the root). */
async function syncParent(deps: ContainDeps, parent: Awaited<ReturnType<typeof walkAnchored>>["parent"], at: (n: string) => string): Promise<void> {
  const anchor = deps.anchor as NonNullable<ContainDeps["anchor"]>;
  try {
    if (parent !== undefined) {
      await viaAnchor(anchor, () => syncHandle(parent));
      return;
    }
    const root = await viaAnchor(anchor, () => (deps.fs.openDir as NonNullable<typeof deps.fs.openDir>)(at(".")));
    try {
      await viaAnchor(anchor, () => syncHandle(root));
    } finally {
      await root.close().catch(() => undefined);
    }
  } catch {
    throw possiblyWritten();
  }
}
