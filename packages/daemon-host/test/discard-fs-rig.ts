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
}
const enospc = (): Error => Object.assign(new Error("no space"), { code: "ENOSPC" });
const isTemp = (p: string): boolean => /\.axis-swap-[0-9a-f]{32}\.tmp$/.test(p);

/** nodeBrokerFs with failures and interleavings injected at named points. */
export function hooked(h: Hooks): BrokerFs {
  const base = nodeBrokerFs;
  return {
    ...base,
    async open(p, mode) {
      const f = await base.open(p, mode);
      h.afterOpen?.(p);
      const temp = isTemp(p);
      const wrapped: BrokerFile = {
        ...f,
        stat: () => f.stat(),
        fdPath: () => f.fdPath(),
        close: () => f.close(),
        truncate: (n) => f.truncate(n),
        ...(f.chmod ? { chmod: (m: number) => (f.chmod as (m: number) => Promise<void>)(m) } : {}),
        async read(max) {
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
    async unlink(p) {
      if (isTemp(p) && h.failTempRemoval === true) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return (base.unlink as NonNullable<BrokerFs["unlink"]>)(p);
    },
  };
}
