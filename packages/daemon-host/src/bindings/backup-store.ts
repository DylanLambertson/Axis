// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4b (docs/design/discard-hunks.md section 9): the discard backup store, a directory of blob files. Every call is a
// node:fs/promises call (libuv's thread pool, never the event loop), at most STORE_CONCURRENCY at once. The directory is
// verified at open and then held as an anchor, so every write is DC-4a's anchored durable replace and every lookup is one
// name through that handle: no absolute path into the store is formed after the open. Linux only, like the anchored writer.
// Errors are closed reasons with fixed text: no store path, blob or digest ever leaves this module.
// The quotas of section 9.3 per operation (16 MiB) and per workspace (256 MiB, 1,000 operations) are DC-4c's, on the
// journal side, counted from usage(); this store bounds only one blob (1 MiB) and the bytes in flight (32 MiB).
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { InstanceLock } from "@axis/audit";
import { ABSENT, BrokerError, contentDigest, nodeBrokerFs, openContained, readContained, replaceAnchored, resolveTarget, type BrokerFs, type ContainDeps, type RootAnchor } from "@axis/broker";

/** A journal-minted id (16 random bytes, base64url): checked against this exact pattern before any name is formed. */
export const BACKUP_ID = /^[A-Za-z0-9_-]{22}$/;
export const MAX_BLOB_BYTES = 1024 * 1024;
/** Backup bytes in flight across every workspace (section 9.3). */
export const MAX_IN_FLIGHT_BYTES = 32 * 1024 * 1024;
/** The store's share of libuv's pool (4 threads by default): at most this many of its operations run at once. */
export const STORE_CONCURRENCY = 2;
export const SWEEP_BATCH = 200;
export const STORE_DIR = "discard-backups";
/** The broker's content digest, for the discard core (only src/bindings may import @axis/broker). */
export { contentDigest };
const BLOB_NAME = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})\.blob$/;
/** The anchored writer's temporary names: 32 hex digits since DC-4a, 16 before it (RR-103). */
const TEMP_NAME = /^\.axis-swap-[0-9a-f]{16}(?:[0-9a-f]{16})?\.tmp$/;
const ROOT_ID = "backups";

export type StoreReason = "unavailable" | "too_large" | "busy" | "backup_missing" | "cancelled" | "lock_lost";
export class StoreRefusal extends Error {
  constructor(readonly reason: StoreReason) {
    super("the backup store refused the call");
    this.name = "StoreRefusal";
  }
}
const refuse = (reason: StoreReason): never => {
  throw new StoreRefusal(reason);
};
const code = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

export interface BackupStore {
  /**
   * Writes one blob durably (from a copy of `bytes` taken before admission), reads it back and compares its digest. A
   * refusal before the write leaves nothing; after a failed write or read-back the store removes what it can, and what a
   * possibly-written or temp-left failure leaves (a blob or a temporary file) stays until the next startup sweep.
   */
  put(operationId: string, fileId: string, bytes: Uint8Array, signal?: AbortSignal): Promise<{ readonly digest: string; readonly bytes: number }>;
  /** The blob's bytes, or `backup_missing`. */
  read(operationId: string, fileId: string): Promise<Uint8Array>;
  /** Overwrites the blob once, syncs and unlinks it, then syncs the directory. A blob already gone is a no-op. */
  remove(operationId: string, fileId: string): Promise<void>;
  /**
   * Deletes exact-pattern blobs whose operation is not live, and exact-pattern temporary files, in batches. Cancellable.
   * Startup only: refused `busy` once any other call has been admitted on this store, or once a sweep has completed, and
   * every other call is refused while it runs. So no blob whose put has resolved but whose journal row is not yet committed
   * can be taken for an orphan. A cancelled or failed sweep may run again ONLY until another call is admitted; after that
   * sweep() answers `busy` for good and the state stays `cancelled` or `failed`. DC-4c's startup therefore sweeps FIRST and
   * treats any state but `done` as the store being unavailable.
   */
  sweep(isLive: (operationId: string) => boolean, signal?: AbortSignal): Promise<{ readonly removed: number }>;
  /**
   * A snapshot of the startup sweep's state. DC-4f's serving predicate requires `done`, and that the store is still live
   * (its lock held): a lost lock stops every call, `lock_lost`.
   */
  sweepState(): SweepState;
  /** True while the store is open and its instance lock is held: a snapshot for DC-4f's serving predicate. */
  live(): boolean;
  /** The logical bytes (file sizes) of every blob, by operation (orphans included until they are swept). */
  usage(signal?: AbortSignal): Promise<ReadonlyMap<string, number>>;
  close(): Promise<void>;
}

