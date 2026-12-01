// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `remove` erases the workspace's discard backups (DC-4f, docs/design/discard-workspace-removal.md), through the real daemon,
// gate, challenge manager, git and the discard pieces over the same journal: after git's removal, with the count shown in
// the native dialog and bound into the confirmation, stopping at its budget with a closed answer that a fresh confirmation
// resumes. Linux only (the backup store).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  // list shows the stopped removal as REMOVING (not as FINALISED, not dropped).
  const listed = (await user.call(WT, "list", { projectId: String(r.journal.getWorkspace(id)?.projectId) })).result as { worktrees: Array<{ id?: string; state?: string }> };
  assert.equal(listed.worktrees.find((w) => w.id === id)?.state, "REMOVING", "listed as a removal in progress");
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
  assert.equal(other.error?.code, "E_POLICY_DENIED", "request_mismatch: the arguments are bound");
  assert.equal(r.journal.getWorkspace(a.id)?.state, "FINALISED");
  // (b) A challenge for workspace A never spends on workspace B.
  const j = await challenge(r, user, { id: a.id });
  await approve(r, user, j);
  assert.equal((await retry(user, b.id, j.c.challengeId, newKey())).error?.code, "E_POLICY_DENIED", "another workspace's target and request");
  assert.equal(r.journal.getWorkspace(b.id)?.state, "FINALISED");
  // (d) The digest changes when only the bytes change, with the same count.
  const F = "FINALISED";
  assert.notEqual(removeDigest(a.id, F, "f".repeat(64), 1, 5), removeDigest(a.id, F, "f".repeat(64), 1, 6));
  assert.notEqual(removeDigest(a.id, F, "f".repeat(64), 1, 5), removeDigest(a.id, F, "f".repeat(64), 2, 5));
  assert.notEqual(removeDigest(a.id, "REMOVING", "removing", 1, 5), removeDigest(a.id, "REMOVING", "f".repeat(64), 1, 5));
  assert.notEqual(removeDigest(a.id, "REMOVING", "removing", 1, 5), removeDigest(b.id, "REMOVING", "removing", 1, 5));
  assert.notEqual(removeDigest(a.id, F, "f".repeat(64), 1, 5), removeDigest(a.id, "REMOVING", "f".repeat(64), 1, 5), "the state");
});

/** The workspace's `.git` file made unreadable (its worktree still on disk), as a broken link or a half-mounted volume. */
function breakGitFile(r: Rig, id: string): () => void {
  const wt = String(r.journal.getWorkspace(id)?.worktreePath);
  const file = path.join(wt, ".git");
  const before = readFileSync(file, "utf8");
  writeFileSync(file, "gitdir: /nonexistent\n");
  return () => writeFileSync(file, before);
}

test("a REMOVING workspace whose worktree cannot be located but is still on disk is never taken as removed (remove and recovery)", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id } = await withBackups(r, user, ["one\n", "two\n"]);
  const wt = String(r.journal.getWorkspace(id)?.worktreePath);
  r.journal.transitionWorkspace(id, "REMOVING"); // a crash between REMOVING and git's removal
  const fix = breakGitFile(r, id);
  // The resumed remove is refused (needs attention) before anything is issued: git's removal is never skipped.
  const asked = await user.call(WT, "remove", { id }, newKey());
  assert.equal(asked.error?.details?.["reason"], "needs_attention");
  assert.equal(existsSync(wt), true);
  assert.equal(blobs(r).length, 2, "nothing erased");
  // Startup recovery with the real proof leaves it, erasing nothing.
  const { recoverRemovals } = await import("../src/discard/removal-recovery.js");
  const { gitRemovalDone } = await import("../src/worktrees/removal-proof.js");
  const { createRemovalRecovery } = await import("../src/discard/removal.js");
  const d = r.discard as NonNullable<Rig["discard"]>;
  const recovery = createRemovalRecovery({ journal: r.journal, settlement: d.settlement, release: d.release, running: d.running });
  const report = await recoverRemovals({ journal: r.journal, removal: recovery, gitRemovalDone: (ws) => gitRemovalDone({ journal: r.journal, manager: r.manager }, ws), mutex: r.binding.mutex, transact: (fn) => fn(), audit: { append: () => undefined } }, new AbortController().signal);
  assert.deepEqual(report, { recovered: [], left: [id], failed: [] });
  assert.equal(r.journal.getWorkspace(id)?.state, "REMOVING");
  assert.equal(blobs(r).length, 2);
  // Readable again: the next remove does git's removal itself, then erases.
  fix();
  const again = await challenge(r, user, { id });
  await approve(r, user, again);
  assert.deepEqual((await retry(user, id, again.c.challengeId, again.key)).result, { id, state: "CLEANED" });
  assert.equal(existsSync(wt), false);
  assert.deepEqual(blobs(r), []);
});

