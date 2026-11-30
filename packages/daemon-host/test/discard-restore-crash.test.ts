// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The restore's crash matrix (DC-4f, docs/design/discard-hunks.md sections 5 and 10.2): a daemon killed at each point of a
// restore, then restarted twice. Each time the file is exactly the discarded or exactly the restored version, the restore
// is settled, the source's file is never left reserved, no temporary file is left, and every audit row exists once.
// Linux only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseLocks } from "./backup-store-lock.js";
import { newHandlerWorld, openHandlerRig } from "./discard-handler-rig.js";
import { skip } from "./files-admission-rig.js";

after(releaseLocks);
const CHILD = fileURLToPath(new URL("./discard-restore-crash-child.js", import.meta.url));
const TEN = Array.from({ length: 20 }, (_, i) => `l${i + 1}\n`).join("");
const EDITED = TEN.replace("l2\n", "L2\n");
const LATER = Date.now() + 3_600_000;

const MATRIX: ReadonlyArray<[string, "discarded" | "restored", boolean]> = [
  // [point, what the file holds after, whether a restore operation exists]
  ["intent", "discarded", false],
  ["first-mark", "discarded", true],
  ["temp-write", "discarded", true],
  ["before-rename", "discarded", true],
  ["after-rename", "restored", true],
  ["before-finish", "restored", true],
];

for (const [point, holds, restoreExists] of MATRIX) {
  test(`a restore killed at ${point}: restarted twice, the file, the source and the restore agree`, { skip }, async () => {
    const spec0 = newHandlerWorld({ "a.txt": TEN });
    writeFileSync(join(spec0.wt, "a.txt"), EDITED);
    const first = await openHandlerRig(spec0);
    await first.settlement.start();
    const discarded = (await first.discard([await first.select("a.txt", [0])])) as { operationId: string };
    const spec = first.spec;
    await first.close();
    releaseLocks();
    const run = spawnSync(process.execPath, [CHILD, JSON.stringify(spec), discarded.operationId, point], { encoding: "utf8", timeout: 120_000 });
    assert.equal(run.signal, "SIGKILL", `${run.stdout}${run.stderr}`);
    assert.equal(run.stdout, "ready\n");
    for (const restart of [1, 2]) {
      const r = await openHandlerRig(spec, { fsNow: () => LATER });
      await r.settlement.start();
      assert.equal(readFileSync(join(spec.wt, "a.txt"), "utf8"), holds === "restored" ? EDITED : TEN, `restart ${restart}: the file`);
      const restores = r.journal.discardReads.list(r.workspaceId).items.filter((o) => o.kind === "restore");
      assert.equal(restores.length, restoreExists ? 1 : 0, `restart ${restart}: the restore`);
      if (restoreExists) assert.equal(r.journal.discardReads.detail(restores[0]?.operationId as string)?.operation.state, "reconciled");
      const source = r.journal.discardReads.detail(discarded.operationId);
      assert.notEqual(source?.files[0]?.state, "reserved", `restart ${restart}: the source's file is released from the restore`);
      assert.equal(r.journal.discardReads.unresolvedIn(r.workspaceId), undefined, `restart ${restart}: nothing open`);
      assert.deepEqual(readdirSync(spec.wt).filter((n) => n.startsWith(".axis-swap-")), [], `restart ${restart}: no leftover`);
      const rows = r.rows().filter((x) => x.action === "worktree.restore_backup").map((x) => x.payload["phase"]);
      assert.deepEqual(rows, restoreExists ? ["start", "reconciled"] : [], `restart ${restart}: each row once`);
      await r.close();
      releaseLocks();
    }
  });
}
