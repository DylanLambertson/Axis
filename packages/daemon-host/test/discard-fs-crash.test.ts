// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The file-level kill matrix (DC-4e, docs/design/discard-hunks.md section 5): a process killed while the temporary file is
// written, after it is durable and before the rename, and after the rename. Each time the file holds exactly the original
// or exactly the plan, observe says which, and the sweep removes a leftover temporary file on the first restart and finds
// nothing on the second.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contentDigest } from "../src/bindings/files-fs.js";
import { createObserve, SWEEP_GRACE_MS, sweepTemps } from "../src/bindings/discard-fs-observe.js";
import { discardWorld, skip } from "./discard-fs-rig.js";

const CHILD = fileURLToPath(new URL("./discard-fs-crash-child.js", import.meta.url));
const ORIGINAL = "the original text\n";
const PLAN = "the planned text\n";

for (const [point, expected, leftover] of [
  ["temp-write", ORIGINAL, true],
  ["before-rename", ORIGINAL, true],
  ["after-rename", PLAN, false],
] as const) {
  test(`killed at ${point}: the file is exactly the ${expected === PLAN ? "plan" : "original"}, and a leftover is swept once`, { skip }, async () => {
    const w = discardWorld();
    writeFileSync(join(w.wt, "f.txt"), ORIGINAL);
    const spec = JSON.stringify({ project: w.projects.get("p"), wt: w.wt, path: "f.txt", plan: PLAN });
    const r = spawnSync(process.execPath, [CHILD, spec, point], { encoding: "utf8", timeout: 60_000 });
    assert.equal(r.signal, "SIGKILL", `${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, "intake\n", "killed during the replace, after intake");
    assert.equal(readFileSync(join(w.wt, "f.txt"), "utf8"), expected, "exactly one of the two contents");
    const temps = (): string[] => readdirSync(w.wt).filter((n) => n.startsWith(".axis-swap-"));
    assert.equal(temps().length, leftover ? 1 : 0, "a temporary file is left only when the kill came before the rename");
    const later = Date.now() + 10 * SWEEP_GRACE_MS;
    for (const restart of [1, 2]) {
      const d = w.make({ now: () => later });
      assert.equal(await createObserve(d)("w", "f.txt", w.signal), contentDigest(Buffer.from(expected)), `restart ${restart}: observed`);
      assert.equal(await sweepTemps(d, "w", ["f.txt"], w.signal), restart === 1 && leftover ? 1 : 0, `restart ${restart}: swept`);
      assert.deepEqual(temps(), []);
      assert.equal(readFileSync(join(w.wt, "f.txt"), "utf8"), expected);
    }
  });
}
