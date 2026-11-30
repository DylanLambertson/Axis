// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The release and settlement against re-entry, odd hooks and a stuck store (DC-4c; docs/design/discard-hunks.md sections
// 9.4 and 10.1): no blob is removed for an intent that is not committed; a hook answers only with a primitive true, read
// once; a stuck release says why in a closed word; observation has a deadline per operation. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AxisError, withTransaction } from "@axis/audit";
import { STORE_DIR } from "../src/bindings/backup-store.js";
import { createDiscardRelease, journalTx, type DiscardReleaseDeps, type ReleaseApproval } from "../src/discard/release.js";
import { createDiscardSettlement } from "../src/discard/settle.js";
import { cleanup, coreRig, D, type CoreRig } from "./discard-core-rig.js";
import { lockFor, releaseLocks } from "./backup-store-lock.js";

const skip = process.platform === "linux" ? false : "the backup store needs /proc/self/fd (Linux)";
after(() => {
  releaseLocks();
  cleanup();
});
const reason = async (p: Promise<unknown> | (() => unknown)): Promise<string> => {
  try {
    await (typeof p === "function" ? p() : p);
    return "ok";
  } catch (e) {
    assert.ok(e instanceof AxisError, String(e));
    return String(e.detail["reason"] ?? e.code);
  }
};
const blobs = (dir: string): number => readdirSync(join(dir, STORE_DIR)).filter((n) => n.endsWith(".blob")).length;
const releaseOf = (r: CoreRig, o: Partial<DiscardReleaseDeps> = {}) =>
  createDiscardRelease({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, tx: journalTx(r.db), store: r.store, ...o });
/** A finished discard of two files (settled with nothing written, or finished with both written). */
async function settled(r: CoreRig, written = false): Promise<string> {
  const { operationId, fileIds } = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("aa"), afterDigest: D("a") }, { path: "b", before: Buffer.from("bb"), afterDigest: D("b") }] });
  if (!written) {
    r.core.settle(operationId, () => "after");
    return operationId;
  }
  for (const f of fileIds) {
    r.core.mark(operationId, f, "replacing");
    r.core.mark(operationId, f, "written");
  }
  r.core.finish(operationId);
  return operationId;
}
const rows = (r: CoreRig): unknown[] => r.rows().filter((x) => x.action === "worktree.release_backup").map((x) => x.payload["phase"]);

test("a hook that re-enters the release, or a caller's open transaction, removes nothing: the intent is not committed", { skip }, async () => {
  const r = await coreRig();
  const id = await settled(r);
  const release = releaseOf(r);
  let inner = "";
  const reentrant: ReleaseApproval = { consume: (op) => {
    void release.completePending(op).then(() => (inner = "ok"), (e: unknown) => (inner = String((e as AxisError).detail["reason"] ?? (e as AxisError).code)));
    void release.releaseBackup(op, { consume: () => true }).catch(() => undefined);
    return true;
  } };
  await release.releaseBackup(id, reentrant).catch(() => undefined);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(inner, "not_allowed", "a completion started inside the intent's transaction is refused");
  assert.equal(r.journal.discardReads.detail(id)?.operation.release, "done", "the outer release itself completed");
  const r2 = await coreRig();
  const id2 = await settled(r2);
  const outer = releaseOf(r2);
  r2.db.exec("BEGIN");
  assert.equal(await reason(outer.releaseBackup(id2, { consume: () => true })), "not_allowed", "no release inside an open transaction");
  r2.db.exec("ROLLBACK");
  assert.equal(blobs(r2.dir), 2, "every blob intact");
  assert.equal(r2.journal.discardReads.detail(id2)?.operation.release, "none");
  assert.deepEqual(rows(r2), []);
});

test("the hook answers only with a primitive true, read once; a null, a throw (whatever it throws) or a malformed id is not_allowed", { skip }, async () => {
  const r = await coreRig();
  const id = await settled(r);
  const release = releaseOf(r);
  for (const answer of [1, "true", new Boolean(true), {}, Promise.resolve(true)]) {
    assert.equal(await reason(release.releaseBackup(id, { consume: () => answer as never })), "not_allowed", String(answer));
  }
  assert.equal(await reason(release.releaseBackup(id, null as never)), "not_allowed", "a null hook");
  assert.equal(await reason(release.releaseBackup(id, { consume: () => { throw new AxisError("E_CONFLICT", "x", { reason: "operation_busy" }); } })), "not_allowed", "a thrown reason is not the caller's answer");
  let reads = 0;
  const swapping = { get consume() {
    reads++;
    return reads === 1 ? () => true : () => false;
  } };
  assert.equal(await reason(release.releaseBackup(id, swapping as never)), "ok");
  assert.equal(reads, 1, "consume is read once");
  assert.equal(await reason(release.releaseBackup("../x", { consume: () => true })), "not_allowed");
  assert.equal(await reason(release.completePending("short")), "not_allowed");
});

