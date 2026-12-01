// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule against its attack corpus (module-typed-attacks.json): every module source written to get a value
// that holds the daemon past the rules, each with the verdict the rule must give. A case is its files (a key is a path under
// the files module's src/, or `<repo>/...` for a file elsewhere, such as the package's tsconfig.json or the SDK's host.ts);
// it is refused when the typed rule or the syntax rules (module-rules.mjs) report anything, and a refused case lists in `why`
// exactly what they report, in order, so that a check the other checks back up still changes the outcome when it is lost. A symbolic link in src/ is the
// one case a text overlay cannot hold: module-typed-places.test.mjs builds it on disk.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkModuleTyped } from "../../scripts/lint/module-typed.mjs";
import { scanModuleDaemonPairs, scanModuleImports } from "../../scripts/lint/module-rules.mjs";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const SRC = join(REPO, "packages/module-files/src");
const H = 'import type { ModuleContext } from "@axis/shell-sdk";\n';

/** The stored corpus, plus the one case too large to store: a 50 000-line file whose last element sends a request. */
export const CORPUS = Object.freeze([
  ...JSON.parse(readFileSync(new URL("./module-typed-attacks.json", import.meta.url), "utf8")),
  { name: "huge-file", expect: "allowed", files: { "a.ts": `${H}export const f = (ctx: ModuleContext) => [\n${"  1,\n".repeat(50_000)}  ctx.daemon.request("axis.files/1", "list", {}),\n];\n` } },
]);

/** What the rules report for one case's files (the checkout's own path written `<repo>/`). */
export function verdictOf(files) {
  const overlay = new Map(Object.entries(files).map(([k, t]) => [k.startsWith("<repo>/") ? join(REPO, k.slice(7)) : join(SRC, k), t]));
  const out = [...checkModuleTyped(REPO, "module-files", overlay)];
  for (const [k, t] of Object.entries(files)) {
    if (k.startsWith("<repo>/") || t === null || !/\.[cm]?[jt]sx?$/.test(k)) continue;
    const f = `packages/module-files/src/${k}`;
    out.push(...scanModuleImports(f, t, "packages/module-files"), ...scanModuleDaemonPairs(f, t).violations);
  }
  return out.map((m) => m.split(REPO).join("<repo>/"));
}

/** Runs every `of`-th case starting at `at` (the corpus is split over test files, which node:test runs in parallel). */
export function runSlice(test, at, of) {
  const cases = CORPUS.filter((_, i) => i % of === at);
  test(`attack corpus ${at + 1} of ${of}: ${cases.length} cases, each with the verdict it must get`, () => {
    const wrong = [];
    for (const c of cases) {
      const got = verdictOf(c.files);
      const verdict = got.length > 0 ? "refused" : "allowed";
      if (verdict !== c.expect) wrong.push(`${c.name}: ${verdict}, want ${c.expect}${got.length > 0 ? ` (${got.slice(0, 3).join(" | ")})` : ""}`);
      else if (JSON.stringify(got) !== JSON.stringify(c.why ?? [])) wrong.push(`${c.name}: ${JSON.stringify(got)}, want ${JSON.stringify(c.why ?? [])}`);
    }
    assert.deepEqual(wrong, []);
  });
}

/** The corpus is well formed: unique names, a verdict each (with its violations when refused), a file at least, mostly refused. */
export function checkCorpus() {
  const names = CORPUS.map((c) => c.name);
  assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), [], "unique names");
  for (const c of CORPUS) {
    assert.ok(c.expect === "refused" || c.expect === "allowed", c.name);
    assert.ok(Object.keys(c.files).length > 0, c.name);
    assert.equal((c.why ?? []).length > 0, c.expect === "refused", `${c.name}: a refused case names its violations, an allowed one none`);
  }
  assert.ok(CORPUS.filter((c) => c.expect === "refused").length > 200, "the corpus is mostly attacks");
}
