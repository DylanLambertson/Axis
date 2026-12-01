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
    if (e instanceof AxisError) return String(e.detail["reason"] ?? e.code);
    const d = (e as { details?: Record<string, unknown>; code?: unknown }).details;
    return String(d?.["reason"] ?? (e as { code?: unknown }).code ?? e);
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
  const report = await recoverRemovals({ journal: gone.journal, removal: gone.recovery, gitRemovalDone: async () => true, mutex: new ProjectMutex(), transact: gone.transact, audit: { append: (e) => hostLog.append(e) } }, new AbortController().signal);
  assert.deepEqual(report, { recovered: [gone.workspace], left: [], failed: [] });
  assert.equal(gone.journal.getWorkspace(gone.workspace)?.state, "REMOVED");
  assert.deepEqual(gone.rows("worktree.remove").map((p) => [p["releasedCount"], p["prunedCount"]]), [[1, 1]]);
  assert.deepEqual(gone.rows("worktree.release_backup").map((p) => p["phase"]), ["start", "done"]);
  // The worktree still in place (a crash before git's removal): left REMOVING, nothing erased.
  const intact = await removalRig();
  await intact.discard("held\n");
  intact.removing();
  const kept = await recoverRemovals({ journal: intact.journal, removal: intact.recovery, gitRemovalDone: async () => false, mutex: new ProjectMutex(), transact: intact.transact, audit: { append: (e) => intact.log.append(e) } }, new AbortController().signal);
  assert.deepEqual(kept, { recovered: [], left: [intact.workspace], failed: [] });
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
  assert.equal(await reason(noPrune.erase(stuck.workspace, new AbortController().signal)), "history_stuck", "its own reason: not a busy workspace");
});

test("recovery records REMOVED only for an erase that finished", { skip }, async () => {
  const r = await removalRig();
  await r.discard("held\n");
  r.removing();
  const unfinished = { recover: async () => ({ done: false, releasedCount: 0, prunedCount: 0 }) };
  const report = await recoverRemovals({ journal: r.journal, removal: unfinished, gitRemovalDone: async () => true, mutex: new ProjectMutex(), transact: r.transact, audit: { append: (e) => r.log.append(e) } }, new AbortController().signal);
  assert.deepEqual(report, { recovered: [], left: [r.workspace], failed: [] });
  assert.equal(r.journal.getWorkspace(r.workspace)?.state, "REMOVING");
  assert.equal(r.rows("worktree.remove").length, 0);
});

test("the token is refused for a workspace that is FINALISED (a fallback) or REMOVED, recording nothing", { skip }, async () => {
  for (const to of ["FINALISED", "REMOVED"] as const) {
    const r = await removalRig();
    const op = await r.discard("held\n");
    if (to === "FINALISED") r.journal.transitionWorkspace(r.workspace, "FINALISED", { outcome: "archived" } as never);
    else {
      r.removing();
      r.journal.transitionWorkspace(r.workspace, "REMOVED");
    }
    const token = mintRemovalToken(r.workspace);
    assert.equal(await reason(r.release.releaseForRemoval(op, token)), "workspace_not_ready", to);
    assert.equal(await reason(r.release.releaseForRemoval(op, RECOVERY)), "workspace_not_ready", `${to}: recovery too`);
    endRemovalToken(token);
    assert.equal(r.journal.discardReads.detail(op)?.operation.release, "none", `${to}: nothing recorded`);
  }
});

test("the counts are honest and unequal: a discard and its restore are one unit, so 1 released and 2 pruned", { skip }, async () => {
  const r = await removalRig();
  const op = await r.discard("held\n");
  const fileId = r.journal.discardReads.detail(op)?.files[0]?.fileId as string;
  const restore = r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: op, fileIds: [fileId] });
  r.core.settle(restore.operationId, () => "neither"); // ended (reconciled): a terminal restore holding no bytes
  r.removing();
  assert.deepEqual(await r.removal.erase(r.workspace, new AbortController().signal), { done: true, releasedCount: 1, prunedCount: 2 });
  // And recovery's row carries them the same way round.
  const s = await removalRig();
  const sop = await s.discard("held\n");
  const sfile = s.journal.discardReads.detail(sop)?.files[0]?.fileId as string;
  s.core.settle(s.core.beginRestore({ workspaceId: s.workspace, sourceOperationId: sop, fileIds: [sfile] }).operationId, () => "neither");
  s.removing();
  const hostLog = new AuditLog(s.db, { payloadAllowlist: WORKTREE_PAYLOAD_ALLOWLIST });
  await recoverRemovals({ journal: s.journal, removal: s.recovery, gitRemovalDone: async () => true, mutex: new ProjectMutex(), transact: s.transact, audit: { append: (e) => hostLog.append(e) } }, new AbortController().signal);
  assert.deepEqual(s.rows("worktree.remove").map((p) => [p["releasedCount"], p["prunedCount"]]), [[1, 2]]);
});

