// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The removal's erase (DC-4f, docs/design/discard-workspace-removal.md): the token and recovery's authority checked inside
// each release intent, the per-operation rows only for an operation that held bytes, cancellation and resume, and startup
// recovery (only for a workspace whose git removal is done). Linux only (the backup store).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AuditLog, AxisError } from "@axis/audit";
import { WORKTREE_PAYLOAD_ALLOWLIST } from "../src/worktrees/audit.js";
import { recoverRemovals } from "../src/discard/removal-recovery.js";
import { endRemovalToken, mintRemovalToken, RECOVERY } from "../src/discard/removal-token.js";
import { ProjectMutex } from "../src/worktrees/project-mutex.js";
import { releaseLocks } from "./backup-store-lock.js";
import { cleanup } from "./discard-core-rig.js";
import { removalRig } from "./discard-removal-rig.js";

const skip = process.platform === "linux" ? false : "the backup store needs Linux";
after(() => {
  releaseLocks();
  cleanup();
});
async function reason(p: Promise<unknown>): Promise<string> {
  try {
    return String(await p);
  } catch (e) {
    return e instanceof AxisError ? String(e.detail["reason"] ?? e.code) : String(e);
  }
}

test("the authority is checked inside each intent: a live token of THIS workspace, or recovery's, and only while REMOVING", { skip }, async () => {
  const r = await removalRig();
  const op = await r.discard("held\n");
  const mine = mintRemovalToken(r.workspace);
  // Not REMOVING yet: refused, nothing recorded, for a token and for recovery alike.
  assert.equal(await reason(r.release.releaseForRemoval(op, mine)), "workspace_not_ready");
  assert.equal(await reason(r.release.releaseForRemoval(op, RECOVERY)), "workspace_not_ready");
  r.removing();
  const other = mintRemovalToken("another-workspace");
  for (const [name, authority] of [
    ["another workspace's token", other],
    ["a forged object", { workspaceId: r.workspace, removalId: "x" }],
    ["a string", "token"],
    ["nothing", undefined],
  ] as const) {
    assert.equal(await reason(r.release.releaseForRemoval(op, authority)), "not_allowed", name);
  }
  const ended = mintRemovalToken(r.workspace);
  endRemovalToken(ended);
  assert.equal(await reason(r.release.releaseForRemoval(op, ended)), "not_allowed", "an ended token");
  assert.equal(r.journal.discardReads.detail(op)?.operation.release, "none", "nothing recorded by any refusal");
  // The live token of this workspace releases it; a second call skips it.
  assert.equal(await reason(r.release.releaseForRemoval(op, mine)), "released");
  assert.equal(r.journal.discardReads.detail(op)?.operation.release, "done");
  assert.equal(await reason(r.release.releaseForRemoval(op, mine)), "skipped", "an operation already released");
  endRemovalToken(mine);
  endRemovalToken(other);
});

test("the erase releases and prunes everything; rows only for an operation that held bytes; the counts are this call's", { skip }, async () => {
  const r = await removalRig();
  const held = await r.discard("held bytes\n");
  await r.discard("", "b.txt");
  await r.discard("", "c.txt");
  r.removing();
  const out = await r.removal.erase(r.workspace, new AbortController().signal);
  assert.deepEqual(out, { done: true, releasedCount: 3, prunedCount: 3 });
  assert.deepEqual(r.rows("worktree.release_backup").map((p) => [p["operationId"], p["phase"]]), [[held, "start"], [held, "done"]]);
  assert.deepEqual(r.journal.discardReads.list(r.workspace).items, []);
  assert.deepEqual(readdirSync(join(r.dir, "discard-backups")).filter((n) => n.endsWith(".blob")), []);
});

test("a cancel or the budget stops the erase between operations, leaving it resumable: the next erase finishes it", { skip }, async () => {
  const r = await removalRig();
  for (const t of ["one\n", "two\n", "three\n"]) await r.discard(t, `${t.trim()}.txt`);
  r.removing();
  const ac = new AbortController();
  ac.abort();
  assert.deepEqual(await r.removal.erase(r.workspace, ac.signal), { done: false, releasedCount: 0, prunedCount: 0 }, "cancelled before the first");
  assert.deepEqual(await r.removal.erase(r.workspace, new AbortController().signal, 0), { done: false, releasedCount: 0, prunedCount: 0 }, "no budget");
  // Committed progress: one released by hand (as an interrupted call would have), then the erase resumes.
  const oldest = r.journal.discardReads.list(r.workspace).items.at(-1)?.operationId as string;
  const token = mintRemovalToken(r.workspace);
  await r.release.releaseForRemoval(oldest, token);
  endRemovalToken(token);
  const out = await r.removal.erase(r.workspace, new AbortController().signal);
  assert.deepEqual(out, { done: true, releasedCount: 2, prunedCount: 3 }, "the rest released, every unit pruned");
});

test("a call still running an operation of the workspace refuses the erase (live settlement); an ended one is settled first", { skip }, async () => {
  const r = await removalRig();
  // An open discard (its call has not finished): running, so the erase refuses and nothing is released.
  const begun = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a.txt", before: Buffer.from("held\n"), afterDigest: `sha256:${"0".repeat(64)}` }] });
  r.removing();
  const leave = r.running.enter(r.workspace);
  assert.equal(r.removal.busy(r.workspace), true);
  assert.equal(await reason(r.removal.erase(r.workspace, new AbortController().signal)), "operation_busy");
  assert.equal(r.journal.discardReads.detail(begun.operationId)?.operation.release, "none");
  leave();
  // Its call ended without finishing: settled (reconciled) by the erase's live settlement, then released and pruned.
  assert.deepEqual(await r.removal.erase(r.workspace, new AbortController().signal), { done: true, releasedCount: 1, prunedCount: 1 });
});

