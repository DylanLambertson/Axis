// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4b (docs/design/discard-hunks.md section 9): the backup store against a hostile caller and a racing file system:
// ids that change between reads, a buffer that grows after the call, a fake typed array, a waiter's permit taken by a new
// caller, a put cancelled part way, and a blob name swapped between the lookup and the overwrite. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockFor, releaseLocks } from "./backup-store-lock.js";
import { MAX_BLOB_BYTES, MAX_IN_FLIGHT_BYTES, openBackupStore, semaphore, STORE_DIR, StoreRefusal, type BackupStore } from "../src/bindings/backup-store.js";
import { nodeBrokerFs, type BrokerFs } from "../src/bindings/files-fs.js";

const skip = process.platform === "linux" ? false : "the backup store needs /proc/self/fd (Linux)";
const roots: string[] = [];
const stores: BackupStore[] = [];
after(async () => {
  releaseLocks();
  for (const s of stores) await s.close();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const uid = process.getuid?.();
const OP = "AAAAAAAAAAAAAAAAAAAAAA";
const OP2 = "BBBBBBBBBBBBBBBBBBBBBB";
const F1 = "ffffffffffffffffffffff";
const dataDir = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "axis-backups-guard-")));
  roots.push(d);
  return d;
};
const storeAt = async (d: string, fs?: BrokerFs): Promise<BackupStore> => {
  const s = await openBackupStore(d, { lock: lockFor(d), uid, platform: "linux", ...(fs === undefined ? {} : { fs }) });
  stores.push(s);
  return s;
};
const reason = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    assert.ok(e instanceof StoreRefusal, String(e));
    return e.reason;
  }
};

test("an id that is not a primitive string is refused before use: a changing toString or a Proxy never names a file", { skip }, async () => {
  const d = dataDir();
  const s = await storeAt(d);
  await s.put(OP, F1, Buffer.from("x"));
  writeFileSync(join(d, "victim"), "outside the store");
  let n = 0;
  const flipping = { toString: () => (n++ === 0 ? OP : "../victim") };
  const proxy = new Proxy({}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => OP : undefined) });
  for (const id of [flipping, proxy, new String(OP)]) {
    assert.equal(await reason(s.remove(id as never, F1)), "unavailable");
    assert.equal(await reason(s.remove(OP, id as never)), "unavailable");
    assert.equal(await reason(s.read(id as never, F1)), "unavailable");
    assert.equal(await reason(s.put(OP2, id as never, Buffer.from("y"))), "unavailable");
  }
  assert.equal(readFileSync(join(d, "victim"), "utf8"), "outside the store");
  assert.ok(existsSync(join(d, STORE_DIR, `${OP}.${F1}.blob`)));
});

test("a fake typed array is refused, and a buffer that grows after the call changes neither the blob nor the in-flight count", { skip }, async () => {
  const d = dataDir();
  let blocking = false;
  let release = (): void => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const s = await storeAt(d, { ...nodeBrokerFs, open: async (p, m) => (blocking && (await gate), nodeBrokerFs.open(p, m)) });
  assert.equal(await reason(s.put(OP, F1, Object.create(Uint8Array.prototype) as Uint8Array)), "unavailable");
  // A resizable buffer (ES2024; the package's lib is older, so the constructor is typed here).
  const Resizable = ArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => ArrayBuffer & { resize(n: number): void };
  const ab = new Resizable(1, { maxByteLength: 2 * MAX_BLOB_BYTES });
  const grows = new Uint8Array(ab);
  grows[0] = 0x61;
  const p = s.put(OP, F1, grows);
  ab.resize(MAX_BLOB_BYTES * 2);
  assert.equal((await p).bytes, 1);
  assert.equal(Buffer.from(await s.read(OP, F1)).toString(), "a", "the copy taken at the call was written");
  blocking = true;
  const full = Array.from({ length: MAX_IN_FLIGHT_BYTES / MAX_BLOB_BYTES }, (_, i) => s.put(OP2, `F${String(i).padStart(21, "0")}`, new Uint8Array(MAX_BLOB_BYTES)));
  assert.equal(await reason(s.put(OP2, F1, new Uint8Array(1))), "busy", "the finished put gave back exactly what it took");
  release();
  await Promise.all(full);
});

