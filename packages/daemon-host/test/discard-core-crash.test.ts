// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard core's publication order under a kill (DC-4c; docs/design/discard-hunks.md section 9.1): a daemon killed
// after each blob or after the intent commit never leaves a journal row without its blob; the blobs of an intent that did
// not commit are orphans, deleted by the next start's sweep; a committed intent keeps all of its blobs. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { STORE_DIR } from "../src/bindings/backup-store.js";
import { cleanup, coreRig, newDir } from "./discard-core-rig.js";
import { releaseLocks } from "./backup-store-lock.js";

const skip = process.platform === "linux" ? false : "the backup store needs /proc/self/fd (Linux)";
after(() => {
  releaseLocks();
  cleanup();
});

test("a kill after each blob and after the intent: no journal row without its blob, and the sweep takes the orphans", { skip }, async () => {
  const child = new URL("./discard-core-crash-child.js", import.meta.url).pathname;
  for (const step of ["blob-1", "blob-2", "blob-3", "intent"]) {
    const dir = newDir();
    const seed = await coreRig(dir);
    await seed.store.close();
    releaseLocks();
    seed.db.close();
    const run = spawnSync(process.execPath, [child, dir, seed.workspace, step], { encoding: "utf8" });
    assert.equal(run.signal, "SIGKILL", `${step}: killed (${run.stderr.slice(0, 300)})`);
    const r = await coreRig(dir, { workspace: seed.workspace });
    const ops = r.journal.discardReads.list(seed.workspace).items;
    assert.equal(ops.length, step === "intent" ? 1 : 0, `${step}: the intent committed only at its end`);
    for (const o of ops) for (const f of r.journal.discardReads.privateFiles(o.operationId)) assert.ok(existsSync(join(dir, STORE_DIR, `${o.operationId}.${f.fileId}.blob`)), `${step}: every row has its blob`);
    const before = readdirSync(join(dir, STORE_DIR)).filter((n) => n.endsWith(".blob")).length;
    assert.equal(before, step === "intent" ? 3 : Number(step.slice(-1)), `${step}: the blobs written so far`);
    await r.store.sweep((op) => r.journal.discardReads.isLive(op));
    assert.equal(readdirSync(join(dir, STORE_DIR)).filter((n) => n.endsWith(".blob")).length, step === "intent" ? 3 : 0, `${step}: orphans swept, a committed intent's blobs kept`);
    await r.store.close();
    releaseLocks();
    r.db.close();
  }
});
