// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Startup and live settlement of the discard journal (DC-4c; docs/design/discard-hunks.md sections 9.1, 9.4 and 10.1): the
// sweep, then pending releases, then open operations; ready() only after all of it with the store live; a second start a
// no-op; a failing or slow observation never reads as a write. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AxisError } from "@axis/audit";
import { openBackupStore, STORE_DIR } from "../src/bindings/backup-store.js";
import { createDiscardRelease, journalTx } from "../src/discard/release.js";
import { createDiscardSettlement, type ObservePort } from "../src/discard/settle.js";
import { cleanup, coreRig, D, newDir, type CoreRig } from "./discard-core-rig.js";
import { lockFor, releaseLocks } from "./backup-store-lock.js";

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
/** The data dir as a fresh start finds it: the store opened, NOT yet swept (settlement sweeps first). */
const atStart = async (c: { dir: string; workspace: string }): Promise<CoreRig> =>
  coreRig(c.dir, { workspace: c.workspace, store: await openBackupStore(c.dir, { lock: lockFor(c.dir), uid: process.getuid?.(), platform: "linux" }) });
const blobs = (dir: string): string[] => readdirSync(join(dir, STORE_DIR)).filter((n) => n.endsWith(".blob"));
const settlement = (r: CoreRig, observe: ObservePort, o: { observeTimeoutMs?: number; sweepTemps?: (w: string, p: readonly string[], s: AbortSignal) => Promise<number> } = {}): ReturnType<typeof createDiscardSettlement> => {
  const release = createDiscardRelease({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, tx: journalTx(r.db), store: r.store });
  return createDiscardSettlement({ journal: r.journal, store: r.store, core: r.core, release, observe, ...o });
};

/** A data dir left by a "crash": an orphan blob, a discard whose release is pending, and an open discard mid-write. */
async function crashed(): Promise<{ dir: string; workspace: string; pending: string; open: string; files: readonly string[] }> {
  const dir = newDir();
  const a = await coreRig(dir);
  const p = await a.core.beginDiscard({ workspaceId: a.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "p", before: Buffer.from("p"), afterDigest: D("p2") }] });
  a.core.settle(p.operationId, () => "after");
  a.journal.discards.releaseIntent(p.operationId);
  const b = await coreRig(dir, { store: a.store });
  const o = await b.core.beginDiscard({ workspaceId: b.workspace, hunkCount: 1, secretFindingCount: 0, files: ["x", "y", "z"].map((n) => ({ path: `src/${n}`, before: Buffer.from(`${n}-before`), afterDigest: D(`${n}-after`) })) });
  b.core.mark(o.operationId, o.fileIds[0] as string, "replacing");
  b.core.mark(o.operationId, o.fileIds[1] as string, "replacing");
  await a.store.put("ORPHAN" + "o".repeat(16), "f".repeat(22), Buffer.from("orphan"));
  await a.store.close();
  releaseLocks();
  return { dir, workspace: b.workspace, pending: p.operationId, open: o.operationId, files: o.fileIds };
}

test("startup: the sweep, then the pending release, then the open operation; ready() only after; a second start changes nothing", { skip }, async () => {
  const c = await crashed();
  const r = await atStart(c);
  const seen: string[] = [];
  const s = settlement(r, async (_w, path) => (seen.push(path), path === "src/x" ? D("x-after") : D("y-before")));
  assert.equal(s.ready(), false);
  assert.ok(blobs(c.dir).some((n) => n.startsWith("ORPHAN")), "the orphan is there at the start");
  await s.start();
  assert.equal(s.ready(), true);
  assert.equal(r.store.sweepState(), "done");
  assert.ok(!blobs(c.dir).some((n) => n.startsWith("ORPHAN")), "the orphan swept");
  assert.equal(r.journal.discardReads.detail(c.pending)?.operation.release, "done", "the pending release completed");
  const d = r.journal.discardReads.detail(c.open);
  assert.equal(d?.operation.state, "reconciled");
  const byId = new Map(d?.files.map((f) => [f.fileId, f]));
  assert.deepEqual([byId.get(c.files[0] as string)?.consistentWith, byId.get(c.files[1] as string)?.consistentWith, byId.get(c.files[2] as string)?.state], ["after", "before", "not_applied"]);
  assert.deepEqual(seen.sort(), ["src/x", "src/y"], "only replacing files are observed");
  const rows = r.rows().length;
  await s.start();
  assert.equal(r.rows().length, rows, "a second start writes nothing");
  await r.store.close();
  assert.equal(s.ready(), false, "a closed store is not ready");
});

test("a restart after a restart is a no-op: settled state and audit rows are those of the first", { skip }, async () => {
  const c = await crashed();
  const first = await atStart(c);
  await settlement(first, async () => null).start();
  const rows = first.rows().length;
  await first.store.close();
  releaseLocks();
  const second = await atStart(c);
  const s2 = settlement(second, async () => {
    throw new Error("not called: nothing is left to observe");
  });
  await s2.start();
  assert.equal(s2.ready(), true);
  assert.equal(second.rows().length, rows);
});

test("a failing or slow observation makes the file uncertain as neither, never written", { skip }, async () => {
  for (const port of ["throws", "slow"] as const) {
    const c = await crashed();
    const r = await atStart(c);
    const s = settlement(r, port === "throws" ? async () => Promise.reject(new Error("EIO")) : () => new Promise(() => undefined), { observeTimeoutMs: 50 });
    await s.start();
    const files = r.journal.discardReads.detail(c.open)?.files ?? [];
    const replaced = files.filter((f) => f.fileId === c.files[0] || f.fileId === c.files[1]);
    assert.deepEqual(replaced.map((f) => [f.state, f.consistentWith]), [["uncertain", "neither"], ["uncertain", "neither"]].slice(0, replaced.length), port);
    await r.store.close();
    releaseLocks();
  }
});