test("recovery: one workspace failing never stops the others; it takes the project mutex and re-reads the state under it", { skip }, async () => {
  // Two REMOVING workspaces, the first one's erase throwing: it is reported and left, the second is recovered.
  const r = await removalRig();
  await r.discard("held\n");
  r.removing();
  // A second workspace of the same project, in the same journal, with its own discard.
  const otherId = r.journal.createWorkspace({ projectId: "p1", branch: "axis/other", baseRef: "HEAD", baseSha: "c".repeat(40), createdBy: "user" }).value.id;
  r.journal.transitionWorkspace(otherId, "READY");
  const begun = await r.core.beginDiscard({ workspaceId: otherId, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a.txt", before: Buffer.from("held too\n"), afterDigest: `sha256:${"0".repeat(64)}` }] });
  for (const f of begun.fileIds) r.core.mark(begun.operationId, f, "replacing");
  for (const f of begun.fileIds) r.core.mark(begun.operationId, f, "written");
  r.core.finish(begun.operationId);
  r.journal.transitionWorkspace(otherId, "REMOVING");
  const other = { workspace: otherId };
  const seen: string[] = [];
  const flaky = { recover: async (ws: string, signal: AbortSignal) => (ws === r.workspace ? Promise.reject(new Error("EIO")) : r.recovery.recover(ws, signal)) };
  const report = await recoverRemovals({ journal: r.journal, removal: flaky, gitRemovalDone: async () => true, mutex: new ProjectMutex(), transact: r.transact, audit: { append: (e) => r.log.append(e) }, onDiagnostic: (k) => void seen.push(k) }, new AbortController().signal);
  assert.deepEqual(report.failed, [r.workspace]);
  assert.deepEqual(report.recovered, [other.workspace]);
  assert.deepEqual(seen, ["removal_recovery_failed"]);
  assert.equal(r.journal.getWorkspace(r.workspace)?.state, "REMOVING");
  // The mutex: recovery waits for a holder of the project, and re-reads: moved meanwhile, it erases nothing.
  const m = await removalRig();
  await m.discard("held\n");
  m.removing();
  const mutex = new ProjectMutex();
  const project = m.journal.getWorkspace(m.workspace)?.projectId as string;
  let release!: () => void;
  const held = mutex.run(project, () => new Promise<void>((res) => (release = res)));
  const recovering = recoverRemovals({ journal: m.journal, removal: m.recovery, gitRemovalDone: async () => true, mutex, transact: m.transact, audit: { append: (e) => m.log.append(e) } }, new AbortController().signal);
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(m.journal.getWorkspace(m.workspace)?.state, "REMOVING", "not before the holder ends");
  m.journal.transitionWorkspace(m.workspace, "REMOVED"); // moved by the holder
  release();
  await held;
  assert.deepEqual(await recovering, { recovered: [], left: [], failed: [] }, "re-read under the mutex: nothing to do");
  assert.equal(m.journal.discardReads.list(m.workspace).items.length, 1, "nothing erased");
});

test("recovery stops at an abort between workspaces: the next one is not touched, not even asked about", { skip }, async () => {
  const r = await removalRig();
  r.removing();
  const second = r.journal.createWorkspace({ projectId: "p1", branch: "axis/second", baseRef: "HEAD", baseSha: "c".repeat(40), createdBy: "user" }).value.id;
  r.journal.transitionWorkspace(second, "READY");
  r.journal.transitionWorkspace(second, "REMOVING");
  const ac = new AbortController();
  const asked: string[] = [];
  // The host stops while the first workspace is being checked.
  const proof = async (ws: { id: string }): Promise<boolean> => (asked.push(ws.id), ac.abort(), false);
  // Recovery takes the REMOVING workspaces in the journal's own order: the first of them is asked, the next never.
  const [first, next] = r.journal.listWorkspaces().filter((w) => w.state === "REMOVING").map((w) => w.id);
  assert.ok(first !== undefined && next !== undefined);
  const report = await recoverRemovals({ journal: r.journal, removal: r.recovery, gitRemovalDone: proof as never, mutex: new ProjectMutex(), transact: r.transact, audit: { append: (e) => r.log.append(e) } }, ac.signal);
  assert.deepEqual(asked, [first], "the next workspace was never asked about");
  assert.deepEqual(report, { recovered: [], left: [first], failed: [] });
  assert.deepEqual([r.journal.getWorkspace(r.workspace)?.state, r.journal.getWorkspace(second)?.state], ["REMOVING", "REMOVING"]);
});