export type SweepState = "not_run" | "running" | "cancelled" | "failed" | "done";

/** The real store directories open in this process: a second store on one directory is refused until the first closes. */
const openDirs = new Set<string>();

export interface BackupStoreOptions {
  /**
   * The daemon's instance lock (`acquireInstanceLock`), held, on this data directory: one daemon process per data dir.
   * Checked at the open and again at every call, so a released lock stops the store.
   */
  readonly lock: InstanceLock;
  readonly uid: number | undefined;
  readonly platform: NodeJS.Platform;
  /** Tests: an injected file system (counted, failing). Production: the broker's own. */
  readonly fs?: BrokerFs;
}

/** A counting semaphore: at most `n` holders; the rest wait in order, and a release hands its permit straight to the next. */
export function semaphore(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (fn) => {
    if (active >= n) await new Promise<void>((r) => waiting.push(r)); // woken holding the releaser's permit
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next === undefined) active--;
      else next();
    }
  };
}
/** The typed array's own length, read through the intrinsic getter (never an own or overridden property). */
const byteLengthOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype) as object, "byteLength")?.get as (this: unknown) => number;
/** A private copy of exactly the caller's bytes, or undefined if `bytes` is not a real Uint8Array or is over `max`. */
function copyOf(bytes: unknown, max: number): Uint8Array | "too_large" | undefined {
  try {
    if (Object.prototype.toString.call(bytes) !== "[object Uint8Array]") return undefined;
    const n = byteLengthOf.call(bytes);
    if (n > max) return "too_large";
    const data = new Uint8Array(n);
    data.set(bytes as Uint8Array); // reads the internal slots; a source that grew past n throws
    return data;
  } catch {
    return undefined;
  }
}

/**
 * Creates (0700) and verifies the store's directory, then holds it open as the anchor of every later lookup. `dataDir`
 * must be its own real path (no link in any component, no `.` or `..`): the daemon's wiring passes the real path of its
 * data directory, and anything else is refused `unavailable`.
 */
export async function openBackupStore(dataDir: string, o: BackupStoreOptions): Promise<BackupStore> {
  if (o.platform !== "linux" || process.platform !== "linux" || o.uid === undefined) return refuse("unavailable");
  const lock = o.lock;
  if (!InstanceLock.is(lock) || !lock.held) return refuse("unavailable");
  // The data directory must be its own real path: `join` below folds `..` by text, so a `..` after a link would otherwise
  // put the store in another directory than the one the lock and the claim were checked against.
  const real = await realpath(dataDir).catch(() => refuse("unavailable"));
  if (real !== dataDir) return refuse("unavailable");
  if ((await realpath(dirname(lock.path)).catch(() => "")) !== real) return refuse("unavailable");
  if (!lock.held) return refuse("lock_lost"); // released during the awaits above: no claim is taken
  // Claimed synchronously, keyed by the real path (an alias of one directory is that directory), released on a failed open.
  const key = join(real, STORE_DIR);
  if (openDirs.has(key)) return refuse("unavailable");
  openDirs.add(key);
  try {
    return await openVerified(real, o, o.uid, lock, () => openDirs.delete(key));
  } catch (e) {
    openDirs.delete(key);
    throw e;
  }
}

