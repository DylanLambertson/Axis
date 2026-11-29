// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md sections 2, 3.2 and 3.9): resolveRoot, resolveTarget, openContained and
// openContainedDir for an ANCHORED root. Every lookup under the root is a step of the anchored walk (`walk.ts`); the only
// lookups by name are of the registered root path itself, to prove it still names the anchored directory.
import { posix } from "node:path";
import type { RootAnchor } from "./anchor.js";
import type { ContainDeps, OpenFile, ResolvedRoot, ResolvedTarget, ResolveMode } from "./contain.js";
import { checkMode } from "./contain.js";
import { BrokerError, denied, invalid, toBrokerError } from "./errors.js";
import type { BrokerDir, BrokerFile, OpenMode } from "./fs.js";
import { lexicalSegments, relText } from "./lexical.js";
import { matchProtected } from "./protectedPaths.js";
import { anchorUnavailable, checkAnchor, viaAnchor, walkAnchored } from "./walk.js";

const anchorOf = (deps: ContainDeps): RootAnchor => {
  const a = deps.anchor;
  if (a === undefined) throw denied("anchor-unsupported", "no anchor");
  return a;
};
const swapped = (what: string): BrokerError => denied("swapped", `the ${what} changed while it was being opened`);

/** The anchored root: Linux only, the registered path still the anchored directory, outside every registered repository. */
export async function resolveRootAnchored(deps: ContainDeps, worktreeId: unknown): Promise<ResolvedRoot> {
  const anchor = anchorOf(deps);
  if ((deps.platform ?? process.platform) !== "linux" || process.platform !== "linux") {
    throw denied("anchor-unsupported", "an anchored root needs descriptor paths, which this platform lacks");
  }
  if (typeof worktreeId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(worktreeId)) throw invalid("invalid-call", "the worktree id is not valid");
  const wt = deps.registry.get(worktreeId);
  if (wt === undefined) throw denied("unregistered", "the worktree is not registered");
  if (typeof wt.root !== "string" || !posix.isAbsolute(wt.root) || wt.root.includes("\0")) throw denied("root-moved", "the worktree root is not valid");
  const moved = (): BrokerError => denied("root-moved", "the worktree root no longer resolves to its registered path");
  const actual = await deps.fs.realpath(wt.root).catch(() => {
    throw moved();
  });
  const atPath = await deps.fs.lstat(wt.root).catch(() => {
    throw moved();
  });
  const viaFd = await checkAnchor(deps.fs, anchor);
  if (actual !== wt.root || atPath.id !== anchor.id || viaFd !== wt.root) throw moved();
  for (const repo of deps.registry.repositoryRoots()) {
    const repoReal = await deps.fs.realpath(repo).catch(() => repo);
    const under = (d: string): boolean => wt.root === d || wt.root.startsWith(`${d}/`);
    if (under(repo) || under(repoReal)) throw denied("root-in-repository", "the worktree root is inside a registered repository");
  }
  return { worktree: wt, root: wt.root };
}

export async function resolveTargetAnchored(deps: ContainDeps, worktreeId: unknown, input: unknown, mode: ResolveMode): Promise<ResolvedTarget> {
  const anchor = anchorOf(deps);
  const { worktree, root } = await resolveRootAnchored(deps, worktreeId);
  const segments = lexicalSegments(input, root, "linux");
  const finish = (realSegs: readonly string[], before: ResolvedTarget["before"]): ResolvedTarget => {
    const a = matchProtected(segments, deps.extraProtected, "linux");
    const b = matchProtected(realSegs, deps.extraProtected, "linux");
    const hit = a?.gitDir === true ? a : b?.gitDir === true ? b : (a ?? b);
    const name = realSegs.length === 0 ? "" : (realSegs[realSegs.length - 1] as string);
    return {
      worktreeId: worktree.id, root, segments, realSegments: realSegs, rel: relText(realSegs),
      parent: posix.join(root, ...realSegs.slice(0, -1)), name, before, protected: hit,
    };
  };
  if (segments.length === 0) {
    if (mode !== "dir") throw denied("not-regular", "the path is the worktree root");
    return finish([], undefined);
  }
  const w = await walkAnchored(deps.fs, anchor, root, segments, true);
  await w.parent?.close().catch(() => undefined);
  if (w.segments.length === 0) throw denied("not-regular", "the path is the worktree root");
  checkMode(mode, w.before);
  return finish(w.segments, w.before);
}

