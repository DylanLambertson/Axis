// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4b (docs/design/discard-hunks.md section 9): the discard backup store, a directory of blob files. Every call is a
// node:fs/promises call (libuv's thread pool, never the event loop), at most STORE_CONCURRENCY at once. The directory is
// verified at open and then held as an anchor, so every write is DC-4a's anchored durable replace and every lookup is one
// name through that handle: no absolute path into the store is formed after the open. Linux only, like the anchored writer.
// Errors are closed reasons with fixed text: no store path, blob or digest ever leaves this module.
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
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
const BLOB_NAME = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})\.blob$/;
/** The anchored writer's temporary names: 32 hex digits since DC-4a, 16 before it (RR-103). */
const TEMP_NAME = /^\.axis-swap-[0-9a-f]{16}(?:[0-9a-f]{16})?\.tmp$/;
const ROOT_ID = "backups";

export type StoreReason = "unavailable" | "too_large" | "busy" | "backup_missing" | "cancelled";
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
  /** Writes one blob durably, reads it back and compares its digest. Refused: nothing at the name, no temporary file. */
  put(operationId: string, fileId: string, bytes: Uint8Array, signal?: AbortSignal): Promise<{ readonly digest: string; readonly bytes: number }>;
  /** The blob's bytes, or `backup_missing`. */
  read(operationId: string, fileId: string): Promise<Uint8Array>;
  /** Overwrites the blob once, syncs and unlinks it, then syncs the directory. A blob already gone is a no-op. */
  remove(operationId: string, fileId: string): Promise<void>;
  /** Deletes exact-pattern blobs whose operation is not live, and exact-pattern temporary files, in batches. Cancellable. */
  sweep(isLive: (operationId: string) => boolean, signal?: AbortSignal): Promise<{ readonly removed: number }>;
  /** The on-disk bytes of every blob, by operation (orphans included until they are swept). */
  usage(signal?: AbortSignal): Promise<ReadonlyMap<string, number>>;
  close(): Promise<void>;
}

export interface BackupStoreOptions {
  readonly uid: number | undefined;
  readonly platform: NodeJS.Platform;
  /** Tests: an injected file system (counted, failing). Production: the broker's own. */
  readonly fs?: BrokerFs;
}