test("the semaphore hands a released permit to its waiter: a new caller never runs beside it", async () => {
  for (let k = 0; k < 6; k++) {
    const g = semaphore(1);
    let now = 0;
    let max = 0;
    const hold = async (wait: Promise<void>): Promise<void> => {
      max = Math.max(max, ++now);
      await wait;
      now--;
    };
    let finishA = (): void => undefined;
    const a = g(() => hold(new Promise<void>((r) => (finishA = r))));
    const b = g(() => hold(new Promise<void>((r) => setTimeout(r, 5))));
    finishA();
    for (let i = 0; i < k; i++) await Promise.resolve();
    const c = g(() => hold(Promise.resolve()));
    await Promise.all([a, b, c]);
    assert.equal(max, 1, `a new caller ${k} ticks after a release`);
  }
});

test("a put cancelled part way refuses cancelled and leaves no blob", { skip }, async () => {
  const d = dataDir();
  const ac = new AbortController();
  const s = await storeAt(d, {
    ...nodeBrokerFs,
    open: async (p, m) => {
      const f = await nodeBrokerFs.open(p, m);
      if (m === "create") ac.abort(); // the temporary file exists: the cancel lands mid-write
      return f;
    },
  });
  assert.equal(await reason(s.put(OP, F1, Buffer.from("never kept"), ac.signal)), "cancelled");
  assert.deepEqual(readdirSync(join(d, STORE_DIR)), []);
});

test("a blob name swapped between the lookup and the overwrite is refused, and the file now at the name keeps its bytes", { skip }, async () => {
  const d = dataDir();
  const dir = join(d, STORE_DIR);
  let swap = false;
  const s = await storeAt(d, {
    ...nodeBrokerFs,
    // After the store's own lookup and before the broker's: only the store's inode comparison can see the swap.
    lstat: async (p) => {
      if (swap) {
        swap = false;
        renameSync(join(dir, `${OP2}.${F1}.blob`), join(dir, `${OP}.${F1}.blob`));
      }
      return nodeBrokerFs.lstat(p);
    },
  });
  await s.put(OP, F1, Buffer.from("AAAA"));
  await s.put(OP2, F1, Buffer.from("BBBB"));
  swap = true;
  assert.equal(await reason(s.remove(OP, F1)), "unavailable");
  assert.equal(readFileSync(join(dir, `${OP}.${F1}.blob`), "utf8"), "BBBB");
});

test("a read-back that throws refuses the put and removes the blob it wrote", { skip }, async () => {
  const d = dataDir();
  const s = await storeAt(d, {
    ...nodeBrokerFs,
    open: async (p, m) => (m === "read" ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })) : nodeBrokerFs.open(p, m)),
  });
  assert.equal(await reason(s.put(OP, F1, Buffer.from("written, never read back"))), "unavailable");
  assert.deepEqual(readdirSync(join(d, STORE_DIR)), []);
});

test("only a real Uint8Array is taken: other typed arrays and views refuse, and a subclass's lying length writes its real bytes", { skip }, async () => {
  const d = dataDir();
  const s = await storeAt(d);
  for (const v of [new Float32Array(2), new Uint16Array(2), new DataView(new ArrayBuffer(4)), new Uint8ClampedArray(2)]) {
    assert.equal(await reason(s.put(OP, F1, v as never)), "unavailable", v.constructor.name);
  }
  class Lying extends Uint8Array {
    override get length(): number {
      return 1;
    }
    override get byteLength(): number {
      return 1;
    }
  }
  const lying = new Lying(4).fill(0x7a);
  assert.equal((await s.put(OP, F1, lying)).bytes, 4);
  assert.equal(Buffer.from(await s.read(OP, F1)).toString(), "zzzz");
});

test("a sweep refused for its argument neither runs nor marks the store swept or started", { skip }, async () => {
  const d = dataDir();
  const seed = await storeAt(d);
  await seed.put(OP, F1, Buffer.from("orphan"));
  await seed.close();
  const s = await storeAt(d);
  assert.equal(await reason(s.sweep("nope" as never)), "unavailable");
  assert.equal((await s.sweep(() => false)).removed, 1, "the real sweep still runs first");
});