function mapOpen(e: unknown): never {
  if (e instanceof BrokerError) throw e;
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "ELOOP") throw denied("symlink-escape", "the path is a symlink");
  if (code === "EEXIST") throw denied("exists", "the file already exists");
  if (code === "ENOENT") throw denied("not-found", "the file does not exist");
  if (code === "ENOTDIR") throw swapped("path");
  throw anchorUnavailable();
}

/** Opens an anchored target: the walk again (no link may appear now), the leaf through its parent's handle, then the checks. */
export async function openAnchored(deps: ContainDeps, target: ResolvedTarget, mode: OpenMode): Promise<OpenFile> {
  const anchor = anchorOf(deps);
  if ((await checkAnchor(deps.fs, anchor)) !== target.root) throw swapped("root");
  if (target.name === "") throw denied("not-regular", "the path is the worktree root");
  const w = await walkAnchored(deps.fs, anchor, target.root, target.realSegments, false);
  try {
    if (w.before?.kind === "symlink") throw swapped("file");
    if (target.before !== undefined && w.before?.id !== target.before.id) throw swapped("file");
    let file: BrokerFile;
    try {
      file = await viaAnchor(anchor, () => deps.fs.open(`${w.parentBase}/${w.name}`, mode));
    } catch (e) {
      return mapOpen(e);
    }
    try {
      const st = await file.stat();
      if (st.kind !== "file") throw denied("not-regular", "the path is not a regular file");
      if (target.before !== undefined && target.before.id !== st.id) throw swapped("file");
      const after = await viaAnchor(anchor, () => deps.fs.lstat(`${w.parentBase}/${w.name}`)).catch((e: unknown) => {
        // An owner that closed right after the open reaches here as anchor-closed (E_UNAVAILABLE), not as a swap.
        if (e instanceof BrokerError) throw e;
        throw swapped("file");
      });
      if (after.kind !== "file" || after.id !== st.id) throw swapped("file");
      const viaFd = await file.fdPath();
      const rootNow = await checkAnchor(deps.fs, anchor);
      if (viaFd === undefined || viaFd !== posix.join(rootNow, ...target.realSegments)) throw denied("swapped", "the open file is not the authorised path");
      const last = await file.stat();
      if (last.id !== st.id || last.kind !== "file") throw swapped("file");
      if (mode !== "read" && (st.nlink > 1 || last.nlink > 1)) throw denied("hardlink", "the file has more than one link");
      return { file, stat: last, target };
    } catch (e) {
      await file.close().catch(() => undefined);
      throw toBrokerError(e);
    }
  } finally {
    await w.parent?.close().catch(() => undefined);
  }
}

/** Opens an anchored directory target (the root included) and proves the handle is that directory. */
export async function openDirAnchored(deps: ContainDeps, target: ResolvedTarget): Promise<{ readonly dir: BrokerDir; readonly id: string }> {
  const anchor = anchorOf(deps);
  const openDir = deps.fs.openDir;
  if (openDir === undefined) throw denied("fs-error", "this file system cannot list a directory");
  if ((await checkAnchor(deps.fs, anchor)) !== target.root) throw swapped("root");
  let dir: BrokerDir;
  let expected: string;
  if (target.name === "") {
    expected = anchor.id;
    dir = await viaAnchor(anchor, () => openDir(`/proc/self/fd/${anchor.fd}/.`)).catch(mapOpen);
  } else {
    const w = await walkAnchored(deps.fs, anchor, target.root, target.realSegments, false);
    try {
      if (w.before?.kind !== "dir" || (target.before !== undefined && w.before.id !== target.before.id)) throw swapped("directory");
      expected = w.before.id;
      dir = await viaAnchor(anchor, () => openDir(`${w.parentBase}/${w.name}`)).catch(mapOpen);
    } finally {
      await w.parent?.close().catch(() => undefined);
    }
  }
  try {
    const st = await dir.stat();
    if (st.kind !== "dir" || st.id !== expected) throw swapped("directory");
    const viaFd = await dir.fdPath();
    const rootNow = await checkAnchor(deps.fs, anchor);
    if (viaFd === undefined || viaFd !== posix.join(rootNow, ...target.realSegments)) throw denied("swapped", "the open directory is not the authorised path");
    return { dir, id: st.id };
  } catch (e) {
    await dir.close().catch(() => undefined);
    throw toBrokerError(e);
  }
}
