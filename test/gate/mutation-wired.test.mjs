// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Every mutation runner under scripts/mutation is a step of a CI job (in any workflow under .github/workflows). A set that
// CI does not run goes stale unnoticed (an anchor no longer in the file, a mutant that no longer parses) while its tests look
// proven. The exceptions are the shared runner (run.mjs), the smoke runners (*-smoke.mjs, which the smoke jobs call from
// apps/desktop), and LOCAL_ONLY below, where each entry says why CI cannot run it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Runners CI does not run, each with its reason. Empty: every runner is wired. */
export const LOCAL_ONLY = Object.freeze({});

/** The runner names under scripts/mutation that no workflow step runs and LOCAL_ONLY does not excuse. */
export function unwired(files, workflow, localOnly = LOCAL_ONLY) {
  const steps = new Set([...workflow.matchAll(/^\s+run: node scripts\/mutation\/([a-z0-9-]+)\.mjs "\$PWD"$/gm)].map((m) => m[1]));
  return files
    .filter((f) => f.endsWith(".mjs") && f !== "run.mjs" && !f.endsWith("-smoke.mjs"))
    .map((f) => f.slice(0, -".mjs".length))
    .filter((n) => !steps.has(n) && !Object.hasOwn(localOnly, n))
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
