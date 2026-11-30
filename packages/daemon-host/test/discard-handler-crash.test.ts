// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The handler-level crash matrix (DC-4e, docs/design/discard-hunks.md section 5): a daemon killed at each point of one
// discard, then restarted twice. Each time the file is exactly the original or exactly the plan, the journal says which
// (or honestly that it cannot tell), no blob is orphaned, a leftover temporary file is swept, and every audit row exists
// exactly once. Linux only.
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
const CHILD = fileURLToPath(new URL("./discard-handler-crash-child.js", import.meta.url));
const TEN = Array.from({ length: 20 }, (_, i) => `l${i + 1}\n`).join("");
const EDITED = TEN.replace("l2\n", "L2\n");
const LATER = Date.now() + 3_600_000; // the restart's clock for the sweep's grace

type Expect = { readonly file: "edited" | "plan"; readonly op: "none" | { readonly state: string; readonly file: string; readonly consistentWith?: string } };
const MATRIX: ReadonlyArray<[string, Expect]> = [
  ["intent", { file: "edited", op: "none" }],
  ["first-mark", { file: "edited", op: { state: "reconciled", file: "not_applied" } }],
  // A file left `replacing` is settled `uncertain`, consistent with what is observed: here the original bytes.
  ["temp-write", { file: "edited", op: { state: "reconciled", file: "uncertain", consistentWith: "before" } }],
  ["before-rename", { file: "edited", op: { state: "reconciled", file: "uncertain", consistentWith: "before" } }],
  ["after-rename", { file: "plan", op: { state: "reconciled", file: "uncertain", consistentWith: "after" } }],
  ["before-finish", { file: "plan", op: { state: "reconciled", file: "written" } }],
];

for (const [point, expect] of MATRIX) {
  test(`killed at ${point}: restarted twice, the file and the journal agree and nothing is left`, { skip }, async () => {
    const spec0 = newHandlerWorld({ "a.txt": TEN });
    writeFileSync(join(spec0.wt, "a.txt"), EDITED);
    const first = await openHandlerRig(spec0);
    const spec = first.spec;
    await first.close();
    releaseLocks();
    const run = spawnSync(process.execPath, [CHILD, JSON.stringify(spec), point], { encoding: "utf8", timeout: 120_000 });
    assert.equal(run.signal, "SIGKILL", `${run.stdout}${run.stderr}`);
    assert.equal(run.stdout, "selected\n");
    for (const restart of [1, 2]) {
      const r = await openHandlerRig(spec, { fsNow: () => LATER });
      await r.settlement.start();
      const text = readFileSync(join(spec.wt, "a.txt"), "utf8");
      assert.equal(text, expect.file === "plan" ? TEN : EDITED, `restart ${restart}: the file`);
      const ops = r.journal.discardReads.list(r.workspaceId).items;
      if (expect.op === "none") assert.equal(ops.length, 0, "no operation");
      else {
        const d = r.journal.discardReads.detail(ops[0]?.operationId as string);
        assert.deepEqual([ops.length, d?.operation.state, d?.files[0]?.state, d?.files[0]?.consistentWith ?? undefined], [1, expect.op.state, expect.op.file, expect.op.consistentWith], `restart ${restart}: the journal`);
      }
      const blobs = readdirSync(join(spec.dir, "discard-backups")).filter((n) => n.endsWith(".blob"));
      assert.equal(blobs.length, expect.op === "none" ? 0 : 1, `restart ${restart}: no orphan blob`);
      assert.deepEqual(readdirSync(spec.wt).filter((n) => n.startsWith(".axis-swap-")), [], `restart ${restart}: no leftover`);
      const rows = r.rows().filter((x) => x.action === "worktree.discard_hunks").map((x) => x.payload["phase"]);
      assert.deepEqual(rows, expect.op === "none" ? [] : ["start", "reconciled"], `restart ${restart}: each row once`);
      const reconciled = r.rows().find((x) => x.action === "worktree.discard_hunks" && x.payload["phase"] === "reconciled");
      if (reconciled !== undefined) assert.equal(reconciled.payload["sweptCount"], point === "temp-write" || point === "before-rename" ? 1 : 0, "the leftover swept and counted, once");
      await r.close();
      releaseLocks();
    }
  });
}
