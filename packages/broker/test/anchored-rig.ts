// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Shared fixtures for the anchored replace: a caller-owned anchor that counts pending lookups, a world, and a file system
// that records every path and can fail, hook or plant one step.
import { after } from "node:test";
import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, openSync, readdirSync, writeFileSync } from "node:fs";
import { BrokerError, contentDigest, nodeBrokerFs, type BrokerDir, type BrokerFile, type BrokerFs, type FileStat, type RootAnchor } from "../src/index.js";
import { makeWorld } from "./helpers.js";
import { cleanupWorlds, worlds } from "./rig.js";

export const skip = process.platform === "linux" ? false : "the anchored replace needs /proc/self/fd (Linux)";
const fds: number[] = [];
after(() => {
  for (const fd of fds) closeSync(fd);
  cleanupWorlds();
});
export type Anchor = RootAnchor & { closed: boolean; pending: number };
export function anchorOf(dir: string): Anchor {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  fds.push(fd);
  const st = fstatSync(fd, { bigint: true });
  const a: Anchor = {
    fd, id: `${st.dev}:${st.ino}`, closed: false, pending: 0, live: () => !a.closed,
    enter: () => {
      a.pending++;
      let done = false;
      return () => void (done || ((done = true), a.pending--));
    },
  };
  return a;
}
export function arena() {
  const w = makeWorld();
  worlds.push(w);
  const anchor = anchorOf(w.wt);
  const deps = (fs: BrokerFs = nodeBrokerFs) => ({ registry: { get: w.registry.get, repositoryRoots: () => [] }, fs, anchor });
  return { ...w, anchor, deps };
}
export const dg = (t: string): string => contentDigest(Buffer.from(t));
export const reason = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    assert.ok(e instanceof BrokerError, String(e));
    return e.reason;
  }
};
export const temps = (dir: string): string[] => readdirSync(dir).filter((n) => n.startsWith(".axis-swap-"));
export const err = (c: string): Error => Object.assign(new Error(c), { code: c });

/** Records every path the writer hands the file system, and can fail or hook one step of the temporary file. */
export interface TraceOptions {
  readonly failTemp?: "write" | "sync";
  readonly noSync?: boolean;
  readonly fail?: "rename" | "link" | "unlink" | "syncDir" | Array<"rename" | "link" | "unlink">;
  /** Fake EEXIST answers at the temporary name's open. */
  readonly collide?: number;
  /** REAL files written at the next temporary names just before their open, so O_EXCL itself refuses them. */
  readonly plant?: number;
  /** Directory handles that offer no sync at all. */
  readonly noDirSync?: boolean;
  readonly onWrite?: () => void;
  readonly onSync?: () => void;
  readonly onRename?: () => void;
  readonly onLink?: () => void;
  /** The replaced file's reads: called after the first, and its stat frozen at the first answer (coarse timestamps). */
  readonly afterFirstRead?: () => void;
  /** Called inside each lstat whose path ends with this name (after the owner's live() check of that lookup). */
  readonly onLstat?: { readonly name: string; readonly run: () => void };
  /** Called inside each readlink (after the owner's live() check of that lookup), with the call's number. */
  readonly onReadlink?: (n: number) => void;
  /** The root directory opened for the sync (`<anchor>/.`) fails with a raw error carrying a descriptor path. */
  readonly failRootOpen?: boolean;
  readonly anchor?: Anchor;
}
export function traced(o: TraceOptions = {}) {
  const paths: string[] = [];
  const unpending: string[] = [];
  let collisions = o.collide ?? 0;
  let plants = o.plant ?? 0;
  let readlinks = 0;
  const fails = (s: string): boolean => (Array.isArray(o.fail) ? (o.fail as string[]).includes(s) : o.fail === s);
  const rec = (p: string): string => {
    paths.push(p);
    // Every lookup through a descriptor is made while it is registered as pending with the owner.
    if (o.anchor !== undefined && p.startsWith("/proc/self/fd/") && o.anchor.pending === 0) unpending.push(p);
    return p;
  };
  const fs: BrokerFs = {
    ...nodeBrokerFs,
    realpath: (p) => nodeBrokerFs.realpath(rec(p)),
    lstat: (p) => (o.onLstat !== undefined && p.endsWith(`/${o.onLstat.name}`) && o.onLstat.run(), nodeBrokerFs.lstat(rec(p))),
    readlink: (p) => (o.onReadlink?.(++readlinks), (nodeBrokerFs.readlink as NonNullable<BrokerFs["readlink"]>)(rec(p))),
    async openDir(p) {
      if (o.failRootOpen === true && p.endsWith("/.")) throw Object.assign(new Error(`EIO: i/o error, open '${p}'`), { code: "EIO" });
      const d = await (nodeBrokerFs.openDir as NonNullable<BrokerFs["openDir"]>)(rec(p));
      const base: BrokerDir = { stat: () => d.stat(), fdPath: () => d.fdPath(), names: () => d.names(), childBase: () => d.childBase(), lstatChild: (r) => d.lstatChild(r), close: () => d.close() };
      if (o.noDirSync === true) return base;
      return o.fail === "syncDir" ? { ...base, sync: () => Promise.reject(err("EIO")) } : d;
    },
    async open(p, mode) {
      rec(p);
      if (mode === "create" && collisions > 0) {
        collisions--;
        throw err("EEXIST");
      }
      if (mode === "create" && plants > 0) {
        plants--;
        writeFileSync(p, "planted");
      }
      const f = await nodeBrokerFs.open(p, mode);
      if (mode === "read" && o.afterFirstRead !== undefined) {
        let first: FileStat | undefined;
        let reads = 0;
        const r: BrokerFile = {
          ...f, fdPath: () => f.fdPath(), close: () => f.close(), truncate: (n) => f.truncate(n), write: (d) => f.write(d),
          stat: async () => (first ??= await f.stat()),
          read: async (n) => {
            const b = await f.read(n);
            if (++reads === 1) (o.afterFirstRead as () => void)();
            return b;
          },
        };
        return r;
      }
      if (mode !== "create") return f;
      const t: BrokerFile = {
        stat: () => f.stat(), read: (n) => f.read(n), truncate: (n) => f.truncate(n), fdPath: () => f.fdPath(), close: () => f.close(),
        chmod: (m) => (f.chmod as NonNullable<BrokerFile["chmod"]>)(m),
        write: async (d) => {
          o.onWrite?.();
          if (o.failTemp === "write") throw err("EIO");
          return f.write(d);
        },
        ...(o.noSync === true ? {} : { sync: () => (o.onSync?.(), o.failTemp === "sync" ? Promise.reject(err("EIO")) : (f.sync as NonNullable<BrokerFile["sync"]>)()) }),
      };
      return t;
    },
    rename: (a, b) => (o.onRename?.(), fails("rename") ? Promise.reject(err("EIO")) : (nodeBrokerFs.rename as NonNullable<BrokerFs["rename"]>)(rec(a), rec(b))),
    link: (a, b) => (o.onLink?.(), fails("link") ? Promise.reject(err("EIO")) : (nodeBrokerFs.link as NonNullable<BrokerFs["link"]>)(rec(a), rec(b))),
    unlink: (p) => (rec(p), fails("unlink") ? Promise.reject(err("EACCES")) : (nodeBrokerFs.unlink as NonNullable<BrokerFs["unlink"]>)(p)),
  };
  return { fs, paths, unpending };
}