test("once the erase has started a failure never sends the workspace back to FINALISED; the next remove finishes it", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id } = await withBackups(r, user, ["one\n"]);
  const d = r.discard as NonNullable<Rig["discard"]>;
  d.knobs.eraseThrowsAfter = true;
  const i = await challenge(r, user, { id });
  await approve(r, user, i);
  assert.equal((await retry(user, id, i.c.challengeId, i.key)).ok, false);
  assert.equal(r.journal.getWorkspace(id)?.state, "REMOVING", "never FINALISED with its backups erased");
  d.knobs.eraseThrowsAfter = false;
  const again = await challenge(r, user, { id });
  await approve(r, user, again);
  assert.deepEqual((await retry(user, id, again.c.challengeId, again.key)).result, { id, state: "CLEANED" });
});

test("git's removal refused: FINALISED, every backup and the history intact (the erase never ran first)", { skip }, async (t) => {
  const { r, user } = await setup(t, { discard: {}, testSeams: { wrapManager: (m) => ({ ...m, remove: async () => Promise.reject(Object.assign(new Error("refused"), { code: "E_CONFLICT" })) }) } });
  const { id, ops } = await withBackups(r, user, ["one\n", "two\n"]);
  const i = await challenge(r, user, { id });
  await approve(r, user, i);
  assert.equal((await retry(user, id, i.c.challengeId, i.key)).ok, false);
  assert.equal(r.journal.getWorkspace(id)?.state, "FINALISED");
  assert.equal(blobs(r).length, 2, "every backup kept");
  assert.deepEqual(r.journal.discardReads.list(id).items.map((o) => o.operationId).sort(), [...ops].sort(), "the history kept");
});

test("the confirmation is bound to the workspace's state: one given while FINALISED cannot spend once it is REMOVING", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id } = await withBackups(r, user, ["one\n"]);
  const i = await challenge(r, user, { id });
  await approve(r, user, i);
  r.journal.transitionWorkspace(id, "REMOVING"); // REMOVING with the worktree intact (a crash before git)
  const res = await retry(user, id, i.c.challengeId, i.key);
  assert.equal(res.error?.code, "E_CONFLICT", "content changed: the state is in the digest");
  assert.equal(blobs(r).length, 1);
});

test("a stopped removal's confirmation covers its counts: a backup released meanwhile burns it", { skip }, async (t) => {
  const { r, user } = await setup(t, { discard: { budgetMs: 0 } });
  const { id, ops } = await withBackups(r, user, ["one\n", "two\n"]);
  const i = await challenge(r, user, { id });
  await approve(r, user, i);
  assert.equal((await retry(user, id, i.c.challengeId, i.key)).result?.["state"], "REMOVING");
  const again = await challenge(r, user, { id });
  await approve(r, user, again);
  await (r.discard as NonNullable<Rig["discard"]>).release.releaseBackup(ops[0] as string, { consume: () => true });
  const res = await retry(user, id, again.c.challengeId, again.key);
  assert.equal(res.error?.code, "E_CONFLICT", "the in-progress digest has the counts");
});

const svcCtx = { caller: { actor: "user", connectionId: "c", windowId: "w" }, signal: new AbortController().signal };

