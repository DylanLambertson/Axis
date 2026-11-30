// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The release of a discard's backup (DC-4c; docs/design/discard-hunks.md sections 9.4 and 10.3): the approval hook is
// required, called once per call with the operation it releases, inside the intent's transaction; a refusal records
// nothing; the deletion follows the committed intent; the finalisation and its audit row happen exactly once. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AxisError, withTransaction } from "@axis/audit";
import { STORE_DIR } from "../src/bindings/backup-store.js";
import { createDiscardRelease, type ReleaseApproval } from "../src/discard/release.js";
import { cleanup, coreRig, D, type CoreRig } from "./discard-core-rig.js";
import { releaseLocks } from "./backup-store-lock.js";

const skip = process.platform === "linux" ? false : "the backup store needs /proc/self/fd (Linux)";
after(() => {
  releaseLocks();
  cleanup();
});
const reason = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "ok";
  } catch (e) {
    assert.ok(e instanceof AxisError, String(e));
    return String(e.detail["reason"] ?? e.code);
  }
};
const blobs = (dir: string): number => readdirSync(join(dir, STORE_DIR)).filter((n) => n.endsWith(".blob")).length;
/** A settled discard of two files, and its release. */
async function released(r: CoreRig): Promise<{ id: string; release: ReturnType<typeof createDiscardRelease> }> {
  const { operationId } = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("aa"), afterDigest: D("a") }, { path: "b", before: Buffer.from("bb"), afterDigest: D("b") }] });
  r.core.settle(operationId, () => "after");
  const release = createDiscardRelease({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, transact: (fn) => withTransaction(r.db, fn), inTransaction: () => r.db.isTransaction, store: r.store });
  return { id: operationId, release };
}
const counting = (answer: () => boolean): ReleaseApproval & { calls: string[] } => {
  const calls: string[] = [];
  return { calls, consume: (id) => (calls.push(id), answer()) };
};
const releaseRows = (r: CoreRig): unknown[] => r.rows().filter((x) => x.action === "worktree.release_backup").map((x) => x.payload["phase"]);

test("a release: the approval consumed once with its operation, the intent, the deletion, one finalisation; the bytes refunded", { skip }, async () => {
  const r = await coreRig();
  const { id, release } = await released(r);
  const ok = counting(() => true);
  assert.deepEqual(await release.releaseBackup(id, ok), { released: true });
  assert.deepEqual(ok.calls, [id], "called exactly once, with the operation");
  assert.equal(r.journal.discardReads.detail(id)?.operation.release, "done");
  assert.equal(blobs(r.dir), 0);
  assert.deepEqual(releaseRows(r), ["start", "done"]);
  assert.deepEqual(r.journal.discardReads.retained(r.workspace), { operations: 0, bytes: 0 });
  const again = counting(() => true);
  assert.deepEqual(await release.releaseBackup(id, again), { released: true }, "a new call on a released operation answers released");
  assert.deepEqual(again.calls, [id], "it is its own tier-4 decision");
  assert.deepEqual(releaseRows(r), ["start", "done"], "and records nothing more");
});

test("no approval, a refused approval or a throwing one records nothing and deletes nothing", { skip }, async () => {
  const r = await coreRig();
  const { id, release } = await released(r);
  const refused = counting(() => false);
  const throwing = counting(() => {
    throw new Error("the dialog crashed");
  });
  assert.equal(await reason(release.releaseBackup(id, undefined)), "not_allowed");
  assert.equal(await reason(release.releaseBackup(id, refused)), "not_allowed");
  assert.equal(await reason(release.releaseBackup(id, throwing)), "not_allowed", "a throwing hook does not choose the answer");
  assert.deepEqual([refused.calls.length, throwing.calls.length], [1, 1]);
  assert.equal(r.journal.discardReads.detail(id)?.operation.release, "none");
  assert.equal(blobs(r.dir), 2);
  assert.deepEqual(releaseRows(r), []);
});

test("only a terminal discard is released: an open one is busy, a restore or an unknown id not found, and the approval is not asked", { skip }, async () => {
  const r = await coreRig();
  const { operationId } = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("aa"), afterDigest: D("a") }] });
  const release = createDiscardRelease({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, transact: (fn) => withTransaction(r.db, fn), inTransaction: () => r.db.isTransaction, store: r.store });
  const open = counting(() => true);
  assert.equal(await reason(release.releaseBackup(operationId, open)), "operation_busy");
  assert.equal(r.journal.discardReads.detail(operationId)?.operation.release, "none", "the refused intent rolled back");
  assert.deepEqual(open.calls, [], "no approval is consumed for a call the journal refuses");
  const unknown = counting(() => true);
  assert.equal(await reason(release.releaseBackup("z".repeat(22), unknown)), "operation_not_found");
  assert.deepEqual(unknown.calls, [], "no approval is consumed for an operation that does not exist");
});

test("a deletion that fails leaves release pending with its intent; completing it later finalises once, with no approval", { skip }, async () => {
  const r = await coreRig();
  const { id } = await released(r);
  let fail = true;
  const store = { remove: async (op: string, f: string) => (fail ? Promise.reject(Object.assign(new Error("EIO"), { name: "StoreRefusal" })) : r.store.remove(op, f)) };
  const release = createDiscardRelease({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, transact: (fn) => withTransaction(r.db, fn), inTransaction: () => r.db.isTransaction, store });
  assert.equal(await reason(release.releaseBackup(id, counting(() => true))), "E_UNAVAILABLE");
  assert.equal(r.journal.discardReads.detail(id)?.operation.release, "pending");
  assert.equal(blobs(r.dir), 2, "the intent committed first; nothing was deleted");
  fail = false;
  await release.completePending(id);
  await release.completePending(id);
  assert.equal(r.journal.discardReads.detail(id)?.operation.release, "done");
  assert.deepEqual(releaseRows(r), ["start", "done"], "the outcome row once");
});

test("completing a release that was never recorded deletes nothing; two completions at once finalise once", { skip }, async () => {
  const r = await coreRig();
  const { id, release } = await released(r);
  assert.equal(await reason(release.completePending(id)), "not_allowed", "no intent, no deletion");
  assert.equal(blobs(r.dir), 2);
  r.journal.discards.releaseIntent(id);
  await Promise.all([release.completePending(id), release.completePending(id)]);
  assert.equal(r.journal.discardReads.detail(id)?.operation.release, "done");
  assert.deepEqual(releaseRows(r), ["done"], "one outcome row (the intent here was the journal's alone)");
});

test("an audit that fails at the intent consumes no approval: the hook comes after the start row", { skip }, async () => {
  const r = await coreRig();
  const { id } = await released(r);
  const failing = createDiscardRelease({
    journal: r.journal, transact: (fn) => withTransaction(r.db, fn), inTransaction: () => r.db.isTransaction, store: r.store,
    audit: {
      append: (e) => {
        if (e.action === "worktree.release_backup") throw new Error("the audit write failed");
        return r.log.append(e);
      },
    },
  });
  const hook = counting(() => true);
  assert.equal(await reason(failing.releaseBackup(id, hook)), "E_INTERNAL");
  assert.deepEqual(hook.calls, [], "the approval was not consumed");
  assert.equal(r.journal.discardReads.detail(id)?.operation.release, "none");
});
