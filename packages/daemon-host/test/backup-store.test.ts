// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4b (docs/design/discard-hunks.md section 9): the backup store's directory, names, writes, removal, sweep, bounds and
// errors. Real files on Linux; an injected file system where a step must fail or be counted.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockFor, releaseLocks } from "./backup-store-lock.js";
import { MAX_BLOB_BYTES, openBackupStore, STORE_CONCURRENCY, STORE_DIR, StoreRefusal, type BackupStore } from "../src/bindings/backup-store.js";
import { nodeBrokerFs, type BrokerFile, type BrokerFs } from "../src/bindings/files-fs.js";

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
const F2 = "gggggggggggggggggggggg";
function dataDir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "axis-backups-")));
  roots.push(d);
  return d;
}
async function storeAt(dir: string, fs?: BrokerFs): Promise<BackupStore> {
  const s = await openBackupStore(dir, { lock: lockFor(dir), uid, platform: "linux", ...(fs === undefined ? {} : { fs }) });
  stores.push(s);
  return s;
}
async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "resolved";
  } catch (e) {
    assert.ok(e instanceof StoreRefusal, String(e));
    assert.equal(e.message, "the backup store refused the call", "fixed text: no path, blob or digest");
    return e.reason;
  }
}
const names = (dir: string): string[] => readdirSync(join(dir, STORE_DIR)).sort();

