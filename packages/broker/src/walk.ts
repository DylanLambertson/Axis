// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md section 3.9): the anchored walk. Every lookup is ONE name relative to an open handle,
// resolved by the kernel (`/proc/self/fd/<fd>/<name>`); nothing is resolved by name through a descriptor path (glibc's
// realpath reads the magic link as a string, so it would follow a rename). Links are read as text and walked again.
import { posix } from "node:path";
import type { RootAnchor } from "./anchor.js";
import { BrokerError, denied, invalid } from "./errors.js";
import type { BrokerDir, BrokerFs, FileStat } from "./fs.js";

/** Most links one walk follows. */
export const MAX_LINK_HOPS = 40;

const base = (fd: number): string => `/proc/self/fd/${fd}`;
const codeOf = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

export const anchorUnavailable = (): BrokerError => new BrokerError("E_UNAVAILABLE", "anchor-unavailable", "the root's descriptor cannot be used");
export const anchorClosed = (): BrokerError => new BrokerError("E_UNAVAILABLE", "anchor-closed", "the root is no longer available for this call");

/** One file system call through the anchor: refused when the owner is closing; registered as pending; released in finally. */
export async function viaAnchor<T>(anchor: RootAnchor, fn: () => Promise<T>): Promise<T> {
  if (!anchor.live()) throw anchorClosed();
  const leave = anchor.enter();
  try {
    return await fn();
  } finally {
    leave();
  }
}

/**
 * The anchor is still the admitted directory (its `dev:ino` through `<fd>/.`, which the kernel resolves to the descriptor),
 * and its current real path (`readlink` of the handle itself). A reused or replaced descriptor number refuses.
 */
export async function checkAnchor(fs: BrokerFs, anchor: RootAnchor): Promise<string> {
  if (fs.readlink === undefined) throw anchorUnavailable();
  const readlink = fs.readlink;
  const st = await viaAnchor(anchor, () => fs.lstat(`${base(anchor.fd)}/.`)).catch((e: unknown) => {
    throw e instanceof BrokerError ? e : anchorUnavailable();
  });
  if (st.kind !== "dir" || st.id !== anchor.id) throw denied("root-moved", "the root's descriptor no longer holds the admitted directory");
  return viaAnchor(anchor, () => readlink(base(anchor.fd))).catch((e: unknown) => {
    throw e instanceof BrokerError ? e : anchorUnavailable();
  });
}

export interface Walked {
  /** The directory handle the leaf lies in, or undefined when it is the anchor itself. The caller closes it. */
  readonly parent: BrokerDir | undefined;
  /** `/proc/self/fd/<fd>` of the leaf's directory. */
  readonly parentBase: string;
  /** The leaf's name ("" for the root). */
  readonly name: string;
  /** The real segments below the root, links resolved. */
  readonly segments: readonly string[];
  readonly before: FileStat | undefined;
}

/** A link's text joined to the walked components, `..` resolved against them and never above the root. */
function relink(text: string, walked: readonly string[], rest: readonly string[], registeredRoot: string): string[] {
  if (text.includes("\0")) throw denied("symlink-escape", "the symlink is not valid");
  let start: string[];
  if (posix.isAbsolute(text)) {
    const r = registeredRoot.split("/").filter(Boolean);
    const t = text.split("/").filter(Boolean);
    if (t.length < r.length || r.some((s, i) => s !== t[i])) throw denied("symlink-escape", "the symlink leaves the worktree");
    start = t.slice(r.length);
  } else {
    start = [...walked, ...text.split("/").filter(Boolean)];
  }
  const out: string[] = [];
  for (const s of start) {
    if (s === ".") continue;
    if (s === "..") {
      if (out.length === 0) throw denied("symlink-escape", "the symlink leaves the worktree");
      out.pop();
    } else out.push(s);
  }
  return [...out, ...rest];
}

function mapFs(e: unknown): never {
  if (e instanceof BrokerError) throw e;
  const code = codeOf(e);
  if (code === "ENOENT") throw denied("not-found", "the path does not exist");
  if (code === "ENOTDIR" || code === "ELOOP") throw denied("swapped", "the path changed while it was walked");
  throw anchorUnavailable();
}

/**
 * Walks `segments` from the anchor, one kernel-resolved name per step: each directory component is `lstat`ed and opened
 * `O_DIRECTORY | O_NOFOLLOW` through the previous handle, with the opened identity checked. A link at an intermediate
 * component is refused. A link at the leaf, when `followFinal`, is read as text and the walk restarts from the anchor with
 * the joined path (whose components must then be link-free too), at most `MAX_LINK_HOPS` times.
 */
export async function walkAnchored(fs: BrokerFs, anchor: RootAnchor, registeredRoot: string, segments: readonly string[], followFinal: boolean): Promise<Walked> {
  const { openDir, readlink } = fs;
  if (openDir === undefined || readlink === undefined) throw anchorUnavailable();
  // A name of the walk is one directory entry: never empty, ".", "..", or with a slash or NUL (later callers too).
  if (segments.some((n) => n === "" || n === "." || n === ".." || n.includes("/") || n.includes("\0"))) {
    throw invalid("invalid-path", "a path segment is not a name");
  }
  let segs = [...segments];
  for (let hops = 0; ; hops++) {
    if (hops > MAX_LINK_HOPS) throw denied("symlink-escape", "too many symlinks");
    let parent: BrokerDir | undefined;
    let cur = base(anchor.fd);
    const done: string[] = [];
    let restart: string[] | undefined;
    try {
      for (let i = 0; i < segs.length - 1 && restart === undefined; i++) {
        const name = segs[i] as string;
        const here = cur;
        const st = await viaAnchor(anchor, () => fs.lstat(`${here}/${name}`)).catch(mapFs);
        // A link at an intermediate component is refused, never followed: only the final name may be a link.
        if (st.kind === "symlink") throw denied("symlink-escape", "a component of the path is a symlink");
        if (st.kind !== "dir") throw denied("not-found", "a component of the path is not a directory");
        const h = await viaAnchor(anchor, () => openDir(`${here}/${name}`)).catch(mapFs);
        const hs = await h.stat().catch(async (e: unknown) => {
          await h.close().catch(() => undefined);
          return mapFs(e);
        });
        if (hs.id !== st.id || hs.kind !== "dir") {
          await h.close().catch(() => undefined);
          throw denied("swapped", "the path changed while it was walked");
        }
        const next = h.childBase();
        if (next === undefined) {
          await h.close().catch(() => undefined);
          throw anchorUnavailable();
        }
        await parent?.close().catch(() => undefined);
        parent = h;
        cur = next;
        done.push(name);
      }
      if (restart === undefined) {
        const name = segs.length === 0 ? "" : (segs[segs.length - 1] as string);
        if (name === "") return { parent, parentBase: cur, name, segments: [], before: undefined };
        const here = cur;
        const before = await viaAnchor(anchor, () => fs.lstat(`${here}/${name}`)).catch((e: unknown) => {
          if (codeOf(e) === "ENOENT") return undefined;
          return mapFs(e);
        });
        if (before?.kind === "symlink" && followFinal) {
          const text = await viaAnchor(anchor, () => readlink(`${here}/${name}`)).catch(mapFs);
          restart = relink(text, done, [], registeredRoot);
        } else {
          return { parent, parentBase: cur, name, segments: [...done, name], before };
        }
      }
    } catch (e) {
      await parent?.close().catch(() => undefined);
      throw e;
    }
    await parent?.close().catch(() => undefined);
    segs = restart;
  }
}
