// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md sections 3.2 and 3.3): open the directory a listing enumerates, and prove which one it is.
import { posix, win32 } from "node:path";
import { anchoredPath, throughAnchor, viaAnchor } from "./anchor.js";
import { BrokerError, denied, toBrokerError } from "./errors.js";
import type { BrokerDir, FileStat } from "./fs.js";
import { isUnder, type ContainDeps, type ResolvedTarget } from "./contain.js";

const platformOf = (d: ContainDeps): NodeJS.Platform => d.platform ?? process.platform;
const libOf = (p: NodeJS.Platform): typeof posix => (p === "win32" ? (win32 as unknown as typeof posix) : posix);
const same = (a: string, b: string, p: NodeJS.Platform): boolean => isUnder(a, b, p) && isUnder(b, a, p);

export interface OpenDir {
  readonly dir: BrokerDir;
  readonly stat: FileStat;
  readonly target: ResolvedTarget;
}

/**
 * Opens a directory target from `resolveTarget(..., "dir")` (the root included) and verifies, before any name is read, that
 * the handle IS the directory that was checked: a directory, with the identity seen at check time; its parent still at the
 * same real place; and on Linux its descriptor path equal to the authorised real path (refused when Linux cannot report it,
 * so there is no path-only fallback there). The listing then enumerates through the handle. On any mismatch the handle is
 * closed and the call refused (`swapped`). Elsewhere (macOS, Windows) the identity and parent checks are the whole proof.
 */
export async function openContainedDir(deps: ContainDeps, target: ResolvedTarget): Promise<OpenDir> {
  const platform = platformOf(deps);
  const lib = libOf(platform);
  const fs = deps.fs;
  if (fs.openDir === undefined) throw denied("fs-error", "this file system cannot list a directory");
  const isRoot = target.name === "";
  const full = isRoot ? target.root : lib.join(target.parent, target.name);
  const a = deps.anchor;
  const at = (abs: string): string => (a === undefined ? abs : viaAnchor(a, target.root, abs));
  const run = <T>(fn: () => Promise<T>): Promise<T> => (a === undefined ? fn() : throughAnchor(a, fn));
  // The identity the handle must have: the checked directory's, or for the root the anchor's (or the root's own lstat).
  const expected = isRoot ? (a?.id ?? (await run(() => fs.lstat(full))).id) : target.before?.id;
  if (expected === undefined || (!isRoot && target.before?.kind !== "dir")) throw denied("not-found", "the directory does not exist");
  let dir: BrokerDir;
  try {
    // The anchored root itself is `/proc/self/fd/<fd>/.`: the magic link alone would be refused by O_NOFOLLOW.
    const path = isRoot && a !== undefined ? `${anchoredPath(a, [])}/.` : at(full);
    dir = await run(() => (fs.openDir as NonNullable<typeof fs.openDir>)(path));
  } catch (e) {
    if (e instanceof BrokerError) throw e;
    const code = (e as { code?: unknown } | null)?.code;
    if (code === "ELOOP" || code === "ENOTDIR") throw denied("swapped", "the directory changed while it was being opened");
    if (code === "ENOENT") throw denied("not-found", "the directory does not exist");
    throw denied("fs-error", "the directory could not be opened");
  }
  try {
    const st = await dir.stat();
    if (st.kind !== "dir" || st.id !== expected) throw denied("swapped", "the directory changed while it was being opened");
    if (!isRoot) {
      const parentNow = await run(() => fs.realpath(at(target.parent))).catch(() => {
        throw denied("swapped", "the parent changed while the directory was being opened");
      });
      if (!same(parentNow, target.parent, platform) || !isUnder(parentNow, target.root, platform)) throw denied("swapped", "the parent changed while the directory was being opened");
    }
    if (platform === "linux") {
      const viaFd = await dir.fdPath();
      const want = lib.join(target.root, ...target.realSegments);
      if (viaFd === undefined || !same(viaFd, want, platform)) throw denied("swapped", "the open directory is not the authorised path");
    }
    return { dir, stat: st, target };
  } catch (e) {
    await dir.close().catch(() => undefined);
    throw toBrokerError(e);
  }
}
