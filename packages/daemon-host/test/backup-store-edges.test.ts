// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4b (docs/design/discard-hunks.md section 9): the backup store at its edges: a link or a hard link at a blob name, a
// close while a call is pending, the sweep alone, the syncs of a removal, a data directory reached through a link, the
// in-flight accounting after failures, and a sweep larger than one batch, cancelled part way. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_BLOB_BYTES, openBackupStore, STORE_DIR, StoreRefusal, SWEEP_BATCH, type BackupStore } from "../src/bindings/backup-store.js";
import { nodeBrokerFs, type BrokerFile, type BrokerFs } from "../src/bindings/files-fs.js";

const skip = process.platform === "linux" ? false : "the backup store needs /proc/self/fd (Linux)";
const roots: string[] = [];
const stores: BackupStore[] = [];
after(async () => {
  for (const s of stores) await s.close();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const uid = process.getuid?.();
const OP = "AAAAAAAAAAAAAAAAAAAAAA";
const OP2 = "BBBBBBBBBBBBBBBBBBBBBB";
const F1 = "ffffffffffffffffffffff";
const dataDir = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "axis-backups-edge-")));
  roots.push(d);
  return d;
};
const storeAt = async (d: string, fs?: BrokerFs): Promise<BackupStore> => {
  const s = await openBackupStore(d, { uid, platform: "linux", ...(fs === undefined ? {} : { fs }) });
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

test("a link at a blob name is never followed: read and remove refuse, and the blob it names is untouched", { skip }, async () => {
  const d = dataDir();
  const s = await storeAt(d);
  await s.put(OP, F1, Buffer.from("KEEP-ME"));
  symlinkSync(`${OP}.${F1}.blob`, join(d, STORE_DIR, `${OP2}.${F1}.blob`));
  assert.equal(await reason(s.read(OP2, F1)), "unavailable");
  assert.equal(await reason(s.remove(OP2, F1)), "unavailable");
  assert.equal(readFileSync(join(d, STORE_DIR, `${OP}.${F1}.blob`), "utf8"), "KEEP-ME");
});

test("a hard-linked blob is released by unlinking its name, leaving the other name's bytes alone", { skip }, async () => {
  const d = dataDir();
  const s = await storeAt(d);
  await s.put(OP, F1, Buffer.from("SHARED"));
  linkSync(join(d, STORE_DIR, `${OP}.${F1}.blob`), join(d, "elsewhere"));
  await s.remove(OP, F1);
  assert.equal(await reason(s.read(OP, F1)), "backup_missing");
  assert.equal(readFileSync(join(d, "elsewhere"), "utf8"), "SHARED");
});

test("close refuses new calls at once, lets a pending put finish, and resolves once, after the handle closes", { skip }, async () => {
  const d = dataDir();
  let release = (): void => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const slow: BrokerFs = { ...nodeBrokerFs, link: async (a, b) => (await gate, (nodeBrokerFs.link as NonNullable<BrokerFs["link"]>)(a, b)) };
  const s = await storeAt(d, slow);
  const put = s.put(OP, F1, Buffer.from("finishing"));
  await new Promise((r) => setTimeout(r, 30));
  const closing = s.close();
  assert.equal(s.close(), closing, "a second close is the same settlement");
  assert.equal(await reason(s.read(OP, F1)), "unavailable", "new calls are refused while closing");
  release();
  assert.equal((await put).bytes, 9, "the pending put completes with the anchor still live");
  await closing;
  assert.deepEqual(readdirSync(join(d, STORE_DIR)), [`${OP}.${F1}.blob`]);
});

test("the sweep runs alone: refused while a put is active, and a put refused while it runs", { skip }, async () => {
  const d = dataDir();
  let release = (): void => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const slow: BrokerFs = { ...nodeBrokerFs, link: async (a, b) => (await gate, (nodeBrokerFs.link as NonNullable<BrokerFs["link"]>)(a, b)) };
  const s = await storeAt(d, slow);
  const put = s.put(OP, F1, Buffer.from("fresh"));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await reason(s.sweep(() => false)), "busy", "a blob being written is never taken for an orphan");
  release();
  await put;
  let during = "";
  await s.sweep(() => {
    void s.put(OP2, F1, Buffer.from("x")).then(() => (during = "resolved"), (e: unknown) => (during = (e as StoreRefusal).reason));
    return true;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(during, "busy");
});

test("a removal syncs the overwritten file and the directory", { skip }, async () => {
  const d = dataDir();
  let fileSyncs = 0;
  let dirSyncs = 0;
  const openDir = nodeBrokerFs.openDir as NonNullable<BrokerFs["openDir"]>;
  const counted: BrokerFs = {
    ...nodeBrokerFs,
    async open(p, m) {
      const f = await nodeBrokerFs.open(p, m);
      if (m !== "overwrite") return f;
      const t: BrokerFile = { ...f, stat: () => f.stat(), read: (n) => f.read(n), write: (b) => f.write(b), fdPath: () => f.fdPath(), close: () => f.close(), truncate: (n) => f.truncate(n), sync: async () => (fileSyncs++, (f.sync as () => Promise<void>)()) };
      return t;
    },
    openDir: async (p) => {
      const x = await openDir(p);
      return { ...x, sync: async () => (dirSyncs++, (x.sync as () => Promise<void>)()) };
    },
  };
  const s = await storeAt(d, counted);
  await s.put(OP, F1, Buffer.from("x"));
  const before = dirSyncs;
  await s.remove(OP, F1);
  assert.equal(fileSyncs, 1);
  assert.equal(dirSyncs - before, 1);
});

test("a data directory reached through a link refuses the store: it must be its own real path", { skip }, async () => {
  const d = dataDir();
  const alias = join(d, "..", `${d.split("/").pop() as string}-alias`);
  roots.push(alias);
  symlinkSync(d, alias);
  assert.equal(await reason(openBackupStore(alias, { uid, platform: "linux" })), "unavailable");
});

test("failed puts give their bytes back: the in-flight bound does not leak", { skip }, async () => {
  const d = dataDir();
  const failing: BrokerFs = { ...nodeBrokerFs, link: () => Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })) };
  const s = await storeAt(d, failing);
  for (let i = 0; i < 40; i++) assert.equal(await reason(s.put(OP, `F${String(i).padStart(21, "0")}`, new Uint8Array(MAX_BLOB_BYTES))), "unavailable");
  const ok = await storeAt(dataDir());
  assert.equal((await ok.put(OP, F1, new Uint8Array(1))).bytes, 1);
  assert.notEqual(await reason(s.put(OP2, F1, new Uint8Array(1))), "busy", "40 MiB of failed puts left nothing in flight");
});

test("a sweep larger than one batch removes everything, and a cancel part way stops after a batch", { skip }, async () => {
  const d = dataDir();
  const s = await storeAt(d);
  const dir = join(d, STORE_DIR);
  const total = SWEEP_BATCH * 2 + 50;
  for (let i = 0; i < total; i++) writeFileSync(join(dir, `.axis-swap-${i.toString(16).padStart(32, "0")}.tmp`), "");
  const ac = new AbortController();
  let seen = 0;
  // A blob name makes isLive run once per entry; cancel when the first batch has been taken.
  for (let i = 0; i < total; i++) writeFileSync(join(dir, `${OP}.${`f${i}`.padEnd(22, "x")}.blob`), "");
  assert.equal(await reason(s.sweep(() => (++seen === SWEEP_BATCH + 10 && ac.abort(), true), ac.signal)), "cancelled");
  const left = readdirSync(dir).filter((n) => n.endsWith(".tmp")).length;
  assert.ok(left > 0 && left < total, `part of the leftovers swept before the cancel (${left} of ${total} left)`);
  assert.equal((await s.sweep(() => true)).removed, left, "the next sweep takes the rest");
  assert.equal(readdirSync(dir).filter((n) => n.endsWith(".tmp")).length, 0);
});
