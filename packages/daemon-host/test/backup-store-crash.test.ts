// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4b (docs/design/discard-hunks.md sections 9.1 and 9.3): a daemon killed after each step of a blob write leaves either
// no blob or the whole blob, never part of one, and the next start's sweep leaves nothing behind; and a 16 MiB, 200-file
// backup leaves the event loop responsive, measured against the same host's idle lag. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statfsSync } from "node:fs";
import fsModule from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { cpus, loadavg, release, tmpdir } from "node:os";
import { join } from "node:path";
import { lockFor, releaseLocks } from "./backup-store-lock.js";
import { openBackupStore, STORE_DIR } from "../src/bindings/backup-store.js";

const skip = process.platform === "linux" ? false : "the backup store needs /proc/self/fd (Linux)";
const roots: string[] = [];
after(() => {
  releaseLocks();
  roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});
const F1 = "ffffffffffffffffffffff";
const fresh = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "axis-backups-crash-")));
  roots.push(d);
  return d;
};

test("a kill after each step of a write: no blob or the whole blob, and the next start's sweep leaves nothing", { skip }, async () => {
  const child = new URL("./backup-store-crash-child.js", import.meta.url).pathname;
  for (const step of ["created", "written", "synced", "linked", "unlinked", "dir-synced", "none"]) {
    const d = fresh();
    const r = spawnSync(process.execPath, [child, d, step], { encoding: "utf8" });
    assert.equal(r.signal, "SIGKILL", `${step}: the child was killed (${r.stderr.slice(0, 200)})`);
    const s = await openBackupStore(d, { lock: lockFor(d), uid: process.getuid?.(), platform: "linux" });
    try {
      // Read from the directory, not the store: the sweep must be this store's first call (startup only).
      const at = join(d, STORE_DIR, `AAAAAAAAAAAAAAAAAAAAAA.${F1}.blob`);
      const got = existsSync(at) ? readFileSync(at) : undefined;
      if (got !== undefined) assert.ok(got.length === 200_000 && got.every((b) => b === 0x61), `${step}: a blob that exists is whole`);
      // No journal names it yet (DC-4c): an orphan, swept with any leftover temporary file.
      await s.sweep(() => false);
      assert.deepEqual(readdirSync(join(d, STORE_DIR)), [], step);
    } finally {
      await s.close();
    }
  }
});

/** statfs(2)'s f_type for tmpfs. */
const TMPFS_MAGIC = 0x01021994;
/** The bound for one attempt: relative to the same host's idle lag, with an absolute floor and a ceiling (a store on the
 * event loop blocks it for about a second on disk: 200 synchronous writes and syncs of the 16 MiB, run in one tick; the
 * 500 ms ceiling keeps that over the bound under any load). */
const lagBound = (idle: number): number => Math.min(Math.max(8 * idle, 150), 500);

test("a 16 MiB, 200-file backup keeps the event loop responsive: within min(max(8x idle, 150 ms), 500 ms) in at least 2 of up to 5 attempts", { skip }, async (t) => {
  const d = fresh();
  // On tmpfs an fsync costs nothing, so a store doing its I/O on the event loop blocks only tens of ms, inside the healthy
  // range: no timing bound separates the two there. The deterministic test below covers every file system.
  if (statfsSync(d).type === TMPFS_MAGIC) {
    t.skip("the data directory is on tmpfs: the timing bound is meaningful only on a disk-backed directory");
    return;
  }
  const s = await openBackupStore(d, { lock: lockFor(d), uid: process.getuid?.(), platform: "linux" });
  /** The longest gap past a 5 ms heartbeat while `work` runs. */
  const lagDuring = async (work: () => Promise<unknown>): Promise<number> => {
    let max = 0;
    let last = performance.now();
    const beat = setInterval(() => {
      const now = performance.now();
      max = Math.max(max, now - last - 5);
      last = now;
    }, 5);
    try {
      await work();
    } finally {
      clearInterval(beat);
    }
    return max;
  };
  const idleLag = (): Promise<number> => lagDuring(() => new Promise((r) => setTimeout(r, 1000)));
  const blob = Buffer.alloc(16 * 1024 * 1024 / 200, 0x62);
  // Each attempt is measured against the host's idle lag taken just BEFORE and just AFTER it (the larger of the two), so a
  // load spike that spans the attempt raises its own baseline. Two attempts must pass: one lucky run is not enough, while
  // a store doing its I/O on the event loop fails every attempt (scripts/mutation/backup-store-lag.mjs keeps that mutant).
  const tries: string[] = [];
  let passed = 0;
  for (let attempt = 0; attempt < 5 && passed < 2; attempt++) {
    const before = await idleLag();
    const op = `${"O".repeat(20)}${attempt}${attempt}`;
    const ids = Array.from({ length: 200 }, (_, i) => `F${String(i).padStart(21, "0")}`);
    const busy = await lagDuring(() => Promise.all(ids.map((f) => s.put(op, f, blob))));
    const idle = Math.max(before, await idleLag());
    const ok = busy <= lagBound(idle);
    if (ok) passed++;
    tries.push(`idle ${idle.toFixed(1)} ms, during ${busy.toFixed(1)} ms (bound ${lagBound(idle).toFixed(0)}) ${ok ? "pass" : "over"}`);
  }
  t.diagnostic(`host: Linux ${release()}, ${cpus().length} cores, load ${loadavg().map((x) => x.toFixed(1)).join("/")}; ${tries.join("; ")}`);
  await s.close();
  assert.ok(passed >= 2, `fewer than 2 attempts within min(max(8x idle, 150 ms), 500 ms): ${tries.join("; ")}`);
});

test("a backup does no synchronous file I/O: no node:fs *Sync call runs while 20 blobs are put (any file system)", { skip }, async () => {
  const d = fresh();
  const s = await openBackupStore(d, { lock: lockFor(d), uid: process.getuid?.(), platform: "linux" });
  // node:fs's default export is its one mutable module object, the one every importer of node:fs calls through.
  const fs = fsModule as unknown as Record<string, unknown>;
  const names = Object.keys(fs).filter((k) => k.endsWith("Sync") && typeof fs[k] === "function");
  const saved = new Map(names.map((k) => [k, fs[k]]));
  const calls: string[] = [];
  for (const k of names) fs[k] = (...a: unknown[]) => (calls.push(k), (saved.get(k) as (...a: unknown[]) => unknown)(...a));
  syncBuiltinESMExports(); // the named and namespace ES imports of node:fs now see the wrappers too
  try {
    await Promise.all(Array.from({ length: 20 }, (_, i) => s.put(`${"S".repeat(20)}00`, `F${String(i).padStart(21, "0")}`, Buffer.alloc(4096, 0x63))));
  } finally {
    for (const [k, v] of saved) fs[k] = v;
    syncBuiltinESMExports();
  }
  await s.close();
  assert.deepEqual(calls, [], "every store call goes through node:fs/promises");
});
