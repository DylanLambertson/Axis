// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// scripts/mutation/run.mjs counts a mutant that does not parse as an ERROR, never as killed: a file that fails to load
// fails every test whatever the mutant meant, so a broken mutant must not look like a caught one.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const RUN = fileURLToPath(new URL("../../scripts/mutation/run.mjs", import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function runSet(mutants) {
  const dir = mkdtempSync(join(tmpdir(), "axis-mutation-runner-"));
  dirs.push(dir);
  writeFileSync(join(dir, "m.mjs"), "export const double = (n) => n * 2;\n");
  writeFileSync(join(dir, "m.test.mjs"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { double } from "./m.mjs";\ntest("double", () => assert.equal(double(2), 4));\n');
  writeFileSync(
    join(dir, "set.mjs"),
    `import { runMutants } from ${JSON.stringify(RUN)};\nrunMutants({ root: ${JSON.stringify(dir)}, files: { m: ${JSON.stringify(join(dir, "m.mjs"))} }, tests: { m: [${JSON.stringify(join(dir, "m.test.mjs"))}] }, mutants: ${JSON.stringify(mutants)} });\n`,
  );
  // Without this test runner's context, so the runner's own `node --test` reports for itself.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [join(dir, "set.mjs")], { encoding: "utf8", env });
}

test("a mutant that does not parse is an error, not a kill; a real mutant is killed", () => {
  const broken = runSet([["m", "unbalanced", "n * 2", "(n * 2"]]);
  assert.match(broken.stdout, /ERROR {3}unbalanced \(the mutant does not parse\)/);
  assert.match(broken.stdout, /0 killed, .* 1 errors/);
  assert.equal(broken.status, 1, "an error fails the run");
  const real = runSet([["m", "triple", "n * 2", "n * 3"]]);
  assert.match(real.stdout, /killed {2}triple/);
  assert.equal(real.status, 0);
});

test("a mutated file in another language is judged by its tests, not by node --check", () => {
  const dir = mkdtempSync(join(tmpdir(), "axis-mutation-runner-"));
  dirs.push(dir);
  writeFileSync(join(dir, "f.inc"), "static int f() { return 2; }\n");
  writeFileSync(join(dir, "f.test.mjs"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\ntest("text", () => assert.match(readFileSync(new URL("./f.inc", import.meta.url), "utf8"), /return 2;/));\n');
  writeFileSync(
    join(dir, "set.mjs"),
    `import { runMutants } from ${JSON.stringify(RUN)};\nrunMutants({ root: ${JSON.stringify(dir)}, files: { c: ${JSON.stringify(join(dir, "f.inc"))} }, tests: { c: [${JSON.stringify(join(dir, "f.test.mjs"))}] }, mutants: [["c", "another value", "return 2;", "return 3;"]] });\n`,
  );
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [join(dir, "set.mjs")], { encoding: "utf8", env });
  assert.match(r.stdout, /killed {2}another value/, r.stdout);
  assert.equal(r.status, 0);
});
