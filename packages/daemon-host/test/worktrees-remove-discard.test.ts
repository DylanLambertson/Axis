// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `remove` erases the workspace's discard backups (DC-4f, docs/design/discard-workspace-removal.md), through the real daemon,
// gate, challenge manager, git and the discard pieces over the same journal: after git's removal, with the count shown in
// the native dialog and bound into the confirmation, stopping at its budget with a closed answer that a fresh confirmation
// resumes. Linux only (the backup store).
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { after, test, type TestContext } from "node:test";
import { removeDigest } from "../src/worktrees/hooks.js";
import { releaseLocks } from "./backup-store-lock.js";
import { challengeOf, newKey, type Client, type Msg } from "./approvals-rig.js";
import { approve4, waitFor } from "./approvals-helpers.js";
import { createWs as createWsRaw, finaliseApproved, gitSkipReason, worktreesRig, type Rig, type RigOptions } from "./worktrees-rig.js";

after(releaseLocks);
const skip = gitSkipReason() ?? (process.platform === "linux" ? false : "the backup store needs Linux");
const WT = "axis.worktrees";

async function setup(t: TestContext, options: RigOptions = { discard: {} }): Promise<{ r: Rig; user: Client }> {
  const r = await worktreesRig(options);
  t.after(() => r.cleanup());
  return { r, user: await r.connect() };
}
const createWs = (user: Client, name?: string) => createWsRaw(user, (_m, x) => (assert.equal(x.ok, true, JSON.stringify(x.error)), x), name);
/** A workspace with discards of `contents` (one operation each), then finalised. */
async function withBackups(r: Rig, user: Client, contents: string[], name = "Gone"): Promise<{ id: string; ops: string[] }> {
  const { id } = await createWs(user, name);
  const ops: string[] = [];
  for (const c of contents) ops.push(await (r.discard as NonNullable<Rig["discard"]>).discard(id, { "a.txt": c }));
  assert.equal((await finaliseApproved(r, user, id, "archived")).ok, true);
  return { id, ops };
}
async function challenge(r: Rig, user: Client, payload: Record<string, unknown>, key = newKey()) {
  const before = r.nativeConfirms().length;
  const first = await user.call(WT, "remove", payload, key);
  assert.equal(first.error?.code, "E_APPROVAL_REQUIRED", JSON.stringify(first.error));
  const c = challengeOf(first);
  await waitFor(() => r.nativeConfirms().length > before);
  const sent = r.nativeConfirms().at(-1) as Record<string, unknown>;
  return { c, key, proof: String(sent["proof"]), sent };
}
const approve = (r: Rig, user: Client, i: Awaited<ReturnType<typeof challenge>>) => approve4(r as never, user, { challenge: i.c, proof: i.proof, key: i.key, sent: i.sent, first: {} as Msg });
const retry = (user: Client, id: string, ref: string, key: string, over: Record<string, unknown> = {}): Promise<Msg> => user.call(WT, "remove", { id, approval: { challengeId: ref }, ...over }, key);
const rows = (r: Rig, action: string): Array<Record<string, unknown>> =>
  (r.db.prepare("SELECT payload FROM audit_events WHERE action = ? ORDER BY seq").all(action) as Array<{ payload: string }>).map((x) => JSON.parse(x.payload) as Record<string, unknown>);
const blobs = (r: Rig): string[] => readdirSync(path.join(r.tmp, "discard-backups")).filter((n) => n.endsWith(".blob"));

test("remove erases every discard backup AFTER git's removal: the bytes operation's rows once, the counts on the remove row, nothing left", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id, ops } = await withBackups(r, user, ["held bytes\n", "", ""]);
  assert.equal(blobs(r).length, 3);
  const i = await challenge(r, user, { id });
  assert.match(String(i.sent["summary"]), /^axis\.worktrees\/1\.remove: 1 discard backups will be permanently erased \(11 bytes\)\. axis\/gone-[0-9a-f]{6}: 0 changed, 0 not backed up$/);
  await approve(r, user, i);
  const done = await retry(user, id, i.c.challengeId, i.key);
  assert.deepEqual(done.result, { id, state: "CLEANED" });
  assert.equal(r.journal.getWorkspace(id)?.state, "REMOVED");
  assert.deepEqual(rows(r, "worktree.release_backup").map((p) => [p["operationId"], p["phase"]]), [[ops[0], "start"], [ops[0], "done"]], "only the operation that held bytes");
  const remove = rows(r, "worktree.remove");
  assert.equal(remove.length, 1);
  assert.deepEqual([remove[0]?.["releasedCount"], remove[0]?.["prunedCount"]], [3, 3]);
  assert.deepEqual(r.journal.discardReads.list(id).items, [], "the history is pruned");
  assert.deepEqual(blobs(r), [], "no blob left");
  // A workspace with no discard history: the dialog line as it always was, and zero counts on the row.
  const plain = await withBackups(r, user, [], "Plain");
  const p = await challenge(r, user, { id: plain.id });
  assert.match(String(p.sent["summary"]), /^axis\.worktrees\/1\.remove: axis\/plain-[0-9a-f]{6}: 0 changed, 0 not backed up$/);
  await approve(r, user, p);
  assert.equal((await retry(user, plain.id, p.c.challengeId, p.key)).ok, true);
  assert.deepEqual([rows(r, "worktree.remove").at(-1)?.["releasedCount"], rows(r, "worktree.remove").at(-1)?.["prunedCount"]], [0, 0]);
});

