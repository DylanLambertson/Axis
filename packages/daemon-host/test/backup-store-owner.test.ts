// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4c (docs/design/discard-hunks.md section 9.1): one backup store per data directory. The daemon's held instance lock on
// that directory is required (one process), a second store in one process is refused until the first closes, and the
// startup sweep's state is a read-only snapshot. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireInstanceLock } from "@axis/audit";
import { openBackupStore, STORE_DIR, StoreRefusal, type BackupStore } from "../src/bindings/backup-store.js";
import { lockFor, releaseLocks } from "./backup-store-lock.js";
import { nodeBrokerFs } from "../src/bindings/files-fs.js";

const skip = process.platform === "linux" ? false : "the backup store needs /proc/self/fd (Linux)";
const roots: string[] = [];
const stores: BackupStore[] = [];
after(async () => {
  for (const s of stores) await s.close();
  releaseLocks();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const uid = process.getuid?.();
const OP = "AAAAAAAAAAAAAAAAAAAAAA";
const F1 = "ffffffffffffffffffffff";
const OP2X = "CCCCCCCCCCCCCCCCCCCCCC";
const dataDir = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "axis-backups-owner-")));
  roots.push(d);
  return d;
};
const open = async (d: string): Promise<BackupStore> => {
  const s = await openBackupStore(d, { lock: lockFor(d), uid, platform: "linux" });
  stores.push(s);
  return s;
};
const reason = async (p: Promise<unknown>): Promise<string> => {
  try {
    const v = await p;
    if (v !== null && typeof v === "object" && "close" in v) stores.push(v as BackupStore);
    return "resolved";
  } catch (e) {
    assert.ok(e instanceof StoreRefusal, String(e));
    return e.reason;
  }
};

test("a second store on one data directory is refused until the first closes, and an alias of the directory is that directory", { skip }, async () => {
  const d = dataDir();
  const first = await open(d);
  assert.equal(await reason(openBackupStore(d, { lock: lockFor(d), uid, platform: "linux" })), "unavailable");
  const alias = `${d}-alias`;
  roots.push(alias);
  symlinkSync(d, alias);
  assert.equal(await reason(openBackupStore(alias, { lock: lockFor(d), uid, platform: "linux" })), "unavailable");
  await first.close();
  const again = await open(d);
  await again.put(OP, F1, Buffer.from("x"));
});

test("two opens at once on one data directory: exactly one store", { skip }, async () => {
  const d = dataDir();
  const both = await Promise.allSettled([openBackupStore(d, { lock: lockFor(d), uid, platform: "linux" }), openBackupStore(d, { lock: lockFor(d), uid, platform: "linux" })]);
  for (const r of both) if (r.status === "fulfilled") stores.push(r.value);
  assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
});

test("a data directory given with a `..` after a link is refused: the lock, the claim and the store are one directory", { skip }, async () => {
  const root = dataDir();
  mkdirSync(join(root, "a"), { mode: 0o700 });
  mkdirSync(join(root, "x", "t"), { recursive: true, mode: 0o700 });
  symlinkSync(join(root, "x", "t"), join(root, "a", "b"));
  const given = join(root, "a", "b") + "/..";
  const lx = acquireInstanceLock(given);
  try {
    assert.equal(await reason(openBackupStore(given, { lock: lx, uid, platform: "linux" })), "unavailable");
  } finally {
    lx.release();
  }
  await open(join(root, "a"));
});

test("the lock must be a real, held lock on this very data directory, and a lock released later stops the store", { skip }, async () => {
  const d = dataDir();
  const forged = { path: join(d, "axis.lock"), held: true, guards: () => true, release: () => undefined };
  assert.equal(await reason(openBackupStore(d, { lock: forged as never, uid, platform: "linux" })), "unavailable", "a look-alike object");
  assert.equal(await reason(openBackupStore(d, { lock: undefined as never, uid, platform: "linux" })), "unavailable");
  const other = dataDir();
  assert.equal(await reason(openBackupStore(d, { lock: lockFor(other), uid, platform: "linux" })), "unavailable", "another directory's lock");
  const released = acquireInstanceLock(d);
  released.release();
  assert.equal(await reason(openBackupStore(d, { lock: released, uid, platform: "linux" })), "unavailable", "a released lock");
  const held = acquireInstanceLock(d);
  const s = await openBackupStore(d, { lock: held, uid, platform: "linux" });
  stores.push(s);
  await s.put(OP, F1, Buffer.from("x"));
  held.release();
  assert.equal(await reason(s.read(OP, F1)), "lock_lost", "the lock released under a live store");
});

test("a failed open gives the directory back: once the fault is fixed the store opens", { skip }, async () => {
  const d = dataDir();
  mkdirSync(join(d, STORE_DIR), { mode: 0o700 });
  chmodSync(join(d, STORE_DIR), 0o755);
  assert.equal(await reason(openBackupStore(d, { lock: lockFor(d), uid, platform: "linux" })), "unavailable");
  chmodSync(join(d, STORE_DIR), 0o700);
  await open(d);
});