test("a restore operation is not released, and a FINALISED workspace's discard is, with a token-style hook", { skip }, async () => {
  const r = await coreRig();
  const id = await settled(r, true);
  const rest = r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: id, fileIds: [r.journal.discardReads.privateFiles(id)[0]?.fileId as string], acceptUncertain: true });
  r.core.settle(rest.operationId, () => "after");
  const release = releaseOf(r);
  const called: string[] = [];
  assert.equal(await reason(release.releaseBackup(rest.operationId, { consume: (op) => (called.push(op), true) })), "operation_not_found");
  assert.deepEqual(called, [], "no approval for a restore");
  r.journal.transitionWorkspace(r.workspace, "FINALISED", { outcome: "merged" });
  const token: ReleaseApproval = { consume: (op) => op === id }; // bound to the operations of one removal
  assert.deepEqual(await release.releaseBackup(id, token), { released: true });
  assert.equal(blobs(r.dir), 0);
});

test("a stuck release says release_stuck and fails every start; settlement's done row is the daemon's", { skip }, async () => {
  const r = await coreRig();
  const id = await settled(r);
  r.journal.discards.releaseIntent(id);
  const said: string[] = [];
  const stuck = createDiscardSettlement({ journal: r.journal, store: r.store, core: r.core, observe: async () => null, onDiagnostic: (k) => void said.push(k), release: releaseOf(r, { store: { remove: () => Promise.reject(Object.assign(new Error("EIO"), { name: "StoreRefusal" })) } }) });
  assert.equal(await reason(stuck.start()), "E_UNAVAILABLE");
  assert.equal(await reason(stuck.start()), "E_UNAVAILABLE", "and again: fail closed");
  assert.deepEqual(said, ["release_stuck", "release_stuck"]);
  assert.equal(stuck.ready(), false);
  const ok = createDiscardSettlement({ journal: r.journal, store: r.store, core: r.core, observe: async () => null, release: releaseOf(r) });
  await ok.start();
  const done = r.db.prepare("SELECT actor FROM audit_events WHERE action = 'worktree.release_backup' AND payload LIKE '%done%'").get() as { actor: string };
  assert.equal(done.actor, "daemon");
});

test("observation: a garbage answer is neither, the deadline bounds an operation, the bounds are checked", { skip }, async () => {
  const r = await coreRig();
  const files = Array.from({ length: 10 }, (_, i) => ({ path: `f${i}`, before: Buffer.from(String(i)), afterDigest: D(`after${i}`) }));
  const { operationId, fileIds } = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files });
  for (const f of fileIds) r.core.mark(operationId, f, "replacing");
  let calls = 0;
  const s = createDiscardSettlement({
    journal: r.journal, store: r.store, core: r.core, release: releaseOf(r), observeTimeoutMs: 40, observeDeadlineMs: 60,
    observe: (_w, path) => (calls++, path === "f0" ? Promise.resolve(new String(D("after0")) as never) : new Promise(() => undefined)),
  });
  const t0 = performance.now();
  await s.start();
  assert.ok(performance.now() - t0 < 1_000, "the deadline bounds the operation, not 10 timeouts");
  assert.ok(calls < 10, `files past the deadline are not observed (${calls} of 10)`);
  assert.ok(r.journal.discardReads.detail(operationId)?.files.every((f) => f.consistentWith === "neither"), "a String object is not a digest; the rest are neither");
  for (const bad of [0, -1, 1.5, Number.NaN, 60_001]) assert.throws(() => createDiscardSettlement({ journal: r.journal, store: r.store, core: r.core, release: releaseOf(r), observe: async () => null, observeTimeoutMs: bad }), TypeError, String(bad));
});