test("the store creates its directory 0700, writes a blob 0600 durably, reads it back, and leaves no temporary file", { skip }, async () => {
  const d = dataDir();
  const s = await storeAt(d);
  assert.equal(statSync(join(d, STORE_DIR)).mode & 0o777, 0o700);
  const r = await s.put(OP, F1, Buffer.from("before bytes"));
  assert.match(r.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(Buffer.from(await s.read(OP, F1)).toString(), "before bytes");
  assert.deepEqual(names(d), [`${OP}.${F1}.blob`]);
  assert.equal(statSync(join(d, STORE_DIR, `${OP}.${F1}.blob`)).mode & 0o777, 0o600);
  assert.equal(await reason(s.read(OP, F2)), "backup_missing");
  assert.equal(await reason(s.put(OP, F1, Buffer.from("again"))), "unavailable", "a blob is written once: its ids are never reused");
});

test("a link, a looser mode, another platform or no uid refuses the store", { skip }, async () => {
  const a = dataDir();
  mkdirSync(join(a, "elsewhere"), { mode: 0o700 });
  symlinkSync(join(a, "elsewhere"), join(a, STORE_DIR));
  assert.equal(await reason(openBackupStore(a, { lock: lockFor(a), uid, platform: "linux" })), "unavailable");
  const b = dataDir();
  mkdirSync(join(b, STORE_DIR));
  chmodSync(join(b, STORE_DIR), 0o755);
  assert.equal(await reason(openBackupStore(b, { lock: lockFor(b), uid, platform: "linux" })), "unavailable");
  const c = dataDir();
  assert.equal(await reason(openBackupStore(c, { lock: lockFor(c), uid, platform: "darwin" })), "unavailable");
  assert.equal(await reason(openBackupStore(c, { lock: lockFor(c), uid: undefined, platform: "linux" })), "unavailable");
  assert.equal(await reason(openBackupStore(c, { lock: lockFor(c), uid: (uid ?? 0) + 1, platform: "linux" })), "unavailable", "another owner");
});

test("ids are checked against their exact pattern before any file system call", { skip }, async () => {
  const d = dataDir();
  let calls = 0;
  const counted: BrokerFs = { ...nodeBrokerFs, lstat: (p) => (calls++, nodeBrokerFs.lstat(p)), open: (p, m) => (calls++, nodeBrokerFs.open(p, m)) };
  const s = await storeAt(d, counted);
  for (const bad of ["../AAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAA/AAAAAAAAAAA", "AAAAAAAAAA\0AAAAAAAAAAA", "AAAAAAAAAA.AAAAAAAAAAA"]) {
    // A rejected promise, never a synchronous throw, so `.catch` chains see it.
    await assert.rejects(s.put(bad, F1, Buffer.from("x")), (e: unknown) => e instanceof StoreRefusal, bad);
    await assert.rejects(s.read(OP, bad), (e: unknown) => e instanceof StoreRefusal, bad);
    await assert.rejects(s.remove(bad, F1), (e: unknown) => e instanceof StoreRefusal, bad);
  }
  assert.equal(calls, 0);
  assert.deepEqual(names(d), []);
});

test("bounds: a blob over 1 MiB, and bytes in flight over 32 MiB, refuse before anything is written", { skip }, async () => {
  const d = dataDir();
  let release = (): void => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const slow: BrokerFs = { ...nodeBrokerFs, open: async (p, m) => (await gate, nodeBrokerFs.open(p, m)) };
  const s = await storeAt(d, slow);
  assert.equal(await reason(s.put(OP, F1, new Uint8Array(MAX_BLOB_BYTES + 1))), "too_large");
  const ids = Array.from({ length: 32 }, (_, i) => `F${String(i).padStart(21, "0")}`);
  const pending = ids.map((f) => s.put(OP, f, new Uint8Array(MAX_BLOB_BYTES)));
  assert.equal(await reason(s.put(OP2, F1, new Uint8Array(1))), "busy", "the 32 MiB are in flight");
  release();
  await Promise.all(pending);
  assert.equal((await s.put(OP2, F1, new Uint8Array(1))).bytes, 1, "and free again once they settle");
});

test("a write that fails at any step leaves no blob and no temporary file", { skip }, async () => {
  for (const step of ["write", "sync", "link", "syncDir"] as const) {
    const d = dataDir();
    const err = (): Error => Object.assign(new Error("EIO"), { code: "EIO" });
    const failing: BrokerFs = {
      ...nodeBrokerFs,
      // A blob is a create: the anchored writer links the temporary file to the name (no clobber), it never renames.
      link: step === "link" ? () => Promise.reject(err()) : (nodeBrokerFs.link as NonNullable<BrokerFs["link"]>),
      async open(p, m) {
        const f = await nodeBrokerFs.open(p, m);
        if (m !== "create") return f;
        const t: BrokerFile = { ...f, stat: () => f.stat(), read: (n) => f.read(n), fdPath: () => f.fdPath(), close: () => f.close(), truncate: (n) => f.truncate(n),
          write: step === "write" ? () => Promise.reject(err()) : (b) => f.write(b), sync: step === "sync" ? () => Promise.reject(err()) : () => (f.sync as () => Promise<void>)() };
        return t;
      },
    };
    if (step === "syncDir") {
      const openDir = nodeBrokerFs.openDir as NonNullable<BrokerFs["openDir"]>;
      failing.openDir = async (p) => ({ ...(await openDir(p)), sync: () => Promise.reject(err()) });
    }
    const s = await storeAt(d, failing);
    assert.equal(await reason(s.put(OP, F1, Buffer.from("x"))), "unavailable", step);
    // A failed directory sync after the rename leaves the blob; the journal never names it, so it is an orphan for the sweep.
    if (step === "syncDir") {
      await s.close();
      assert.equal((await (await storeAt(d)).sweep(() => false)).removed, 1, "the next start sweeps it");
    }
    assert.deepEqual(names(d), [], step);
  }
});

test("remove overwrites the blob in place before unlinking it, and removing it again is a no-op", { skip }, async () => {
  const d = dataDir();
  const s = await storeAt(d);
  await s.put(OP, F1, Buffer.from("SECRET-BYTES"));
  const kept = await open(join(d, STORE_DIR, `${OP}.${F1}.blob`), "r");
  await s.remove(OP, F1);
  const seen = (await kept.readFile()).toString();
  await kept.close();
  assert.equal(seen, "\0".repeat("SECRET-BYTES".length), "every byte of the file was overwritten before the unlink");
  assert.deepEqual(names(d), []);
  await s.remove(OP, F1);
  assert.equal(await reason(s.read(OP, F1)), "backup_missing");
});

test("the sweep deletes only exact-pattern orphan blobs and temporary files, never a link, a directory or another name", { skip }, async () => {
  const d = dataDir();
  const first = await storeAt(d);
  await first.put(OP, F1, Buffer.from("live"));
  await first.put(OP2, F1, Buffer.from("orphan"));
  await first.close();
  // The sweep is a startup step: a fresh store, before any other call. A cancel before it starts may be run again.
  const s = await storeAt(d);
  const ac = new AbortController();
  ac.abort();
  assert.equal(await reason(s.sweep(() => false, ac.signal)), "cancelled");
  const dir = join(d, STORE_DIR);
  writeFileSync(join(dir, ".axis-swap-0123456789abcdef0123456789abcdef.tmp"), "leftover");
  writeFileSync(join(dir, ".axis-swap-0123456789abcdef.tmp"), "legacy leftover");
  writeFileSync(join(dir, "notes.txt"), "someone else's");
  // Lookalikes of the temporary pattern stay: a short or uppercase hex, a longer suffix, a prefix before the dot.
  const lookalikes = [".axis-swap-0123.tmp", ".axis-swap-0123456789ABCDEF.tmp", ".axis-swap-0123456789abcdef.tmpx", "x.axis-swap-0123456789abcdef.tmp", ".axis-swap-0123456789abcdef0.tmp"];
  for (const n of lookalikes) writeFileSync(join(dir, n), "");
  writeFileSync(join(dir, `${OP2}.${F2}.blob.bak`), "not the pattern");
  symlinkSync(join(d, "x"), join(dir, `${OP2}.${F2}.blob`));
  mkdirSync(join(dir, `${OP2}.${"h".repeat(22)}.blob`));
  const r = await s.sweep((op) => op === OP);
  assert.equal(r.removed, 3);
  assert.deepEqual(names(d), [`${OP2}.${F2}.blob`, `${OP2}.${F2}.blob.bak`, `${OP2}.${"h".repeat(22)}.blob`, `${OP}.${F1}.blob`, "notes.txt", ...lookalikes].sort());
  assert.equal(await reason(s.sweep((op) => op === OP)), "busy", "a completed sweep is not run again on this store");
  assert.equal(readFileSync(join(dir, `${OP}.${F1}.blob`), "utf8"), "live");
  assert.deepEqual([...(await s.usage()).entries()], [[OP, 4]]);
});

test("at most two of the store's file operations run at once, so a large backup leaves the pool to the daemon", { skip }, async () => {
  const d = dataDir();
  let now = 0;
  let max = 0;
  const counted: BrokerFs = {
    ...nodeBrokerFs,
    open: async (p, m) => {
      max = Math.max(max, ++now);
      await new Promise((r) => setTimeout(r, 5));
      try {
        return await nodeBrokerFs.open(p, m);
      } finally {
        now--;
      }
    },
  };
  const s = await storeAt(d, counted);
  await Promise.all(Array.from({ length: 20 }, (_, i) => s.put(OP, `F${String(i).padStart(21, "0")}`, Buffer.from(`b${i}`))));
  assert.equal(max, 2, "the literal bound, not whatever the constant says");
  assert.equal(STORE_CONCURRENCY, 2);
});

test("a blob that reads back differently is refused and removed: no journal row may ever name it", { skip }, async () => {
  const d = dataDir();
  const flipping: BrokerFs = {
    ...nodeBrokerFs,
    async open(p, m) {
      const f = await nodeBrokerFs.open(p, m);
      if (m !== "read") return f;
      return { ...f, stat: () => f.stat(), fdPath: () => f.fdPath(), close: () => f.close(), truncate: (n) => f.truncate(n), write: (b) => f.write(b), read: async (n) => Buffer.from((await f.read(n)).toString().toUpperCase()) };
    },
  };
  const s = await storeAt(d, flipping);
  assert.equal(await reason(s.put(OP, F1, Buffer.from("lower"))), "unavailable");
  assert.deepEqual(names(d), []);
});
