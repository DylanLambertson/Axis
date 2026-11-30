// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A release killed after its intent (DC-4c; docs/design/discard-hunks.md section 9.4): the intent commits before the first
// removal, so a kill there leaves `release: pending` with every blob intact; settlement completes it from the recorded
// intent, and a second restart changes nothing (the outcome audit row once). Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { withTransaction } from "@axis/audit";
import { STORE_DIR } from "../src/bindings/backup-store.js";
import { createDiscardRelease } from "../src/discard/release.js";
import { createDiscardSettlement } from "../src/discard/settle.js";
import { cleanup, coreRig, D, newDir, type CoreRig } from "./discard-core-rig.js";
import { releaseLocks } from "./backup-store-lock.js";

const skip = process.platform === "linux" ? false : "the backup store needs /proc/self/fd (Linux)";
after(() => {
  releaseLocks();
  cleanup();
});
const blobs = (dir: string): number => readdirSync(join(dir, STORE_DIR)).filter((n) => n.endsWith(".blob")).length;
const restart = async (r: CoreRig): Promise<void> => {
  const release = createDiscardRelease({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, transact: (fn) => withTransaction(r.db, fn), inTransaction: () => r.db.isTransaction, store: r.store });
  await createDiscardSettlement({ journal: r.journal, store: r.store, core: r.core, release, observe: async () => null }).start();
};
const done = (r: CoreRig): number => r.rows().filter((x) => x.action === "worktree.release_backup" && x.payload["phase"] === "done").length;

test("a kill before the first removal or after one: release pending, then completed once by the next start, a second start a no-op", { skip }, async () => {
  const child = new URL("./discard-release-crash-child.js", import.meta.url).pathname;
  for (const step of ["before-removal", "after-one-removal"]) {
    const dir = newDir();
    const seed = await coreRig(dir);
    const { operationId } = await seed.core.beginDiscard({ workspaceId: seed.workspace, hunkCount: 1, secretFindingCount: 0, files: ["a", "b", "c"].map((n) => ({ path: n, before: Buffer.from(n), afterDigest: D(n) })) });
    seed.core.settle(operationId, () => "after");
    await seed.store.close();
    releaseLocks();
    seed.db.close();
    const run = spawnSync(process.execPath, [child, dir, seed.workspace, operationId, step], { encoding: "utf8" });
    assert.equal(run.signal, "SIGKILL", `${step}: killed (${run.stderr.slice(0, 300)})`);
    const first = await coreRig(dir, { workspace: seed.workspace });
    assert.equal(first.journal.discardReads.detail(operationId)?.operation.release, "pending", `${step}: the intent was recorded`);
    assert.equal(blobs(dir), step === "before-removal" ? 3 : 2, `${step}: the blobs not yet removed are intact`);
    assert.deepEqual(first.rows().filter((x) => x.action === "worktree.release_backup").map((x) => x.payload["phase"]), ["start"]);
    await restart(first);
    assert.equal(first.journal.discardReads.detail(operationId)?.operation.release, "done");
    assert.equal(blobs(dir), 0);
    assert.equal(done(first), 1);
    await first.store.close();
    releaseLocks();
    first.db.close();
    const second = await coreRig(dir, { workspace: seed.workspace });
    await restart(second);
    assert.equal(done(second), 1, `${step}: the outcome row once, after two restarts`);
    await second.store.close();
    releaseLocks();
    second.db.close();
  }
});
