// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The removal's crash matrix (DC-4f, docs/design/discard-workspace-removal.md section 7): a daemon killed at each stage of
// the erase of a REMOVING workspace (git's removal done), then restarted twice through startup recovery. Each time the
// state is truthful, the workspace ends REMOVED with nothing left in the store or the journal, and every row exists once.
// Linux only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AuditLog } from "@axis/audit";
import { recoverRemovals } from "../src/discard/removal-recovery.js";
import { WORKTREE_PAYLOAD_ALLOWLIST } from "../src/worktrees/audit.js";
import { ProjectMutex } from "../src/worktrees/project-mutex.js";
import { releaseLocks } from "./backup-store-lock.js";
import { cleanup } from "./discard-core-rig.js";
import { removalRig } from "./discard-removal-rig.js";

const skip = process.platform === "linux" ? false : "the backup store needs Linux";
after(() => {
  releaseLocks();
  cleanup();
});
const CHILD = fileURLToPath(new URL("./discard-removal-crash-child.js", import.meta.url));

for (const point of ["before-erase", "after-intent", "after-blob", "in-prune"]) {
  test(`an erase killed ${point}: restarted twice, recovery finishes it once and truthfully`, { skip }, async () => {
    const first = await removalRig();
    const held = await first.discard("held bytes\n");
    await first.discard("", "b.txt");
    await first.discard("more held\n", "c.txt");
    first.removing();
    const { dir, workspace } = first;
    await first.store.close();
    first.db.close();
    releaseLocks();
    const run = spawnSync(process.execPath, [CHILD, dir, workspace, point], { encoding: "utf8", timeout: 120_000 });
    assert.equal(run.signal, "SIGKILL", `${run.stdout}${run.stderr}`);
    assert.equal(run.stdout, "ready\n");
    for (const restart of [1, 2]) {
      const r = await removalRig(dir, { workspace });
      const log = new AuditLog(r.db, { payloadAllowlist: WORKTREE_PAYLOAD_ALLOWLIST });
      const report = await recoverRemovals({ journal: r.journal, removal: r.removal, locate: async () => Promise.reject(new Error("gone")), mutex: new ProjectMutex(), transact: r.transact, audit: { append: (e) => log.append(e) } }, new AbortController().signal);
      assert.deepEqual(report.recovered, restart === 1 ? [workspace] : [], `restart ${restart}: recovered once`);
      assert.equal(r.journal.getWorkspace(workspace)?.state, "REMOVED", `restart ${restart}`);
      assert.deepEqual(r.journal.discardReads.list(workspace).items, [], `restart ${restart}: no history`);
      assert.deepEqual(readdirSync(join(dir, "discard-backups")).filter((n) => n.endsWith(".blob")), [], `restart ${restart}: no blob`);
      const starts = r.rows("worktree.release_backup").filter((p) => p["phase"] === "start").map((p) => p["operationId"]);
      const dones = r.rows("worktree.release_backup").filter((p) => p["phase"] === "done").map((p) => p["operationId"]);
      assert.equal(new Set(starts).size, starts.length, `restart ${restart}: each start once`);
      assert.equal(new Set(dones).size, dones.length, `restart ${restart}: each done once`);
      assert.deepEqual([...dones].sort(), [...starts].sort(), `restart ${restart}: every started release finished`);
      assert.ok(starts.includes(held), "the operation that held bytes has its rows");
      assert.equal(r.rows("worktree.remove").length, 1, `restart ${restart}: one remove row`);
      await r.store.close();
      r.db.close();
      releaseLocks();
    }
  });
}