test("a second or concurrent start runs once; paging passes 50 open operations; a failed pass leaves ready() false", { skip }, async () => {
  const r = await coreRig();
  let sweeps = 0;
  const store = { ...r.store, sweepState: () => (sweeps > 0 ? "done" : "not_run") as never, sweep: async () => (sweeps++, { removed: 0 }) };
  const opened: string[] = [];
  const newWorkspace = (): string => {
    const w = r.journal.createWorkspace({ projectId: "p1", branch: `axis/g${Math.random().toString(36).slice(2, 10)}`, baseRef: "HEAD", baseSha: "c".repeat(40), createdBy: "user" }).value.id;
    r.journal.transitionWorkspace(w, "READY");
    return w;
  };
  for (let i = 0; i < 60; i++) {
    const w = newWorkspace();
    opened.push((await r.core.beginDiscard({ workspaceId: w, hunkCount: 1, secretFindingCount: 0, files: [{ path: "p", before: Buffer.from("p"), afterDigest: D("p") }] })).operationId);
  }
  const s = createDiscardSettlement({ journal: r.journal, store, core: r.core, release: releaseOf(r), observe: async () => null });
  await Promise.all([s.start(), s.start()]);
  await s.start();
  assert.equal(sweeps, 1, "one sweep for three starts");
  assert.ok(opened.every((id) => r.journal.discardReads.detail(id)?.operation.state === "reconciled"), "all 60 settled, past one page");
  assert.equal(s.ready(), true);
  lockFor(r.dir).release();
  assert.equal(s.ready(), false, "a lost lock is not ready (the store is not live)");
  releaseLocks();
  const r2 = await coreRig();
  const extra = await r2.core.beginDiscard({ workspaceId: r2.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "q", before: Buffer.from("q"), afterDigest: D("q") }] });
  const failing = createDiscardSettlement({ journal: r2.journal, store: r2.store, core: { settle: () => { throw new AxisError("E_INTERNAL", "x"); } }, release: releaseOf(r2), observe: async () => null });
  assert.notEqual(await reason(failing.start()), "ok");
  assert.equal(failing.ready(), false, "a failed pass over open operations is not ready");
  void extra;
});

test("each transaction guard on its own: no approval consumed inside an open transaction; no removal once a transaction opens mid-way", { skip }, async () => {
  const r = await coreRig();
  const id = await settled(r);
  const consumed: string[] = [];
  r.db.exec("BEGIN");
  assert.equal(await reason(releaseOf(r).releaseBackup(id, { consume: (op) => (consumed.push(op), true) })), "not_allowed");
  r.db.exec("ROLLBACK");
  assert.deepEqual(consumed, [], "refused at entry: the approval was never asked");
  r.journal.discards.releaseIntent(id);
  let removals = 0;
  // A transaction opened on the journal's handle during the first removal: the read before the second one sees it.
  const midway = releaseOf(r, {
    store: { remove: async (...a: Parameters<typeof r.store.remove>) => {
      if (++removals === 1) r.db.exec("BEGIN");
      return r.store.remove(...a);
    } },
  });
  assert.equal(await reason(midway.completePending(id)), "not_allowed");
  r.db.exec("ROLLBACK");
  assert.equal(removals, 1, "no blob removed on a state read inside a transaction");
  assert.equal(blobs(r.dir), 1);
  // And the finalisation: a transaction opened after the last removal refuses it, so no done row can be rolled back.
  let n = 0;
  const late = releaseOf(r, { store: { remove: async (...a: Parameters<typeof r.store.remove>) => {
    const p = await r.store.remove(...a);
    if (++n === 2) r.db.exec("BEGIN");
    return p;
  } } });
  assert.equal(await reason(late.completePending(id)), "not_allowed");
  r.db.exec("ROLLBACK");
  assert.deepEqual(rows(r), [], "no done row");
  await releaseOf(r).completePending(id);
  assert.deepEqual(rows(r), ["done"], "a later completion finishes it");
});

test("the release takes only journalTx(db)'s pair: a hand-built pair is refused, so transact and inTransaction cannot diverge", { skip }, async () => {
  const r = await coreRig();
  assert.throws(() => releaseOf(r, { tx: { transact: (fn) => withTransaction(r.db, fn), inTransaction: () => false } }), TypeError);
  const tx = journalTx(r.db);
  assert.ok(Object.isFrozen(tx));
  r.db.exec("BEGIN");
  assert.equal(tx.inTransaction(), true, "the same handle the transactions run on");
  r.db.exec("ROLLBACK");
});

