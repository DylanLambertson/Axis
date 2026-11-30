// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md section 3.8): the broker's file system for one files call. Every file, directory and
// enumeration handle the broker opens is owned by the call's `Admission`, so it counts against the 8-descriptor budget, is
// closed exactly once, and an open that completes after settlement began is closed on arrival. Read-only: any other open
// mode, and every mutating call, refuses.
import { nodeBrokerFs, type BrokerDir, type BrokerFile, type BrokerFs, type DirEntryName } from "@axis/broker";
import type { Admission } from "./files-admission.js";

const readOnly = (): never => {
  throw new Error("the files file system is read-only");
};

/** A handle whose own `close` goes through the owner: the broker closing it early returns its budget, once. */
function owned<T extends { close(): Promise<void> }>(adm: Admission, inner: T, make: (close: () => Promise<void>) => T): Promise<T> {
  const raw = { close: () => inner.close() };
  const outer = make(() => adm.settleOne(raw));
  return adm.adopt(raw).then(() => outer);
}

function ownedDir(adm: Admission, dir: BrokerDir): Promise<BrokerDir> {
  // Child lookups through this directory's descriptor in flight: its close waits for them, so no number is reused under one.
  let busy = 0;
  let idle: Array<() => void> = [];
  const drained = async (): Promise<void> => {
    while (busy > 0) await new Promise<void>((r) => idle.push(r));
  };
  return owned(adm, dir, (close) => ({
    stat: () => dir.stat(),
    fdPath: () => dir.fdPath(),
    // A durable rename in this directory needs its sync: passed through, as a lookup registered with the owner.
    ...(dir.sync === undefined
      ? {}
      : {
          sync: async () => {
            const leave = adm.enter();
            try {
              await (dir.sync as () => Promise<void>)();
            } finally {
              leave();
            }
          },
        }),
    childBase: () => dir.childBase(),
    // A child lookup goes through this directory's descriptor: registered as pending so settlement cannot close it under it.
    lstatChild: async (raw: Buffer) => {
      const leave = adm.enter();
      busy++;
      try {
        return await dir.lstatChild(raw);
      } finally {
        busy--;
        if (busy === 0) for (const w of idle.splice(0)) w();
        leave();
      }
    },
    // The enumeration holds a descriptor of its own: one budget token and one pending lookup for as long as it runs.
    async *names(): AsyncIterable<DirEntryName> {
      const leave = adm.enter();
      const token = { close: async () => undefined };
      try {
        await adm.adopt(token);
        yield* dir.names();
      } finally {
        await adm.settleOne(token);
        leave();
      }
    },
    close: async () => {
      await drained();
      await close();
    },
  }));
}

export function admittedFs(adm: Admission, inner: BrokerFs = nodeBrokerFs): BrokerFs {
  const { readlink, openDir } = inner;
  const fs: BrokerFs = {
    realpath: (p) => inner.realpath(p),
    lstat: (p) => inner.lstat(p),
    open: async (p, mode): Promise<BrokerFile> => {
      if (mode !== "read") return readOnly();
      const file = await inner.open(p, mode);
      return owned(adm, file, (close) => ({
        stat: () => file.stat(),
        read: (max: number) => file.read(max),
        ...(file.sync === undefined ? {} : { sync: () => (file.sync as () => Promise<void>)() }),
        write: readOnly,
        truncate: readOnly,
        fdPath: () => file.fdPath(),
        close,
      }));
    },
    rename: readOnly,
    link: readOnly,
    unlink: readOnly,
  };
  return {
    ...fs,
    ...(readlink === undefined ? {} : { readlink: (p: string) => readlink(p) }),
    ...(openDir === undefined ? {} : { openDir: async (p: string) => ownedDir(adm, await openDir(p)) }),
  };
}

/**
 * The discard's file system (DC-4e, docs/design/discard-hunks.md section 4): the same ownership of every handle by the
 * call's `Admission` (the descriptor budget, one close each, settlement), with the writes DC-4a's anchored replace makes.
 * Each mutating call is a lookup registered as pending, so settlement never closes a handle under it. axis.files never
 * gets this one: `admittedFs` above stays read-only.
 */
export function admittedWritableFs(adm: Admission, inner: BrokerFs = nodeBrokerFs): BrokerFs {
  const { readlink, openDir, rename, link, unlink } = inner;
  const registered = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      const leave = adm.enter();
      try {
        return await fn(...a);
      } finally {
        leave();
      }
    };
  return {
    realpath: (p) => inner.realpath(p),
    lstat: (p) => inner.lstat(p),
    open: async (p, mode): Promise<BrokerFile> => {
      const file = await inner.open(p, mode);
      return owned(adm, file, (close) => ({
        stat: () => file.stat(),
        read: (max: number) => file.read(max),
        write: (d: Uint8Array) => file.write(d),
        truncate: (n: number) => file.truncate(n),
        ...(file.chmod === undefined ? {} : { chmod: (m: number) => (file.chmod as (m: number) => Promise<void>)(m) }),
        ...(file.sync === undefined ? {} : { sync: () => (file.sync as () => Promise<void>)() }),
        fdPath: () => file.fdPath(),
        close,
      }));
    },
    ...(rename === undefined ? {} : { rename: registered((a: string, b: string) => rename.call(inner, a, b)) }),
    ...(link === undefined ? {} : { link: registered((a: string, b: string) => link.call(inner, a, b)) }),
    ...(unlink === undefined ? {} : { unlink: registered((p: string) => unlink.call(inner, p)) }),
    ...(readlink === undefined ? {} : { readlink: (p: string) => readlink.call(inner, p) }),
    ...(openDir === undefined ? {} : { openDir: async (p: string) => ownedDir(adm, await openDir.call(inner, p)) }),
  };
}

// The broker's file system names the files tests need: only `src/bindings` may import the broker itself.
export { contentDigest, MAX_LINK_HOPS, nodeBrokerFs, type BrokerDir, type BrokerFile, type BrokerFs, type FileStat } from "@axis/broker";