test("startup recovery erases only a workspace whose git removal is done, then records REMOVED with its row", { skip }, async () => {
  const gone = await removalRig();
  await gone.discard("held\n");
  gone.removing();
  // The host's own allowlist for the remove row (the two counts are among its keys).
  const hostLog = new AuditLog(gone.db, { payloadAllowlist: WORKTREE_PAYLOAD_ALLOWLIST });
  const report = await recoverRemovals({ journal: gone.journal, removal: gone.removal, locate: async () => Promise.reject(new Error("no worktree")), mutex: new ProjectMutex(), transact: gone.transact, audit: { append: (e) => hostLog.append(e) } }, new AbortController().signal);
  assert.deepEqual(report, { recovered: [gone.workspace], left: [] });
  assert.equal(gone.journal.getWorkspace(gone.workspace)?.state, "REMOVED");
  assert.deepEqual(gone.rows("worktree.remove").map((p) => [p["releasedCount"], p["prunedCount"]]), [[1, 1]]);
  assert.deepEqual(gone.rows("worktree.release_backup").map((p) => p["phase"]), ["start", "done"]);
  // The worktree still in place (a crash before git's removal): left REMOVING, nothing erased.
  const intact = await removalRig();
  await intact.discard("held\n");
  intact.removing();
  const kept = await recoverRemovals({ journal: intact.journal, removal: intact.removal, locate: async () => ({}), mutex: new ProjectMutex(), transact: intact.transact, audit: { append: (e) => intact.log.append(e) } }, new AbortController().signal);
  assert.deepEqual(kept, { recovered: [], left: [intact.workspace] });
  assert.equal(intact.journal.getWorkspace(intact.workspace)?.state, "REMOVING");
  assert.equal(intact.journal.discardReads.list(intact.workspace).items.length, 1, "nothing erased");
});

test("an intent already recorded (a release call's deletion failed) is completed, not recorded again", { skip }, async () => {
  const r = await removalRig();
  const op = await r.discard("held\n");
  // A release call whose deletion fails once: its intent stays pending.
  let fail = true;
  const failing = (await import("../src/discard/release.js")).createDiscardRelease({
    journal: r.journal, audit: { append: (e) => r.log.append(e) }, tx: (await import("../src/discard/release.js")).journalTx(r.db),
    store: { remove: async (o: string, f: string) => (fail ? ((fail = false), Promise.reject(new Error("EIO"))) : r.store.remove(o, f)) },
  });
  await failing.releaseBackup(op, { consume: () => true }).catch(() => undefined);
  assert.equal(r.journal.discardReads.detail(op)?.operation.release, "pending");
  r.removing();
  const token = mintRemovalToken(r.workspace);
  assert.equal(await reason(r.release.releaseForRemoval(op, token)), "completed");
  endRemovalToken(token);
  assert.equal(r.journal.discardReads.detail(op)?.operation.release, "done");
  assert.deepEqual(r.rows("worktree.release_backup").map((p) => p["phase"]), ["start", "done"], "each row once");
});

test("the erase's own guards: its token dies with it, a skipped operation is not counted, an unprunable history is reported", { skip }, async () => {
  const { createDiscardRemoval } = await import("../src/discard/removal.js");
  const { removalActor } = await import("../src/discard/removal-token.js");
  const r = await removalRig();
  await r.discard("held\n");
  r.removing();
  const seen: unknown[] = [];
  const recording = createDiscardRemoval({ journal: r.journal, settlement: r.settlement, running: r.running, release: { releaseForRemoval: async (op, authority) => {
    seen.push(authority);
    await r.release.releaseForRemoval(op, authority); // released for real, answered as skipped
    return "skipped";
  } } });
  const out = await recording.erase(r.workspace, new AbortController().signal);
  assert.equal(out.releasedCount, 0, "a skipped operation is not counted as released");
  assert.equal(seen.length, 1);
  assert.equal(removalActor(seen[0], r.workspace), undefined, "the erase's token is ended when it returns");
  // A history the prune cannot empty (here: a journal whose prune finds nothing) is reported, never answered done.
  const stuck = await removalRig();
  await stuck.discard("held\n");
  stuck.removing();
  const reads = stuck.journal.discardReads;
  const noPrune = createDiscardRemoval({
    journal: { discardReads: Object.assign(Object.create(Object.getPrototypeOf(reads) as object) as typeof reads, reads, { pruneOldestUnit: () => undefined, list: reads.list.bind(reads), retained: reads.retained.bind(reads) }) },
    settlement: stuck.settlement, running: stuck.running, release: stuck.release,
  });
  assert.equal(await reason(noPrune.erase(stuck.workspace, new AbortController().signal)), "operation_busy");
});

test("recovery records REMOVED only for an erase that finished", { skip }, async () => {
  const r = await removalRig();
  await r.discard("held\n");
  r.removing();
  const unfinished = { recover: async () => ({ done: false, releasedCount: 0, prunedCount: 0 }) };
  const report = await recoverRemovals({ journal: r.journal, removal: unfinished, locate: async () => Promise.reject(new Error("gone")), mutex: new ProjectMutex(), transact: r.transact, audit: { append: (e) => r.log.append(e) } }, new AbortController().signal);
  assert.deepEqual(report, { recovered: [], left: [r.workspace] });
  assert.equal(r.journal.getWorkspace(r.workspace)?.state, "REMOVING");
  assert.equal(r.rows("worktree.remove").length, 0);
});