test("the proof: absent (ENOENT only) and not listed by path, branch or managed id; anything else is not removed", { skip }, async (t) => {
  const { gitRemovalDone } = await import("../src/worktrees/removal-proof.js");
  const { r } = await setup(t);
  const gone = path.join(r.tmp, "never-there");
  const ws = { id: "ws-1", projectId: "p", worktreePath: gone, branch: "axis/one" };
  const journal = { getProject: () => ({ path: r.repo }) } as never;
  const entry = (o: Partial<{ path: string; branch: string | null; id: string | null }>) => ({ path: path.join(r.tmp, "elsewhere"), head: null, branch: null, locked: false, prunable: false, isMain: false, bare: false, managed: o.id != null, external: false, id: null, ...o });
  const lists = (...entries: ReturnType<typeof entry>[]) => ({ list: async () => entries }) as never;
  const done = (manager: never, w: Partial<typeof ws> = {}) => gitRemovalDone({ journal, manager }, { ...ws, ...w });
  assert.equal(await done(lists(), { worktreePath: r.tmp }), false, "the path exists");
  const file = path.join(r.tmp, "a-file");
  writeFileSync(file, "x");
  assert.equal(await done(lists(), { worktreePath: path.join(file, "below") }), false, "lstat fails with ENOTDIR, not ENOENT: not absence");
  assert.equal(await done(lists(entry({ path: gone }))), false, "listed at the recorded path (prunable or not)");
  assert.equal(await done(lists(entry({ path: gone.toUpperCase() }))), false, "listed at a case-only different spelling");
  assert.equal(await done(lists(entry({ path: gone.normalize("NFD") }))), false, "listed at a decomposed spelling");
  assert.equal(await done(lists(entry({ branch: "refs/heads/axis/one" }))), false, "moved: listed elsewhere on its branch");
  assert.equal(await done(lists(entry({ id: "ws-1" }))), false, "moved: listed elsewhere with its managed id");
  assert.equal(await done({ list: async () => Promise.reject(new Error("git failed")) } as never), false, "git cannot answer");
  assert.equal(await done(lists(entry({ branch: "refs/heads/axis/other", id: "ws-2" }))), true, "absent and not listed: done");
  // An admin directory still holding this workspace's metadata (a detached worktree moved anywhere): not done.
  const common = path.join(r.tmp, "common");
  const admin = (name: string, body: string | null): void => {
    mkdirSync(path.join(common, "worktrees", name), { recursive: true });
    if (body !== null) writeFileSync(path.join(common, "worktrees", name, "axis-workspace.json"), body);
  };
  const viaCommon = { getProject: () => ({ path: r.repo, commonDir: common }) } as never;
  const doneIn = (): Promise<boolean> => gitRemovalDone({ journal: viaCommon, manager: lists() }, ws);
  assert.equal(await doneIn(), true, "no worktrees directory at all: nothing held");
  admin("plain", null);
  admin("other", JSON.stringify({ id: "ws-2" }));
  assert.equal(await doneIn(), true, "admin directories of other worktrees only");
  admin("moved", JSON.stringify({ id: "ws-1" }));
  assert.equal(await doneIn(), false, "this workspace's admin directory is still there");
  rmSync(path.join(common, "worktrees", "moved"), { recursive: true });
  admin("odd", "not json");
  assert.equal(await doneIn(), false, "an admin file that cannot be parsed: fail closed");
});
test("remove itself (not only its hook) never skips git's removal without the proof", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id } = await withBackups(r, user, ["one\n"]);
  r.journal.transitionWorkspace(id, "REMOVING");
  const fix = breakGitFile(r, id);
  await assert.rejects(r.binding.service.remove({ id }, svcCtx as never), (e: unknown) => (e as { details?: Record<string, unknown> }).details?.["reason"] === "needs_attention");
  fix();
  assert.equal(blobs(r).length, 1, "nothing erased");
  assert.equal(r.journal.getWorkspace(id)?.state, "REMOVING");
});

test("a failure after the erase started never goes back to FINALISED, even with the worktree still in place", { skip }, async (t) => {
  // A git removal that answers done but leaves the directory (so the catch finds it in place), then an erase that throws.
  const { r, user } = await setup(t, { discard: {}, testSeams: { wrapManager: (m) => ({ ...m, remove: async () => ({ branchDeleted: false, backupRef: null, branchBackupRef: null, skippedLarge: [], ignored: [], skippedUnsupported: [] }) as never }) } });
  const { id } = await withBackups(r, user, ["one\n"]);
  (r.discard as NonNullable<Rig["discard"]>).knobs.eraseThrowsAfter = true;
  await assert.rejects(r.binding.service.remove({ id }, svcCtx as never));
  assert.equal(existsSync(String(r.journal.getWorkspace(id)?.worktreePath)), true, "the directory is still there");
  assert.equal(r.journal.getWorkspace(id)?.state, "REMOVING", "never FINALISED once the erase started");
});