test("a release stalled mid-deletion while another instance finishes it answers released, not not_allowed", { skip }, async () => {
  const r = await coreRig();
  const id = await settled(r);
  let gate = (): void => undefined;
  const held = new Promise<void>((res) => (gate = res));
  let first = true;
  const stalled = releaseOf(r, { store: { remove: async (...a: Parameters<typeof r.store.remove>) => {
    if (first) {
      first = false;
      await held; // the other instance finishes the whole release meanwhile
    }
    return r.store.remove(...a).catch(() => undefined);
  } } });
  const call = stalled.releaseBackup(id, { consume: () => true });
  await new Promise((res) => setTimeout(res, 20));
  await releaseOf(r).completePending(id);
  gate();
  assert.deepEqual(await call, { released: true });
  assert.deepEqual(rows(r), ["start", "done"]);
});

test("a String object observed for a file is neither (deterministic: one file)", { skip }, async () => {
  const r = await coreRig();
  const { operationId, fileIds } = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "only", before: Buffer.from("o"), afterDigest: D("after") }] });
  r.core.mark(operationId, fileIds[0] as string, "replacing");
  const s = createDiscardSettlement({ journal: r.journal, store: r.store, core: r.core, release: releaseOf(r), observe: async () => new String(D("after")) as never });
  await s.start();
  assert.equal(r.journal.discardReads.detail(operationId)?.files[0]?.consistentWith, "neither");
});

test("a failing diagnostic never changes the answer; null is not a time bound", { skip }, async () => {
  const r = await coreRig();
  const id = await settled(r);
  r.journal.discards.releaseIntent(id);
  const s = createDiscardSettlement({ journal: r.journal, store: r.store, core: r.core, observe: async () => null, onDiagnostic: () => { throw new Error("the log failed"); }, release: releaseOf(r, { store: { remove: () => Promise.reject(Object.assign(new Error("EIO"), { name: "StoreRefusal" })) } }) });
  assert.equal(await reason(s.start()), "E_UNAVAILABLE");
  for (const k of ["observeTimeoutMs", "observeDeadlineMs"] as const) assert.throws(() => createDiscardSettlement({ journal: r.journal, store: r.store, core: r.core, release: releaseOf(r), observe: async () => null, [k]: null as never }), TypeError, k);
});

test("concurrent starts are one settlement: a pending release is completed once", { skip }, async () => {
  const r = await coreRig();
  const id = await settled(r);
  r.journal.discards.releaseIntent(id);
  const real = releaseOf(r);
  let completions = 0;
  const s = createDiscardSettlement({ journal: r.journal, store: r.store, core: r.core, observe: async () => null, release: { completePending: async (op) => (completions++, real.completePending(op)) } });
  await Promise.all([s.start(), s.start(), s.start()]);
  await s.start();
  assert.equal(completions, 1);
});

test("two completions of one release at once join: each blob is removed once", { skip }, async () => {
  const r = await coreRig();
  const id = await settled(r);
  r.journal.discards.releaseIntent(id);
  let removals = 0;
  const release = releaseOf(r, { store: { remove: async (...a: Parameters<typeof r.store.remove>) => {
    removals++;
    await new Promise((res) => setTimeout(res, 20)); // both completions are in flight together
    return r.store.remove(...a);
  } } });
  await Promise.all([release.completePending(id), release.completePending(id)]);
  assert.equal(removals, 2, "two blobs, each removed once");
  assert.deepEqual(rows(r), ["done"]);
});

test("two release instances completing one release at once write one done row (the finalisation re-checks in its transaction)", { skip }, async () => {
  const r = await coreRig();
  const id = await settled(r);
  r.journal.discards.releaseIntent(id);
  const slow = { remove: async (...a: Parameters<typeof r.store.remove>) => (await new Promise((res) => setTimeout(res, 20)), r.store.remove(...a).catch(() => undefined)) };
  await Promise.all([releaseOf(r, { store: slow }).completePending(id), releaseOf(r, { store: slow }).completePending(id)]);
  assert.equal(r.journal.discardReads.detail(id)?.operation.release, "done");
  assert.deepEqual(rows(r), ["done"]);
});
