// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4b (docs/design/discard-hunks.md sections 9.1 and 9.3): a daemon killed after each step of a blob write leaves either
// no blob or the whole blob, never part of one, and the next start's sweep leaves nothing behind; and a 16 MiB, 200-file
// backup leaves the event loop responsive. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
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

test("a 16 MiB, 200-file backup keeps the event loop responsive: lag within 50 ms of the same host's idle lag", { skip }, async (t) => {
  const d = fresh();
  const s = await openBackupStore(d, { lock: lockFor(d), uid: process.getuid?.(), platform: "linux" });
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
  const blob = Buffer.alloc(16 * 1024 * 1024 / 200, 0x62);
  // Up to three attempts, each its own idle baseline and its own operation: another suite competing for the CPU can
  // spoil one measurement, while a store that did its I/O on the event loop would block well over 50 ms every time.
  const tries: string[] = [];
  let ok = false;
  for (let attempt = 0; attempt < 3 && !ok; attempt++) {
    const idle = await lagDuring(() => new Promise((r) => setTimeout(r, 1500)));
    const op = `${"O".repeat(20)}${attempt}${attempt}`;
    const ids = Array.from({ length: 200 }, (_, i) => `F${String(i).padStart(21, "0")}`);
    const busy = await lagDuring(() => Promise.all(ids.map((f) => s.put(op, f, blob))));
    tries.push(`idle ${idle.toFixed(1)} ms, during ${busy.toFixed(1)} ms`);
    ok = busy < idle + 50;
  }
  t.diagnostic(`host: Linux ${release()}, ${cpus().length} cores, load ${loadavg().map((x) => x.toFixed(1)).join("/")}; ${tries.join("; ")}`);
  await s.close();
  assert.ok(ok, `lag over the idle baseline by 50 ms or more in every attempt: ${tries.join("; ")}`);
});