async function openVerified(dataDir: string, o: BackupStoreOptions, uid: number, lock: InstanceLock, unclaim: () => void): Promise<BackupStore> {
  const dir = join(dataDir, STORE_DIR);
  await mkdir(dir, { mode: 0o700 }).catch((e: unknown) => (code(e) === "EEXIST" ? undefined : refuse("unavailable")));
  const st = await lstat(dir, { bigint: true }).catch(() => refuse("unavailable"));
  // A link, another owner, a looser mode, or a directory that is not its own real path refuses the store.
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== BigInt(uid) || (st.mode & 0o777n) !== 0o700n) return refuse("unavailable");
  if ((await realpath(dir).catch(() => "")) !== dir) return refuse("unavailable");
  const handle: FileHandle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => refuse("unavailable"));
  const held = await handle.stat({ bigint: true }).catch(() => undefined);
  if (held === undefined || held.dev !== st.dev || held.ino !== st.ino) {
    await handle.close().catch(() => undefined);
    return refuse("unavailable");
  }
  /** Refuses new calls; pending ones finish with the anchor still live, then the handle closes. */
  let closing: Promise<void> | undefined;
  let closed = false;
  let pending = 0;
  /** The sweep is startup only: before any other call, until one completes, and no other call while it runs. */
  let sweeping = false;
  let started = false;
  let swept = false;
  let sweepState: SweepState = "not_run";
  let idle: Array<() => void> = [];
  const anchor: RootAnchor = {
    fd: handle.fd,
    id: `${st.dev}:${st.ino}`,
    live: () => !closed && lock.held, // the broker re-checks this at every step of a write, a read and an overwrite
    enter: () => {
      pending++;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        pending--;
        if (pending === 0) for (const w of idle.splice(0)) w();
      };
    },
  };
  const fs = o.fs ?? nodeBrokerFs;
  const deps: ContainDeps = {
    registry: { get: (id) => (id === ROOT_ID ? { id: ROOT_ID, root: dir, gitDir: "" } : undefined), repositoryRoots: () => [] },
    fs,
    platform: "linux",
    anchor,
  };
  const base = `/proc/self/fd/${handle.fd}`;
  const gate = semaphore(STORE_CONCURRENCY);
  let inFlight = 0;
  /** Each id is checked as a primitive string and only that primitive is used: an object's toString never runs. */
  const nameOf = (operationId: unknown, fileId: unknown): string => {
    if (typeof operationId !== "string" || typeof fileId !== "string" || !BACKUP_ID.test(operationId) || !BACKUP_ID.test(fileId)) return refuse("unavailable");
    return `${operationId}.${fileId}.blob`;
  };
  /** One store operation: refused once closing, counted as pending, through the semaphore, every error a closed reason. */
  const run = <T>(fn: () => Promise<T>, exclusive = false): Promise<T> => {
    if (closing !== undefined) return Promise.reject(new StoreRefusal("unavailable"));
    if (!lock.held) return Promise.reject(new StoreRefusal("lock_lost"));
    if (sweeping || (exclusive && (started || swept))) return Promise.reject(new StoreRefusal("busy"));
    if (exclusive) sweeping = true;
    else started = true;
    const leave = anchor.enter();
    return gate(fn)
      .catch((e: unknown) => {
        throw closedReason(e);
      })
      .finally(() => {
        if (exclusive) sweeping = false;
        leave();
      });
  };
  /** Every error leaving a call as a closed reason: a lost lock first, whatever step noticed it. */
  const closedReason = (e: unknown): StoreRefusal => {
    if (!lock.held) return new StoreRefusal("lock_lost");
    if (e instanceof StoreRefusal) return e;
    if (e instanceof BrokerError && e.reason === "aborted") return new StoreRefusal("cancelled");
    if (e instanceof BrokerError && e.reason === "too-large") return new StoreRefusal("too_large"); // a blob past the cap
    return new StoreRefusal("unavailable");
  };
  /** Before every destructive step that does not go through the broker (an unlink): the lock still held. */
  const stillHeld = (): void => {
    if (!lock.held) refuse("lock_lost");
  };
  /** A call with a bad argument is a rejected promise, never a synchronous throw. */
  const checked = <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return fn();
    } catch (e) {
      return Promise.reject(e);
    }
  };
  const syncDir = async (): Promise<void> => {
    const d = await (fs.openDir as NonNullable<BrokerFs["openDir"]>)(`${base}/.`);
    try {
      await (d.sync as () => Promise<void>)();
    } finally {
      await d.close().catch(() => undefined);
    }
  };

  const store: BackupStore = {
    put(operationId, fileId, bytes, signal) {
      return checked(() => putBlob(operationId, fileId, bytes, signal));
    },
    read(operationId, fileId) {
      return checked(() => {
        const name = nameOf(operationId, fileId);
        return run(async () => {
          await regularAt(name);
          return readContained(deps, ROOT_ID, name, { maxBytes: MAX_BLOB_BYTES });
        });
      });
    },
    remove(operationId, fileId) {
      return checked(() => {
        const name = nameOf(operationId, fileId);
        return run(() => removeBlob(name));
      });
    },
    sweep(isLive, signal) {
      if (typeof isLive !== "function") return Promise.reject(new StoreRefusal("unavailable"));
      // The state changes only inside the admitted sweep: a sweep refused `busy` leaves it as it was.
      return run(async () => {
        sweepState = "running";
        try {
          const r = await sweepOnce(isLive, signal);
          swept = true;
          sweepState = "done";
          return r;
        } catch (e) {
          sweepState = closedReason(e).reason === "cancelled" ? "cancelled" : "failed"; // a lost lock is failed, never done
          throw e;
        }
      }, true);
    },
    live() {
      return closing === undefined && lock.held;
    },
    sweepState() {
      return sweepState;
    },
    usage(signal) {
      return run(() => usageOnce(signal));
    },
    close() {
      closing ??= (async () => {
        if (pending > 0) await new Promise<void>((r) => idle.push(r));
        closed = true;
        await handle.close().catch(() => undefined);
        unclaim();
      })();
      return closing;
    },
  };

  /** The name holds a regular file (never a link or a directory), or the blob is missing; its lstat. */
  async function regularAt(name: string): Promise<{ readonly id: string; readonly nlink: number; readonly size: number } | undefined> {
    const at = await lstat(`${base}/${name}`, { bigint: true }).catch((e: unknown) => (code(e) === "ENOENT" ? undefined : refuse("unavailable")));
    if (at === undefined) return refuse("backup_missing");
    if (!at.isFile()) return refuse("unavailable");
    return { id: `${at.dev}:${at.ino}`, nlink: Number(at.nlink), size: Number(at.size) };
  }

  function putBlob(operationId: unknown, fileId: unknown, bytes: unknown, signal: AbortSignal | undefined): Promise<{ readonly digest: string; readonly bytes: number }> {
    const name = nameOf(operationId, fileId);
    // One length, one copy, before admission: the caller's buffer may change, grow or shrink after this line.
    const data = copyOf(bytes, MAX_BLOB_BYTES);
    if (data === undefined) return refuse("unavailable");
    if (data === "too_large") return Promise.reject(new StoreRefusal("too_large"));
    const n = data.length;
    if (inFlight + n > MAX_IN_FLIGHT_BYTES) return Promise.reject(new StoreRefusal("busy"));
    inFlight += n;
    return run(async () => {
      if (signal?.aborted === true) return refuse("cancelled");
      const r = await replaceAnchored(deps, ROOT_ID, name, data, { base: ABSENT, maxBytes: MAX_BLOB_BYTES, ...(signal === undefined ? {} : { signal }) });
      // Read back through the anchor and compare, before any journal row may name the blob (section 9.1 step 1). A
      // read-back that fails or differs removes the blob, best effort.
      let back: Uint8Array | undefined;
      try {
        back = await readContained(deps, ROOT_ID, name, { maxBytes: MAX_BLOB_BYTES });
      } catch {
        back = undefined;
      }
      if (back === undefined || contentDigest(back) !== r.digest) {
        await removeBlob(name).catch(() => undefined);
        return refuse("unavailable");
      }
      return { digest: r.digest, bytes: n };
    }).finally(() => {
      inFlight -= n;
    });
  }

  /**
   * Release step 2 for one blob: overwrite once through the anchor, sync, unlink, then sync the directory. A name that is
   * not a regular file is refused (never followed); a hard-linked name is unlinked without the overwrite, which would
   * also erase the other name's bytes; a name already gone is a no-op, so the step repeats safely.
   */
  async function removeBlob(name: string): Promise<void> {
    const at = await regularAt(name).catch((e: unknown) => {
      if (e instanceof StoreRefusal && e.reason === "backup_missing") return undefined;
      throw e;
    });
    if (at === undefined) return;
    if (at.nlink === 1 && at.size <= MAX_BLOB_BYTES) {
      const target = await resolveTarget(deps, ROOT_ID, name, "read");
      const { file, stat } = await openContained(deps, target, "overwrite");
      try {
        if (stat.id !== at.id) return refuse("unavailable"); // the name changed between the lookup and the open
        await file.write(new Uint8Array(stat.size));
        await (file.sync as () => Promise<void>)();
      } finally {
        await file.close().catch(() => undefined);
      }
    }
    stillHeld();
    await (fs.unlink as NonNullable<BrokerFs["unlink"]>)(`${base}/${name}`).catch((e: unknown) => {
      if (code(e) !== "ENOENT") throw e;
    });
    await syncDir();
  }

  /**
   * Deletes exact-pattern orphan blobs and temporary files, one name through the handle, in batches of SWEEP_BATCH. An
   * orphan is unlinked without the overwrite (no journal row names it, so no release promised its erasure), and an unlink
   * that fails is skipped: the name stays for the next startup's sweep.
   */
  async function sweepOnce(isLive: (operationId: string) => boolean, signal: AbortSignal | undefined): Promise<{ readonly removed: number }> {
    let removed = 0;
    const aborted = (): boolean => signal?.aborted === true; // read afresh each time: the signal changes under the loop
    if (aborted()) return refuse("cancelled");
    const dirents = await opendir(base);
    try {
      let batch: string[] = [];
      const flush = async (): Promise<void> => {
        stillHeld(); // per batch, and again before each unlink: a daemon that lost its lock deletes nothing more
        for (const n of batch) {
          stillHeld();
          const at = await lstat(`${base}/${n}`).catch(() => undefined);
          if (at === undefined || !at.isFile()) continue; // never a link or a directory
          await (fs.unlink as NonNullable<BrokerFs["unlink"]>)(`${base}/${n}`).then(() => void removed++, () => undefined);
        }
        if (batch.length > 0) await syncDir();
        batch = [];
      };
      for await (const d of dirents) {
        if (aborted()) {
          await flush();
          return refuse("cancelled");
        }
        const blob = BLOB_NAME.exec(d.name);
        if ((blob !== null && !isLive(blob[1] as string)) || TEMP_NAME.test(d.name)) batch.push(d.name);
        if (batch.length >= SWEEP_BATCH) await flush();
      }
      await flush();
    } finally {
      await dirents.close().catch(() => undefined);
    }
    return { removed };
  }

  /** The logical bytes of every regular-file blob, by operation. */
  async function usageOnce(signal: AbortSignal | undefined): Promise<ReadonlyMap<string, number>> {
    const sizes = new Map<string, number>();
    const dirents = await opendir(base);
    try {
      for await (const d of dirents) {
        if (signal?.aborted === true) return refuse("cancelled");
        const blob = BLOB_NAME.exec(d.name);
        if (blob === null) continue;
        const at = await lstat(`${base}/${d.name}`).catch(() => undefined);
        if (at !== undefined && at.isFile()) sizes.set(blob[1] as string, (sizes.get(blob[1] as string) ?? 0) + at.size);
      }
    } finally {
      await dirents.close().catch(() => undefined);
    }
    return sizes;
  }

  return store;
}
