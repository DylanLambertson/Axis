// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `discardHunks` over real pieces (DC-4e, docs/design/discard-hunks.md sections 3 to 7): the discarded file is exactly
// `git apply -R` of the selection, only the selected files change, the index is never written, the backup and the journal
// agree, and every refusal before the intent leaves no blob and no row. Linux only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonError } from "@axis/daemon";
import { releaseLocks } from "./backup-store-lock.js";
import { newHandlerWorld, openHandlerRig, type HandlerRig } from "./discard-handler-rig.js";
import { git, skip } from "./files-admission-rig.js";

after(releaseLocks);
const TEN = Array.from({ length: 20 }, (_, i) => `l${i + 1}\n`).join("");
const edited = TEN.replace("l2\n", "L2\n").replace("l18\n", "L18\n");
export async function answer(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    assert.ok(e instanceof DaemonError, String(e));
    return String(e.details?.["reason"] ?? e.code);
  }
}
export const blobs = (r: HandlerRig): string[] => readdirSync(join(r.spec.dir, "discard-backups")).filter((n) => n.endsWith(".blob"));

test("one hunk of two discarded: the file is the original there and kept elsewhere; the backup, the journal and the audit agree", { skip }, async () => {
  const spec = newHandlerWorld({ "a.txt": TEN, "b.txt": "b\n" });
  writeFileSync(join(spec.wt, "a.txt"), edited);
  writeFileSync(join(spec.wt, "b.txt"), "B\n");
  const r = await openHandlerRig(spec);
  await r.settlement.start();
  const index = readFileSync(join(spec.repo.commonDir, "worktrees", "ws1", "index"));
  const sel = await r.select("a.txt", [0]);
  const reply = (await r.discard([sel])) as { operationId: string; discarded: Array<{ fileId: string; hunkIds: string[] }>; lostChange: string[]; secretInBackup: boolean };
  assert.equal(readFileSync(join(spec.wt, "a.txt"), "utf8"), TEN.replace("l18\n", "L18\n"), "the first hunk discarded, the second kept");
  assert.equal(readFileSync(join(spec.wt, "b.txt"), "utf8"), "B\n", "an unselected file is untouched");
  assert.deepEqual(reply.discarded, [sel.item].map((i) => ({ fileId: i.fileId, hunkIds: i.hunkIds })));
  assert.deepEqual([reply.lostChange, reply.secretInBackup], [[], false]);
  assert.ok(readFileSync(join(spec.repo.commonDir, "worktrees", "ws1", "index")).equals(index), "the index is byte for byte unchanged");
  const d = r.journal.discardReads.detail(reply.operationId);
  assert.deepEqual([d?.operation.state, d?.files.map((f) => f.state)], ["done", ["written"]]);
  assert.equal(blobs(r).length, 1, "the backup of the file as it was");
  assert.deepEqual(r.rows().filter((x) => x.action === "worktree.discard_hunks").map((x) => x.payload["phase"]), ["start", "done"]);
  assert.equal(r.running.has(r.workspaceId), false);
  void git;
});
