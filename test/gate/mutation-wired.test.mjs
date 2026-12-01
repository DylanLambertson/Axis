// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Every mutation runner under scripts/mutation is a step of a CI job (in any workflow under .github/workflows). A set that
// CI does not run goes stale unnoticed (an anchor no longer in the file, a mutant that no longer parses) while its tests look
// proven. The exceptions are the shared runner (run.mjs), the smoke runners (*-smoke.mjs, which the smoke jobs call from
// apps/desktop), and LOCAL_ONLY below, where each entry says why CI cannot run it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { shardOf } from "../../scripts/mutation/run.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Runners CI does not run, each with its reason. Empty: every runner is wired. */
export const LOCAL_ONLY = Object.freeze({});

/** The runner names under scripts/mutation that no workflow step runs and LOCAL_ONLY does not excuse. A runner split into
 * shards (`"$PWD" --shard i/n`) is wired only when one count n is used and every shard 1..n is a step; each missing shard is
 * named (`name --shard i/n`). */
export function unwired(files, workflow, localOnly = LOCAL_ONLY) {
  const runs = [...workflow.matchAll(/^\s+run: node scripts\/mutation\/([a-z0-9-]+)\.mjs "\$PWD"(?: --shard ([1-9][0-9]*)\/([1-9][0-9]*))?$/gm)].map((m) => ({ name: m[1], i: m[2] === undefined ? undefined : Number(m[2]), n: m[3] === undefined ? undefined : Number(m[3]) }));
  const missing = (name) => {
    const own = runs.filter((r) => r.name === name);
    if (own.some((r) => r.i === undefined)) return [];
    if (own.length === 0) return [name];
    const counts = new Set(own.map((r) => r.n));
    if (counts.size !== 1) return [`${name} (shards of different counts)`];
    const [n] = counts;
    return Array.from({ length: n }, (_, k) => k + 1).filter((i) => !own.some((r) => r.i === i)).map((i) => `${name} --shard ${i}/${n}`);
  };
  return files
    .filter((f) => f.endsWith(".mjs") && f !== "run.mjs" && !f.endsWith("-smoke.mjs"))
    .map((f) => f.slice(0, -".mjs".length))
    .filter((n) => !Object.hasOwn(localOnly, n))
    .flatMap(missing)
    .sort();
}

test("every mutation runner is a step of a CI job", () => {
  const files = readdirSync(`${ROOT}scripts/mutation`);
  const dir = `${ROOT}.github/workflows`;
  const workflow = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => readFileSync(`${dir}/${f}`, "utf8")).join("\n");
  assert.deepEqual(unwired(files, workflow), [], "add each runner as a step of a mutation job (ci.yml or mutation.yml), or to LOCAL_ONLY with its reason");
  for (const [name, why] of Object.entries(LOCAL_ONLY)) assert.ok(typeof why === "string" && why.length > 20, `${name}: a reason`);
});

test("the check finds a runner no step runs, and counts only a real run step", () => {
  const files = ["run.mjs", "a.mjs", "b.mjs", "c-smoke.mjs", "notes.md"];
  const wf = ['      - name: A', '        run: node scripts/mutation/a.mjs "$PWD"', "        # node scripts/mutation/b.mjs is mentioned here only"].join("\n");
  assert.deepEqual(unwired(files, wf), ["b"], "a comment or mention is not a step");
  assert.deepEqual(unwired(files, wf, { b: "needs a device CI does not have" }), [], "an excused runner");
  assert.deepEqual(unwired(files, `${wf}\n        run: node scripts/mutation/b.mjs "$PWD"`), []);
});

test("a sharded runner is wired only when every shard of one count is a step", () => {
  const files = ["run.mjs", "a.mjs"];
  const step = (x) => `        run: node scripts/mutation/a.mjs "$PWD"${x}`;
  assert.deepEqual(unwired(files, [step(" --shard 1/3"), step(" --shard 2/3"), step(" --shard 3/3")].join("\n")), []);
  assert.deepEqual(unwired(files, [step(" --shard 1/3"), step(" --shard 3/3")].join("\n")), ["a --shard 2/3"], "a missing shard");
  assert.deepEqual(unwired(files, [step(" --shard 1/2"), step(" --shard 2/3"), step(" --shard 2/2")].join("\n")), ["a (shards of different counts)"]);
  assert.deepEqual(unwired(files, step(" --shard 1/1")), [], "one shard of one is the whole set");
  assert.deepEqual(unwired(files, [step(" --shard 1/3"), step("")].join("\n")), [], "an unsharded step runs the whole set");
  assert.deepEqual(unwired(files, [step(" --shard 0/2"), step(" --shard 1/2"), step(" --shard 2/2 --x")].join("\n")), ["a --shard 2/2"], "a malformed shard is no step");
});

test("a shard takes every n-th mutant from the i-th; the shards cover the list once; a bad option throws", () => {
  const list = Array.from({ length: 10 }, (_, k) => k);
  assert.deepEqual(shardOf(list, []), list);
  assert.deepEqual(shardOf(list, ["--shard", "1/3"]), [0, 3, 6, 9]);
  assert.deepEqual(shardOf(list, ["--shard", "2/3"]), [1, 4, 7]);
  assert.deepEqual(shardOf(list, ["--shard", "3/3"]), [2, 5, 8]);
  assert.deepEqual(shardOf(list, ["--shard", "1/1"]), list);
  for (const bad of [["--shard"], ["--shard", "0/3"], ["--shard", "4/3"], ["--shard", "1/0"], ["--shard", "a/3"], ["--shard", "1/3", "x"], ["--shards", "1/3"], ["1/3"]]) {
    assert.throws(() => shardOf(list, bad), /expected no option or --shard i\/n/, bad.join(" "));
  }
});
