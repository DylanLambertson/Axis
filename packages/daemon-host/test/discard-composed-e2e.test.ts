// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The five discard methods end to end as the host composes them (DC-4f): `composeDiscard` over the worktrees rig's real
// git repository, served on its daemon with the real approvals and main's native confirmation through the control
// channel. Not ready, then a discard, its restore, the release of its backup (tier 4: the native line, the approval spent
// in the handler), the reads, and the audit rows each wrote; then the workspace's removal with its backups' line.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { protocolRegistry } from "@axis/daemon";
import { releaseLocks } from "./backup-store-lock.js";
import { challengeOf, newKey, type Client, type Msg } from "./approvals-rig.js";
import { approve4, waitFor } from "./approvals-helpers.js";
import { createWs as createWsRaw, finaliseApproved, gitSkipReason, worktreesRig, type Rig } from "./worktrees-rig.js";

after(releaseLocks);
const skip = gitSkipReason() ?? (process.platform === "linux" ? false : "the backup store needs Linux");
const WT = "axis.worktrees";
const createWs = (user: Client) => createWsRaw(user, (_m, x) => (assert.equal(x.ok, true, JSON.stringify(x.error)), x), "E2e");
const rows = (r: Rig, prefix: string): string[] =>
  (r.db.prepare("SELECT action, payload FROM audit_events WHERE action LIKE ? ORDER BY seq").all(`${prefix}%`) as Array<{ action: string; payload: string }>).map((x) => `${x.action}:${String((JSON.parse(x.payload) as Record<string, unknown>)["phase"] ?? "")}`);

async function tier4(r: Rig, user: Client, method: string, payload: Record<string, unknown>): Promise<{ answer: Msg; line: string }> {
  const key = newKey();
  const before = r.nativeConfirms().length;
  const first = await user.call(WT, method, payload, key);
  assert.equal(first.error?.code, "E_APPROVAL_REQUIRED", JSON.stringify(first.error));
  const c = challengeOf(first);
  await waitFor(() => r.nativeConfirms().length > before);
  const sent = r.nativeConfirms().at(-1) as Record<string, unknown>;
  await approve4(r as never, user, { challenge: c, proof: String(sent["proof"]), key, sent, first: {} as Msg });
  return { answer: await user.call(WT, method, { ...payload, approval: { challengeId: c.challengeId } }, key), line: String(sent["summary"]) };
}

test("composed: not ready, then discard, restore, release (tier 4, native line), the reads, and remove's backups line", { skip }, async (t) => {
  const r = await worktreesRig({ composed: true });
  t.after(() => r.cleanup());
  const served = r.composed as NonNullable<Rig["composed"]>;
  assert.equal(protocolRegistry.lookup(WT, 1, "releaseBackup")?.approvalSpend, "in-handler", "the served spec spends in the handler");
  const user = await r.connect();
  const { id } = await createWs(user);
  // Before the start finished: E_UNAVAILABLE on a read (nothing spent, nothing written).
  if ((await Promise.race([served.started, Promise.resolve("pending")])) === "pending") {
    assert.equal((await user.call(WT, "discardOperations", { id })).error?.code, "E_UNAVAILABLE");
  }
  assert.equal(await served.started, "ready");
  const file = path.join(String(r.journal.getWorkspace(id)?.worktreePath), "a.txt");
  writeFileSync(file, "alpha\nbeta\n");
  // The discard (tier 2, project trust): the hunk is gone from the work tree. First, with the project's 8 slots of the
  // host's files call limit held (by reads), the composed discard is refused E_BACKPRESSURE: it takes the SAME limit.
  const sel = await served.select(id, "a.txt", [0]);
  const held = Array.from({ length: 8 }, () => served.filesLimit.acquire(r.projectId));
  const busy = await user.call(WT, "discardHunks", { id, head: sel.head, selection: [sel.item] }, newKey());
  assert.equal(busy.error?.code, "E_BACKPRESSURE", JSON.stringify(busy.error));
  assert.equal(readFileSync(file, "utf8"), "alpha\nbeta\n", "nothing discarded");
  for (const free of held) free();
  const discarded = await user.call(WT, "discardHunks", { id, head: sel.head, selection: [sel.item] }, newKey());
  assert.equal(discarded.ok, true, JSON.stringify(discarded.error));
  const op = (discarded.result as { operationId: string }).operationId;
  assert.equal(readFileSync(file, "utf8"), "alpha\n");
  // The reads.
  const list = await user.call(WT, "discardOperations", { id });
  assert.deepEqual((list.result as { operations: Array<{ operationId: string }> }).operations.map((o) => o.operationId), [op]);
  assert.equal((await user.call(WT, "discardOperation", { id, operationId: op })).ok, true);
  // The restore: the change is back.
  const restored = await user.call(WT, "restoreBackup", { id, operationId: op, fileIds: [sel.item.fileId] }, newKey());
  assert.equal(restored.ok, true, JSON.stringify(restored.error));
  assert.equal(readFileSync(file, "utf8"), "alpha\nbeta\n");
  // The release (tier 4): main's native line counts the files and bytes, the approval is spent in the handler.
  const released = await tier4(r, user, "releaseBackup", { id, operationId: op });
  assert.equal(released.answer.ok, true, JSON.stringify(released.answer.error));
  assert.match(released.line, /^axis\.worktrees\/1\.releaseBackup: 1 files? of discard backup \(\d+ bytes\) will be permanently erased\.$/);
  assert.deepEqual(rows(r, "worktree.discard_hunks"), ["worktree.discard_hunks:start", "worktree.discard_hunks:done"]);
  assert.deepEqual(rows(r, "worktree.release_backup"), ["worktree.release_backup:start", "worktree.release_backup:done"]);
  // A second discard, kept: the removal's line counts the one backup left (the first was released), and the removal erases
  // it and prunes the whole history.
  writeFileSync(file, "alpha\ngamma\n");
  const sel2 = await served.select(id, "a.txt", [0]);
  assert.equal((await user.call(WT, "discardHunks", { id, head: sel2.head, selection: [sel2.item] }, newKey())).ok, true);
  assert.equal((await finaliseApproved(r, user, id, "archived")).ok, true);
  const removed = await tier4(r, user, "remove", { id });
  assert.match(removed.line, /^axis\.worktrees\/1\.remove: 1 discard backups will be permanently erased \(\d+ bytes\)\. axis\//);
  assert.deepEqual(removed.answer.result, { id, state: "CLEANED" });
  const removeRow = (r.db.prepare("SELECT payload FROM audit_events WHERE action = 'worktree.remove'").all() as Array<{ payload: string }>).map((x) => JSON.parse(x.payload) as Record<string, unknown>);
  assert.deepEqual(removeRow.map((p) => [p["releasedCount"], p["prunedCount"]]), [[1, 3]], "the backup left released; the history's three operations (discard, restore, discard) pruned");
  assert.equal(r.journal.getWorkspace(id)?.state, "REMOVED");
});
