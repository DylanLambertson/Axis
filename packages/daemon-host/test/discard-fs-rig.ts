// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A workspace DC-1a admits (a linked worktree of a bound repository) and the discard's file system over it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { nodeBrokerFs, type BrokerFile, type BrokerFs } from "../src/bindings/files-fs.js";
import { createDiscardFs, type DiscardFsDeps } from "../src/bindings/discard-fs.js";
import { FilesCallLimit } from "../src/bindings/files-admission.js";
import { git, world } from "./files-admission-rig.js";

export { skip } from "./files-admission-rig.js";

export function discardWorld(o: Partial<DiscardFsDeps> = {}): ReturnType<typeof world> & { readonly wt: string; make(over?: Partial<DiscardFsDeps>): ReturnType<typeof createDiscardFs>; index(): string; readonly signal: AbortSignal } {
  const w = world();
  const wt = join(w.root, "ws1");
  git(w.a.path, "worktree", "add", "-q", "-b", "axis/ws1", wt);
  w.workspaces.set("w", { projectId: "p", worktreePath: wt, state: "READY" });
  const make = (over: Partial<DiscardFsDeps> = {}) => createDiscardFs({ journal: w.journal, limit: new FilesCallLimit(), platform: "linux", maxFileBytes: 1 << 20, ...o, ...over });
  const index = (): string => createHash("sha256").update(readFileSync(join(w.a.commonDir, "worktrees", "ws1", "index"))).digest("hex");
  const signal: AbortSignal = new AbortController().signal;
  return { ...w, wt, make, index, signal };
}

export interface Hooks {
  /** A temporary file's write or sync fails (ENOSPC). */
  readonly failTemp?: "write" | "sync";
  /** Removing a temporary file fails. */
  readonly failTempRemoval?: boolean;
  /** Removing a temporary file fails the first time only (the write's own cleanup), then succeeds (a later sweep). */
  readonly failTempRemovalOnce?: boolean;
  /** Runs right before a rename, with the target's descriptor path (a writer acting in the residual window). */
  readonly beforeRename?: (to: string) => void;
  /** The rename itself fails (the broker answers possibly-written). */
  readonly failRename?: boolean;
  /** Runs right after a file is opened. */
  readonly afterOpen?: (path: string) => void;
  /** Runs right after a rename returned (before the directory is synced). */
  readonly afterRename?: (to: string) => void;
  /** Runs as a temporary file is written, before the bytes reach it. */
  readonly onTempWrite?: (data: Uint8Array) => void;
  /** Runs after each read of a file (a file growing while it is read). */
  readonly afterRead?: (path: string) => void;
  /** Runs right before each read of a file, with how many reads of that handle came before (a change before a re-read). */
  readonly beforeRead?: (path: string, before: number) => void;
  /** Runs right before a file is opened (a swap between the lookup and the open). */
  readonly beforeOpen?: (path: string, mode: string) => void;
  /** A directory's sync fails (after a rename: possibly written). */
  readonly failDirSync?: boolean;
  /** The fstat of an opened file whose path matches reports this group offset (a group change no lstat saw). */
  readonly fstatGidOffset?: { readonly match: (path: string) => boolean; readonly offset: number };
  /** Runs after a directory is opened. */
  readonly afterOpenDir?: (path: string) => void;
  /** A directory's fstat reports this `dev:ino` instead (another device, as a btrfs subvolume would). */
  readonly dirId?: (path: string, id: string) => string;
  /** The same for an lstat by path, so a walk sees one consistent identity. */
  readonly lstatId?: (path: string, id: string) => string;
}
const enospc = (): Error => Object.assign(new Error("no space"), { code: "ENOSPC" });
const isTemp = (p: string): boolean => /\.axis-swap-[0-9a-f]{32}\.tmp$/.test(p);

/** nodeBrokerFs with failures and interleavings injected at named points. */
export function hooked(h: Hooks): BrokerFs {
  const base = nodeBrokerFs;
  let removalFailed = false;
  return {
    ...base,
    async open(p, mode) {
      h.beforeOpen?.(p, mode);
      const f = await base.open(p, mode);
      h.afterOpen?.(p);
      const temp = isTemp(p);
      const shift = h.fstatGidOffset !== undefined && h.fstatGidOffset.match(p) ? h.fstatGidOffset.offset : 0;
      let reads = 0;
      const wrapped: BrokerFile = {
        ...f,
        stat: async () => {
          const st = await f.stat();
          return shift === 0 || st.gid === undefined ? st : { ...st, gid: st.gid + shift };
        },
        fdPath: () => f.fdPath(),
        close: () => f.close(),
        truncate: (n) => f.truncate(n),
        ...(f.chmod ? { chmod: (m: number) => (f.chmod as (m: number) => Promise<void>)(m) } : {}),
        async read(max) {
          h.beforeRead?.(p, reads++);
          const b = await f.read(max);
          h.afterRead?.(p);
          return b;
        },
        async write(d) {
          if (temp && h.failTemp === "write") throw enospc();
          if (temp) h.onTempWrite?.(d);
          return f.write(d);
        },
        async sync() {
          if (temp && h.failTemp === "sync") throw enospc();
          return (f.sync as () => Promise<void>)();
        },
      };
      return wrapped;
    },
    async rename(a, b) {
      h.beforeRename?.(b);
      if (h.failRename === true) throw Object.assign(new Error("io"), { code: "EIO" });
      await (base.rename as NonNullable<BrokerFs["rename"]>)(a, b);
      h.afterRename?.(b);
    },
    async lstat(p) {
      const st = await base.lstat(p);
      return h.lstatId === undefined ? st : { ...st, id: h.lstatId(p, st.id) };
    },
    async openDir(p) {
      const raw = await (base.openDir as NonNullable<BrokerFs["openDir"]>)(p);
      h.afterOpenDir?.(p);
      const dir = h.dirId === undefined ? raw : { ...raw, stat: async () => {
        const st = await raw.stat();
        return { ...st, id: (h.dirId as (p: string, id: string) => string)(p, st.id) };
      }, fdPath: () => raw.fdPath(), names: () => raw.names(), childBase: () => raw.childBase(), lstatChild: (b: Buffer) => raw.lstatChild(b), close: () => raw.close(), ...(raw.sync === undefined ? {} : { sync: () => (raw.sync as () => Promise<void>)() }) };
      if (h.failDirSync !== true) return dir;
      return {
        stat: () => dir.stat(), fdPath: () => dir.fdPath(), names: () => dir.names(), childBase: () => dir.childBase(),
        lstatChild: (raw: Buffer) => dir.lstatChild(raw), close: () => dir.close(),
        sync: async () => Promise.reject(Object.assign(new Error("io"), { code: "EIO" })),
      };
    },
    async unlink(p) {
      if (isTemp(p) && h.failTempRemoval === true) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      if (isTemp(p) && h.failTempRemovalOnce === true && !removalFailed) {
        removalFailed = true;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return (base.unlink as NonNullable<BrokerFs["unlink"]>)(p);
    },
  };
}