test("sweepState: not_run, then failed or cancelled (both run again), then done; a sweep refused busy changes nothing", { skip }, async () => {
  const d = dataDir();
  const s = await open(d);
  assert.equal(s.sweepState(), "not_run");
  await s.close();
  const seed = await open(d);
  await seed.put(OP, F1, Buffer.from("orphan"));
  await seed.close();
  const t = await open(d);
  assert.equal(await reason(t.sweep(() => {
    throw new Error("journal read failed");
  })), "unavailable");
  assert.equal(t.sweepState(), "failed");
  const ac = new AbortController();
  ac.abort();
  assert.equal(await reason(t.sweep(() => false, ac.signal)), "cancelled");
  assert.equal(t.sweepState(), "cancelled");
  let mid = "";
  let refused = "";
  const done = t.sweep(() => {
    mid = t.sweepState();
    void t.sweep(() => false).then(() => (refused = "resolved"), (e: unknown) => (refused = (e as StoreRefusal).reason));
    return false;
  });
  assert.equal((await done).removed, 1);
  assert.equal(mid, "running");
  assert.equal(refused, "busy");
  assert.equal(t.sweepState(), "done", "the refused second sweep did not mark the state");
  assert.deepEqual(readdirSync(join(d, STORE_DIR)), []);
  assert.equal(typeof t.sweepState(), "string", "a snapshot, not a live object");
});

test("a lock lost during the sweep stops it: nothing more is deleted, the answer is lock_lost and the state is never done", { skip }, async () => {
  const d = dataDir();
  const seed = await open(d);
  for (let i = 0; i < 21; i++) await seed.put(`${"Q".repeat(20)}${String(i).padStart(2, "0")}`, F1, Buffer.from("orphan"));
  await seed.close();
  const held = lockFor(d);
  const s = await openBackupStore(d, { lock: held, uid, platform: "linux" });
  stores.push(s);
  let calls = 0;
  const r = await reason(s.sweep(() => {
    if (++calls === 1) held.release();
    return false;
  }));
  assert.equal(r, "lock_lost");
  assert.equal(s.sweepState(), "failed");
  assert.equal(readdirSync(join(d, STORE_DIR)).length, 21, "nothing was deleted after the lock was lost");
  assert.equal(await reason(s.put(OP, F1, Buffer.from("x"))), "lock_lost");
});

test("an already-cancelled sweep of an EMPTY store answers cancelled; a sweep refused busy after done, failed or cancelled changes nothing", { skip }, async () => {
  const d = dataDir();
  const s = await open(d);
  const ac = new AbortController();
  ac.abort();
  assert.equal(await reason(s.sweep(() => false, ac.signal)), "cancelled");
  assert.equal(s.sweepState(), "cancelled");
  await s.sweep(() => false);
  assert.equal(s.sweepState(), "done");
  assert.equal(await reason(s.sweep(() => false)), "busy");
  assert.equal(s.sweepState(), "done", "a refused sweep never marks running or anything else");
  for (const end of ["failed", "cancelled"] as const) {
    const e = dataDir();
    const seed = await open(e);
    await seed.put(OP, F1, Buffer.from("orphan")); // an entry, so isLive runs and can fail
    await seed.close();
    const t = await open(e);
    const first = end === "failed"
      ? t.sweep(() => {
          throw new Error("journal read failed");
        })
      : t.sweep(() => false, AbortSignal.abort());
    await reason(first);
    assert.equal(t.sweepState(), end);
    await t.put(OP2X, F1, Buffer.from("x"));
    assert.equal(await reason(t.sweep(() => false)), "busy", `after another call, a ${end} sweep cannot run again`);
    assert.equal(t.sweepState(), end);
  }
});

test("many opens at once on one data directory: exactly one store", { skip }, async () => {
  const d = dataDir();
  const all = await Promise.allSettled(Array.from({ length: 12 }, () => openBackupStore(d, { lock: lockFor(d), uid, platform: "linux" })));
  for (const r of all) if (r.status === "fulfilled") stores.push(r.value);
  assert.equal(all.filter((r) => r.status === "fulfilled").length, 1);
});

test("a put in flight when the lock is lost stops at the broker's next step: lock_lost, and no blob is linked", { skip }, async () => {
  const d = dataDir();
  const held = lockFor(d);
  let release = (): void => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const s = await openBackupStore(d, {
    lock: held, uid, platform: "linux",
    fs: { ...nodeBrokerFs, open: async (p, m) => {
      const f = await nodeBrokerFs.open(p, m);
      if (m === "create") await gate; // the temporary file exists; the lock goes before the write and the link
      return f;
    } },
  });
  stores.push(s);
  const put = s.put(OP, F1, Buffer.from("never linked"));
  await new Promise((r) => setTimeout(r, 30));
  held.release();
  release();
  assert.equal(await reason(put), "lock_lost");
  assert.deepEqual(readdirSync(join(d, STORE_DIR)).filter((n) => n.endsWith(".blob")), []);
});