test("a sweep that cannot end done leaves the methods unavailable and ready() false", { skip }, async () => {
  const c = await crashed();
  const r = await atStart(c);
  const s = createDiscardSettlement({
    journal: r.journal, core: r.core, observe: async () => null,
    release: createDiscardRelease({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, tx: journalTx(r.db), store: r.store }),
    store: { sweep: () => Promise.reject(Object.assign(new Error("x"), { name: "StoreRefusal" })), sweepState: () => "failed", live: () => true },
  });
  assert.equal(await reason(s.start()), "E_UNAVAILABLE");
  assert.equal(s.ready(), false);
  assert.equal(r.journal.discardReads.detail(c.open)?.operation.state, "open", "nothing settled before the sweep");
  assert.equal(await reason(s.settleWorkspace(c.workspace, () => false)), "E_UNAVAILABLE");
});

test("live settlement: a running call is busy; an ended one is settled now, as at startup", { skip }, async () => {
  const r = await coreRig();
  const s = settlement(r, async () => null);
  await s.start();
  const o = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("a"), afterDigest: D("b") }] });
  assert.equal(await reason(s.settleWorkspace(r.workspace, (id) => id === o.operationId)), "operation_busy");
  assert.equal(r.journal.discardReads.detail(o.operationId)?.operation.state, "open");
  await s.settleWorkspace(r.workspace, () => false);
  assert.equal(r.journal.discardReads.detail(o.operationId)?.operation.state, "reconciled");
  await s.settleWorkspace(r.workspace, () => false); // nothing unresolved: a no-op
});

test("a sweep that returns without ending done, or a settlement that fails, leaves ready() false and nothing settled first", { skip }, async () => {
  const c = await crashed();
  const r = await atStart(c);
  const release = createDiscardRelease({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, tx: journalTx(r.db), store: r.store });
  const cancelled = createDiscardSettlement({ journal: r.journal, core: r.core, observe: async () => null, release, store: { sweep: async () => ({ removed: 0 }), sweepState: () => "cancelled", live: () => true } });
  assert.equal(await reason(cancelled.start()), "E_UNAVAILABLE");
  assert.equal(r.journal.discardReads.detail(c.open)?.operation.state, "open", "nothing settled when the sweep did not end done");
  assert.equal(r.journal.discardReads.detail(c.pending)?.operation.release, "pending");
  const failing = createDiscardSettlement({ journal: r.journal, core: r.core, observe: async () => null, store: r.store, release: { completePending: () => Promise.reject(new Error("EIO")) } });
  assert.equal(await reason(failing.start()), "E_INTERNAL");
  assert.equal(r.store.sweepState(), "done");
  assert.equal(failing.ready(), false, "the sweep done and the store live, but the settlement did not complete");
});

test("live settlement finds an OLDER operation's pending release, not the newest operation", { skip }, async () => {
  const r = await coreRig();
  const s = settlement(r, async () => null);
  await s.start();
  const a = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("a"), afterDigest: D("a") }] });
  r.core.settle(a.operationId, () => "after");
  const b = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "b", before: Buffer.from("b"), afterDigest: D("b") }] });
  r.core.settle(b.operationId, () => "after");
  r.journal.discards.releaseIntent(a.operationId); // the older one's release, stalled after its intent
  await s.settleWorkspace(r.workspace, () => false);
  assert.equal(r.journal.discardReads.detail(a.operationId)?.operation.release, "done");
  assert.equal(await reason(r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "c", before: Buffer.from("c"), afterDigest: D("c") }] })), "ok", "the workspace admits again without a restart");
});

test("a settled open operation's own directories are swept once, before its transaction; the count is in its reconciled row", { skip }, async () => {
  for (const [label, sweep, expected] of [
    ["two removed", async () => 2, { sweptCount: 2 }],
    ["a sweep that throws", async () => Promise.reject(new Error("EIO")), { sweepFailed: 1 }],
    ["a sweep that answers no count", async () => "2" as unknown as number, { sweepFailed: 1 }],
  ] as const) {
    const c = await crashed();
    const r = await atStart(c);
    const calls: Array<{ w: string; paths: readonly string[] }> = [];
    await settlement(r, async () => null, { sweepTemps: async (w, paths) => (calls.push({ w, paths }), sweep()) }).start();
    assert.deepEqual([calls.length, calls[0]?.w], [1, c.workspace], `${label}: once, for the open operation only`);
    assert.deepEqual([...(calls[0]?.paths ?? [])].sort(), ["src/x", "src/y", "src/z"], `${label}: its own paths`);
    const row = r.rows().find((x) => x.payload["phase"] === "reconciled" && x.payload["operationId"] === c.open);
    assert.deepEqual({ ...(row?.payload["sweptCount"] === undefined ? {} : { sweptCount: row?.payload["sweptCount"] }), ...(row?.payload["sweepFailed"] === undefined ? {} : { sweepFailed: row?.payload["sweepFailed"] }) }, expected, label);
    await r.store.close();
    releaseLocks();
  }
});

test("a sweep that never answers is cut off by its own deadline, and recorded as failed", { skip }, async () => {
  const c = await crashed();
  const r = await atStart(c);
  const s = settlement(r, async () => null, { observeTimeoutMs: 50, sweepTemps: (_w, _p, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) });
  await s.start();
  const row = r.rows().find((x) => x.payload["phase"] === "reconciled" && x.payload["operationId"] === c.open);
  assert.equal(row?.payload["sweepFailed"], 1);
});