/** A counting semaphore: at most `n` holders; the rest wait in order. */
function semaphore(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (fn) => {
    if (active >= n) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/** Creates (0700) and verifies the store's directory, then holds it open as the anchor of every later lookup. */
export async function openBackupStore(dataDir: string, o: BackupStoreOptions): Promise<BackupStore> {
  if (o.platform !== "linux" || process.platform !== "linux" || o.uid === undefined) return refuse("unavailable");
  const dir = join(dataDir, STORE_DIR);
  await mkdir(dir, { mode: 0o700 }).catch((e: unknown) => (code(e) === "EEXIST" ? undefined : refuse("unavailable")));
  const st = await lstat(dir, { bigint: true }).catch(() => refuse("unavailable"));
  // A link, another owner, a looser mode, or a directory that is not its own real path refuses the store.
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== BigInt(o.uid) || (st.mode & 0o777n) !== 0o700n) return refuse("unavailable");
  if ((await realpath(dir).catch(() => "")) !== dir) return refuse("unavailable");
  const handle: FileHandle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => refuse("unavailable"));
  const held = await handle.stat({ bigint: true });
  if (held.dev !== st.dev || held.ino !== st.ino) {
    await handle.close();
    return refuse("unavailable");
  }
  let closed = false;
  let pending = 0;
  let idle: Array<() => void> = [];
  const anchor: RootAnchor = {
    fd: handle.fd,
    id: `${st.dev}:${st.ino}`,
    live: () => !closed,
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
  const nameOf = (operationId: string, fileId: string): string => {
    if (!BACKUP_ID.test(operationId) || !BACKUP_ID.test(fileId)) return refuse("unavailable");
    return `${operationId}.${fileId}.blob`;
  };
  /** One store operation: refused once closed, counted as pending, through the semaphore, every error a closed reason. */
  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new StoreRefusal("unavailable"));
    const leave = anchor.enter();
    return gate(fn)
      .catch((e: unknown) => {
        if (e instanceof StoreRefusal) throw e;
        if (e instanceof BrokerError && e.reason === "aborted") throw new StoreRefusal("cancelled");
        throw new StoreRefusal("unavailable");
      })
      .finally(leave);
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
      const name = nameOf(operationId, fileId);
      if (!(bytes instanceof Uint8Array)) return refuse("unavailable");
      if (bytes.length > MAX_BLOB_BYTES) return Promise.reject(new StoreRefusal("too_large"));
      if (inFlight + bytes.length > MAX_IN_FLIGHT_BYTES) return Promise.reject(new StoreRefusal("busy"));
      inFlight += bytes.length;
      return run(async () => {
        if (signal?.aborted === true) return refuse("cancelled");
        const r = await replaceAnchored(deps, ROOT_ID, name, bytes, { base: ABSENT, maxBytes: MAX_BLOB_BYTES, ...(signal === undefined ? {} : { signal }) });
        // Read back through the anchor and compare, before any journal row may name the blob (section 9.1 step 1).
        const back = await readContained(deps, ROOT_ID, name, { maxBytes: MAX_BLOB_BYTES });
        if (contentDigest(back) !== r.digest) {
          await removeBlob(name).catch(() => undefined);
          return refuse("unavailable");
        }
        return { digest: r.digest, bytes: bytes.length };
      }).finally(() => {
        inFlight -= bytes.length;
      });
    },
    read(operationId, fileId) {
      const name = nameOf(operationId, fileId);
      return run(() =>
        readContained(deps, ROOT_ID, name, { maxBytes: MAX_BLOB_BYTES }).catch((e: unknown) => {
          if (e instanceof BrokerError && e.reason === "not-found") return refuse("backup_missing");
          throw e;
        }),
      );
    },
    remove(operationId, fileId) {
      const name = nameOf(operationId, fileId);
      return run(() => removeBlob(name));
    },
    sweep(isLive, signal) {
      return run(async () => {
        let removed = 0;
        const dirents = await opendir(base);
        try {
          let batch: string[] = [];
          const flush = async (): Promise<void> => {
            for (const n of batch) {
              // One name through the handle, never followed: only a regular file is deleted.
              const at = await lstat(`${base}/${n}`).catch(() => undefined);
              if (at === undefined || !at.isFile()) continue;
              await (fs.unlink as NonNullable<BrokerFs["unlink"]>)(`${base}/${n}`).then(() => void removed++, () => undefined);
            }
            if (batch.length > 0) await syncDir();
            batch = [];
          };
          for await (const d of dirents) {
            if (signal?.aborted === true) {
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
      });
    },
    usage(signal) {
      return run(async () => {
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
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      if (pending > 0) await new Promise<void>((r) => idle.push(r));
      await handle.close().catch(() => undefined);
    },
  };

  /** Release step 2 for one blob: overwrite once through the anchor, sync, unlink, then sync the directory. */
  async function removeBlob(name: string): Promise<void> {
    const target = await resolveTarget(deps, ROOT_ID, name, "read").catch((e: unknown) => {
      if (e instanceof BrokerError && e.reason === "not-found") return undefined;
      throw e;
    });
    if (target === undefined) return; // already gone: the step repeats safely
    const { file, stat } = await openContained(deps, target, "overwrite");
    try {
      await file.write(new Uint8Array(stat.size));
      await (file.sync as () => Promise<void>)();
    } finally {
      await file.close().catch(() => undefined);
    }
    await (fs.unlink as NonNullable<BrokerFs["unlink"]>)(`${base}/${name}`).catch((e: unknown) => {
      if (code(e) !== "ENOENT") throw e;
    });
    await syncDir();
  }

  return store;
}
