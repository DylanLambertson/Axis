// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The native terminal backend's loader (OS-3p P4, docs/design/own-shell-terminal-backend.md §6), used ONLY by the pty entry and
// only when the build enables the native terminal (P6). At the FIRST terminal spawn, never at the process's start, it verifies the
// staged private copy of node-pty against the list bundled at build time, and only then loads that copy by its absolute path:
// - the platform must be in the fixed table (linux-x64 in v1; darwin waits for OS-21, Windows is refused, §8), and the list must
//   name exactly that one native path, with 64-hex hashes, and the runtime files;
// - the root is an absolute path that is its own realpath, and EVERY entry of the tree is walked with lstat: no link, no entry
//   that is not a listed file or one of their directories (so any extra candidate, `.node` or `.NODE` or anything else, refuses),
//   every directory and file owned by this uid or root and not writable by group or other, every file with exactly one link;
// - every directory above the root, up to "/", is owned by this uid or root and not writable by group or other unless sticky;
// - each listed file is opened with O_NOFOLLOW, the OPENED descriptor is fstat'ed (the same inode lstat saw, a regular file of
//   bounded size, one link) and hashed from that descriptor, against the list;
// - then `createRequire(<root>/package.json)("./lib/index.js")`, never a bare `node-pty`, NODE_PATH or an ancestor node_modules;
//   its lib/utils.js (ours, hashed above) loads exactly the one approved native path.
// Any refusal or throw (EACCES included) is CACHED: every later spawn throws the same closed message at once, whatever the cause
// (no oracle between causes), and one closed line goes to stderr, once. There is no retry in v1: the next pty process (an app
// restart, or "Restart terminals") evaluates again. Stated limits (§6): a replaced entry and list, an approved malicious binary,
// and a same-user swap between the hash and the load are not defended against. Nothing here reads the attestations.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import type { NodePtySpawn } from "@axis/pty-process";

export interface ListedFile {
  readonly path: string;
  readonly sha256: string;
}
export interface NativeList {
  readonly native: readonly ListedFile[];
  readonly runtime: readonly ListedFile[];
}
export interface NativeLoaderDeps {
  readonly list: NativeList;
  /** The staged copy's absolute root (the pty entry's own directory + native/node-pty). */
  readonly root: string;
  readonly platform: string;
  readonly arch: string;
  readonly uid: number;
  /** `createRequire` (the entry passes node:module's). */
  readonly requireFrom: (packageJson: string) => (id: string) => unknown;
  readonly stderr: (line: string) => void;
  /** lstat (tests inject an owner here; default node:fs's). */
  readonly lstat?: (path: string) => Stats;
}

/** The one native path a platform may load (the same table as the staged lib/utils.js and the build's list). */
// A plain literal (no call at the top level), so a build with the native terminal off drops this whole module.
export const LOADABLE: Readonly<Record<string, string>> = { "linux-x64": "build/Release/pty.node" };
/** The one closed message and stderr line, whatever the cause. */
export const UNAVAILABLE = "native terminal backend unavailable";
const MAX_FILE = 67_108_864; // 64 MiB, a literal (no expression at the top level: see LOADABLE)
const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_REL = /^[A-Za-z0-9_]+(?:[./-][A-Za-z0-9_]+)*$/;

class Refused extends Error {}
const refuse = (): never => {
  throw new Refused(UNAVAILABLE);
};

/** Owned by this uid (or root, for an installed tree) and not writable by group or other. */
function privateEntry(st: Stats, uid: number): void {
  if ((st.uid !== uid && st.uid !== 0) || (st.mode & 0o022) !== 0) refuse();
}

/** A listed file's bytes, hashed from the opened descriptor of the inode lstat saw. */
function hashListed(path: string, uid: number, lstat: (path: string) => Stats): string {
  const seen = lstat(path);
  if (!seen.isFile()) refuse();
  privateEntry(seen, uid);
  // O_NONBLOCK: a same-user swap to a FIFO between the check and the open cannot hang the pty process (fstat then refuses it).
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.ino !== seen.ino || st.dev !== seen.dev || st.nlink !== 1 || st.size === 0 || st.size > MAX_FILE) refuse();
    const bytes = Buffer.alloc(st.size);
    if (readSync(fd, bytes, 0, st.size, 0) !== st.size) refuse();
    return createHash("sha256").update(bytes).digest("hex");
  } finally {
    closeSync(fd);
  }
}