test("a removal stopped at its budget answers REMOVING (not an error), and only a FRESH confirmation resumes it", { skip }, async (t) => {
  const { r, user } = await setup(t, { discard: { budgetMs: 0 } });
  const { id } = await withBackups(r, user, ["one\n", "two\n"]);
  const i = await challenge(r, user, { id });
  await approve(r, user, i);
  const stopped = await retry(user, id, i.c.challengeId, i.key);
  assert.deepEqual(stopped.result, { id, state: "REMOVING", reason: "removal_in_progress" }, "a closed answer, no backupRef");
  assert.equal(r.journal.getWorkspace(id)?.state, "REMOVING");
  assert.equal(existsSync(String(r.journal.getWorkspace(id)?.worktreePath)), false, "git's removal is done");
  assert.equal(blobs(r).length, 2, "nothing erased yet");
  // The old approval is spent; a new call needs its own confirmation, whose line says the removal is in progress.
  assert.equal((await retry(user, id, i.c.challengeId, newKey())).ok, false);
  const again = await challenge(r, user, { id });
  assert.match(String(again.sent["summary"]), /^axis\.worktrees\/1\.remove: Removal in progress: 2 discard backups will be permanently erased \(8 bytes\)\.$/);
  assert.notEqual(again.c.digest, i.c.digest, "a different confirmation than the first run's");
  // With room to finish, the resumed removal (its own confirmation) completes: CLEANED, REMOVED, nothing left.
  (r.discard as NonNullable<Rig["discard"]>).knobs.budgetMs = undefined;
  await approve(r, user, again);
  const finished = await retry(user, id, again.c.challengeId, again.key);
  assert.deepEqual(finished.result, { id, state: "CLEANED" });
  assert.equal(r.journal.getWorkspace(id)?.state, "REMOVED");
  assert.deepEqual(blobs(r), []);
  assert.deepEqual(rows(r, "worktree.remove").map((p) => [p["releasedCount"], p["prunedCount"]]), [[2, 2]]);
});

test("the counts are bound twice: a backup released after the confirmation burns it; counts that disagree at REMOVING refuse", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id, ops } = await withBackups(r, user, ["one\n", "two\n"]);
  const i = await challenge(r, user, { id });
  await approve(r, user, i);
  // A release of one backup (by its own path) between the confirmation and the execute: the digest no longer matches.
  await (r.discard as NonNullable<Rig["discard"]>).release.releaseBackup(ops[0] as string, { consume: () => true });
  const stale = await retry(user, id, i.c.challengeId, i.key);
  assert.equal(stale.ok, false);
  assert.equal(r.journal.getWorkspace(id)?.state, "FINALISED", "nothing changed");
  // The second line: what remove reads as the backups now disagrees with what the hook confirmed.
  r.discard!.knobs.countsDelta = 1;
  const j = await challenge(r, user, { id });
  await approve(r, user, j);
  const refused = await retry(user, id, j.c.challengeId, j.key);
  assert.equal(refused.error?.details?.["reason"], "backups_changed");
  assert.equal(r.journal.getWorkspace(id)?.state, "FINALISED", "REMOVING never written");
});

test("a removal is refused while a discard or restore of the workspace runs, before anything changes and before the approval is spent", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id } = await withBackups(r, user, ["held\n"]);
  const i = await challenge(r, user, { id });
  await approve(r, user, i);
  const leave = (r.discard as NonNullable<Rig["discard"]>).running.enter(id);
  const refused = await retry(user, id, i.c.challengeId, i.key);
  // Refused by the content hook, before the gate spends: no authorised row, and the same approval works once it ends.
  assert.equal(refused.error?.details?.["reason"], "operation_busy");
  assert.equal(r.journal.getWorkspace(id)?.state, "FINALISED", "REMOVING never written");
  assert.equal(blobs(r).length, 1);
  leave();
  const done = await retry(user, id, i.c.challengeId, newKey());
  assert.deepEqual(done.result, { id, state: "CLEANED" }, "the approval was not spent by the refusal");
  // Asking while it runs: refused before a challenge exists (no prompt).
  const other = await withBackups(r, user, ["held\n"], "Other");
  const busy = (r.discard as NonNullable<Rig["discard"]>).running.enter(other.id);
  const first = await user.call(WT, "remove", { id: other.id }, newKey());
  busy();
  assert.equal(first.error?.details?.["reason"], "operation_busy");
});

test("the confirmation binds the arguments, the workspace and the counts (bytes included)", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const a = await withBackups(r, user, ["held\n"], "Alpha");
  const b = await withBackups(r, user, ["held\n"], "Bravo");
  // (a) A challenge for remove(deleteBranch: false) never authorises remove(deleteBranch: true).
  const i = await challenge(r, user, { id: a.id, deleteBranch: false });
  await approve(r, user, i);
  const other = await retry(user, a.id, i.c.challengeId, newKey(), { deleteBranch: true });
  assert.equal(other.ok, false);
  assert.equal(r.journal.getWorkspace(a.id)?.state, "FINALISED");
  // (b) A challenge for workspace A never spends on workspace B.
  const j = await challenge(r, user, { id: a.id });
  await approve(r, user, j);
  assert.equal((await retry(user, b.id, j.c.challengeId, newKey())).ok, false);
  assert.equal(r.journal.getWorkspace(b.id)?.state, "FINALISED");
  // (d) The digest changes when only the bytes change, with the same count.
  assert.notEqual(removeDigest(a.id, "f".repeat(64), 1, 5), removeDigest(a.id, "f".repeat(64), 1, 6));
  assert.notEqual(removeDigest(a.id, "f".repeat(64), 1, 5), removeDigest(a.id, "f".repeat(64), 2, 5));
  assert.notEqual(removeDigest(a.id, "removing", 1, 5), removeDigest(a.id, "f".repeat(64), 1, 5));
  assert.notEqual(removeDigest(a.id, "removing", 1, 5), removeDigest(b.id, "removing", 1, 5));
});