test("the discard store not ready: remove is refused before any confirmation is asked, starting or failed, and runs once ready", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id } = await withBackups(r, user, ["one\n"]);
  const knobs = (r.discard as NonNullable<Rig["discard"]>).knobs;
  const reasonOf = (x: { error?: { code?: string; details?: Record<string, unknown> } }): string => `${x.error?.code}:${String(x.error?.details?.["reason"])}`;
  for (const [state, reason] of [["starting", "discard_starting"], ["failed", "discard_store_unavailable"]] as const) {
    knobs.readiness = state;
    const before = r.nativeConfirms().length;
    assert.equal(reasonOf(await user.call(WT, "remove", { id }, newKey())), `E_UNAVAILABLE:${reason}`, state);
    assert.equal(r.nativeConfirms().length, before, `${state}: no confirmation asked`);
    // remove itself (past its hook) refuses the same way, before git's removal.
    await assert.rejects(r.binding.service.remove({ id }, svcCtx as never), (e: unknown) => (e as { details?: Record<string, unknown> }).details?.["reason"] === reason);
    assert.equal(r.journal.getWorkspace(id)?.state, "FINALISED", `${state}: nothing changed`);
    assert.equal(existsSync(String(r.journal.getWorkspace(id)?.worktreePath)), true, `${state}: the worktree is in place`);
    assert.equal(blobs(r).length, 1, `${state}: the backup kept`);
  }
  knobs.readiness = "ready";
  const i = await challenge(r, user, { id });
  await approve(r, user, i);
  assert.deepEqual((await retry(user, id, i.c.challengeId, i.key)).result, { id, state: "CLEANED" });
  assert.deepEqual(blobs(r), []);
});

test("a REMOVING workspace whose DETACHED worktree was MOVED out of the root (git worktree move) is refused, nothing erased: git still lists it", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id } = await withBackups(r, user, ["one\n"]);
  const from = String(r.journal.getWorkspace(id)?.worktreePath);
  const to = path.join(r.tmp, "moved-away");
  execFileSync("git", ["-C", from, "checkout", "--quiet", "--detach"]); // no branch to match: only the admin directory can tell
  execFileSync("git", ["-C", r.repo, "worktree", "move", "-f", "-f", from, to]); // Axis locks its worktrees: a user forces the move
  r.journal.transitionWorkspace(id, "REMOVING");
  await assert.rejects(r.binding.service.remove({ id }, svcCtx as never), (e: unknown) => (e as { details?: Record<string, unknown> }).details?.["reason"] === "needs_attention");
  const before = r.nativeConfirms().length;
  const refused = await user.call(WT, "remove", { id }, newKey());
  assert.equal(refused.error?.details?.["reason"], "needs_attention", JSON.stringify(refused.error));
  assert.equal(r.nativeConfirms().length, before, "no confirmation asked");
  assert.deepEqual([r.journal.getWorkspace(id)?.state, blobs(r).length, existsSync(to)], ["REMOVING", 1, true], "still REMOVING, the backup kept, the moved worktree untouched");
});

test("a FINALISED workspace whose worktree was deleted by hand never goes through the proof: refused, nothing erased", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id } = await withBackups(r, user, ["one\n"]);
  rmSync(String(r.journal.getWorkspace(id)?.worktreePath), { recursive: true, force: true });
  await assert.rejects(r.binding.service.remove({ id }, svcCtx as never));
  const refused = await user.call(WT, "remove", { id }, newKey());
  assert.notEqual(refused.error, undefined, "refused");
  assert.notEqual(refused.error?.code, "E_APPROVAL_REQUIRED", "before any confirmation");
  assert.deepEqual([r.journal.getWorkspace(id)?.state, blobs(r).length], ["FINALISED", 1]);
});

test("remove's own row keeps released and pruned apart: one backup released earlier, so 1 released and 2 pruned", { skip }, async (t) => {
  const { r, user } = await setup(t);
  const { id, ops } = await withBackups(r, user, ["one\n", "two\n"]);
  await (r.discard as NonNullable<Rig["discard"]>).release.releaseBackup(ops[0] as string, { consume: () => true } as never);
  const i = await challenge(r, user, { id });
  await approve(r, user, i);
  assert.deepEqual((await retry(user, id, i.c.challengeId, i.key)).result, { id, state: "CLEANED" });
  assert.deepEqual(rows(r, "worktree.remove").map((p) => [p["releasedCount"], p["prunedCount"]]), [[1, 2]]);
});