function verifyAndLoad(d: NativeLoaderDeps): NodePtySpawn {
  const lstat = d.lstat ?? lstatSync;
  const key = `${d.platform}-${d.arch}`;
  const want = Object.hasOwn(LOADABLE, key) ? LOADABLE[key] : undefined;
  if (want === undefined || d.list.native.length !== 1 || d.list.native[0]?.path !== want || d.list.runtime.length === 0) refuse();
  const listed = [...d.list.runtime, ...d.list.native];
  if (!listed.every((f) => SAFE_REL.test(f.path) && HEX64.test(f.sha256))) refuse();
  const expected = new Map(listed.map((f) => [f.path, f.sha256]));
  if (expected.size !== listed.length) refuse();
  if (!isAbsolute(d.root) || realpathSync(d.root) !== d.root) refuse();
  // Never inside an asar archive: Electron's fs answers made-up stats there and redirects the native load to app.asar.unpacked,
  // so what is checked and what is loaded would differ. A packaged build passes the unpacked path (OS-21).
  if (d.root.split("/").some((part) => part.endsWith(".asar"))) refuse();
  // Every directory above the root, up to "/": owned by this uid or root, and not writable by group or other unless it is
  // sticky (like /tmp: nobody but an entry's owner can rename or remove it), so no other user can swap the tree's path.
  for (let dir = dirname(d.root); ; dir = dirname(dir)) {
    const st = lstat(dir);
    if (!st.isDirectory() || (st.uid !== d.uid && st.uid !== 0) || ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0)) refuse();
    if (dir === dirname(dir)) break;
  }
  // The directories the listed files need, and nothing else.
  const dirs = new Set([""]);
  for (const p of expected.keys()) {
    const parts = p.split("/");
    for (let k = 1; k < parts.length; k++) dirs.add(parts.slice(0, k).join("/"));
  }
  const found = new Set<string>();
  const walk = (rel: string): void => {
    const st = lstat(rel === "" ? d.root : join(d.root, rel));
    if (st.isDirectory()) {
      if (!dirs.has(rel)) refuse();
      privateEntry(st, d.uid);
      for (const name of readdirSync(join(d.root, rel))) walk(rel === "" ? name : `${rel}/${name}`);
      return;
    }
    // A link, a device, or a file that is not listed (an extra candidate under any name or case) refuses.
    if (!st.isFile() || !expected.has(rel)) refuse();
    found.add(rel);
  };
  walk("");
  for (const p of expected.keys()) if (!found.has(p)) refuse();
  for (const [rel, sha] of expected) if (hashListed(join(d.root, rel), d.uid, lstat) !== sha) refuse();
  const mod = d.requireFrom(join(d.root, "package.json"))("./lib/index.js") as { spawn?: unknown } | undefined;
  if (typeof mod?.spawn !== "function") refuse();
  return mod!.spawn as NodePtySpawn;
}

/** The loader: `load()` verifies and loads once, and caches the outcome, a failure included. */
export function createNativeLoader(deps: NativeLoaderDeps): { load(): NodePtySpawn } {
  let state: { readonly spawn: NodePtySpawn } | "failed" | undefined;
  return {
    load() {
      if (state === "failed") throw new Error(UNAVAILABLE);
      if (state !== undefined) return state.spawn;
      try {
        state = { spawn: verifyAndLoad(deps) };
        return state.spawn;
      } catch {
        state = "failed";
        deps.stderr(UNAVAILABLE);
        throw new Error(UNAVAILABLE);
      }
    },
  };
}

/** The pty entry's loader: the staged copy beside the entry's own file (`dir`), required through node:module's createRequire. */
export function entryLoader(list: NativeList, dir: string, stderr: (line: string) => void): { load(): NodePtySpawn } {
  return createNativeLoader({ list, root: join(dir, "native", "node-pty"), platform: process.platform, arch: process.arch, uid: process.getuid?.() ?? -1, requireFrom: createRequire, stderr });
}
