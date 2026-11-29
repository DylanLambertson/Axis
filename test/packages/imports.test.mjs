// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Enforces the ADR 0005 D2 boundary on packages/*: what each package may import,
// and which dependencies its package.json may declare. The rules and their tables are in imports-rules.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { grantWriterProblems, grantWriterProgram } from "./plugin-grant-writer-rule.mjs";
import { importSpecifiers, unsafeForms } from "../../scripts/code-oss/stage-ast.mjs";

import { packagesDir, PROVIDERS_IMPORTERS, RENDERER_PACKAGES, sourceFiles, violation } from "./imports-rules.mjs";
import { manifestProblems } from "./package-json-rules.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const REACT_PIN = JSON.parse(readFileSync(join(repoRoot, "apps/desktop/package.json"), "utf8")).dependencies.react;

// Re-exported for the tests that have always imported them from here.
export { PROVIDERS_IMPORTERS, RENDERER_PACKAGES, sourceFiles, violation };

const packages = readdirSync(packagesDir).filter((n) => statSync(join(packagesDir, n)).isDirectory());

test("there is at least one package", () => assert.ok(packages.length > 0));

// PV-K2 K2-g3 (docs/design/plugin-grant-contract.md section 8.4): the plugin grant writer and construction rules, run with the
// type checker over every package's product source (`src/`, the same walk), so a second writer of grants fails the gate.
test("plugin grant writers: only the approved action mints and writes; the journal and the store are constructed where they are today", () => {
  const files = [];
  for (const pkg of packages) {
    const src = join(packagesDir, pkg, "src");
    try {
      if (!statSync(src).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const f of sourceFiles(src)) if (f.endsWith(".ts") && !f.endsWith(".d.ts")) files.push(f);
  }
  assert.ok(files.length > 100, "the walk found the product source");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  assert.deepEqual(grantWriterProblems(grantWriterProgram(files), root, (rel) => /^packages\/[^/]+\/src\//.test(rel)), []);
});

for (const pkg of packages) {
  test(`${pkg}: imports stay inside the allowlist (whole package)`, () => {
    const bad = [];
    const pkgDir = join(packagesDir, pkg);
    for (const file of sourceFiles(pkgDir)) {
      const source = readFileSync(file, "utf8");
      for (const spec of importSpecifiers(source, file)) {
        const why = violation(pkg, spec, file, pkgDir);
        if (why) bad.push(`${file}: ${spec} (${why})`);
      }
      for (const call of unsafeForms(source, file, { pkg, shipped: relative(pkgDir, file).split(sep)[0] === "src", pkgRel: relative(pkgDir, file).split(sep).join("/") })) bad.push(`${file}: ${call}`);
    }
    assert.deepEqual(bad, []);
  });

  test(`${pkg}: package.json declares only zod and @axis/* dependencies (a module: also react, as a pinned peer)`, () => {
    const json = JSON.parse(readFileSync(join(packagesDir, pkg, "package.json"), "utf8"));
    assert.equal(json.type, "module");
    assert.equal(json.private, true);
    assert.deepEqual(manifestProblems(pkg, json, REACT_PIN), []);
    if (json.dependencies?.zod !== undefined) assert.equal(json.dependencies.zod, "4.6.6");
  });
}

test("scanner: policy", () => {
  assert.equal(violation("protocol", "vs/base/common/event"), "only relative, zod, @axis/* and node:* imports are allowed");
  assert.equal(violation("protocol", "electron") !== null, true);
  assert.equal(violation("protocol", "node:fs") !== null, true);
  assert.equal(violation("worktrees", "node:fs"), null);
  assert.equal(violation("worktrees", "@axis/protocol"), null);
  assert.equal(violation("worktrees", "zod"), null);
  assert.equal(violation("worktrees", "fs") !== null, true);
});

test("scanner: relative imports must stay inside the package", () => {
  const dir = join(packagesDir, "protocol");
  const file = join(dir, "src", "a.ts");
  assert.equal(violation("protocol", "./b.js", file, dir), null);
  assert.notEqual(violation("protocol", "../test/x.js", file, dir), null, "src may not import test/");
  assert.notEqual(violation("protocol", "../testing/x.js", file, dir), null, "src may not import testing/");
  assert.notEqual(violation("protocol", "../contract/x.js", file, dir), null);
  assert.notEqual(violation("protocol", "../src/../testing/x.js", file, dir), null, "a detour through src does not hide it");
  assert.equal(violation("protocol", "../src/x.js", file, dir), null, "src may name itself");
  assert.equal(violation("protocol", "../src/x.js", join(dir, "test", "a.test.ts"), dir), null, "tests import src");
  assert.equal(violation("protocol", "../testing/x.js", join(dir, "test", "a.test.ts"), dir), null, "tests import testing/");
  assert.notEqual(violation("protocol", "../../worktrees/src/x.js", file, dir), null);
  assert.notEqual(violation("protocol", "../../../vendor/code-oss/x.js", file, dir), null);
  assert.notEqual(violation("protocol", "../../protocol-evil/x.js", file, dir), null);
});

test("scanner: walks the whole package except dist and node_modules", () => {
  const dir = join(packagesDir, "protocol");
  const files = [...sourceFiles(dir)].map((f) => relative(dir, f));
  assert.ok(files.some((f) => f.startsWith(`src${sep}`)));
  assert.ok(files.some((f) => f.startsWith(`test${sep}`)), "tests are scanned");
  assert.ok(files.every((f) => !f.startsWith(`dist${sep}`) && !f.startsWith(`node_modules${sep}`)));
});

test("scanner: node:* is banned in protocol src, allowed in its tests and test-support entry points", () => {
  const dir = join(packagesDir, "protocol");
  assert.notEqual(violation("protocol", "node:fs", join(dir, "src", "a.ts"), dir), null);
  assert.equal(violation("protocol", "node:test", join(dir, "test", "a.test.ts"), dir), null);
  assert.equal(violation("protocol", "node:test", join(dir, "contract", "index.ts"), dir), null);
  assert.notEqual(violation("protocol", "electron", join(dir, "contract", "index.ts"), dir), null, "the rest of the allowlist still applies");
  assert.notEqual(violation("protocol", "vs/base/common/event", join(dir, "test", "a.test.ts"), dir), null);
});

test("scanner: the renderer packages import only @axis/protocol and each other, and no node:* in src", () => {
  assert.deepEqual([...RENDERER_PACKAGES].sort(), ["shell-core", "shell-sdk", "ui", "ui-editor"]);
  for (const pkg of RENDERER_PACKAGES) {
    const dir = join(packagesDir, pkg);
    const src = join(dir, "src", "a.ts");
    for (const spec of ["@axis/protocol", "@axis/ui", "@axis/shell-core", "@axis/shell-sdk", "@axis/ui-editor", "zod"]) assert.equal(violation(pkg, spec, src, dir), null, `${pkg}: ${spec}`);
    for (const spec of ["@axis/daemon", "@axis/daemon-host", "@axis/pty-process", "@axis/vault", "@axis/journal", "@axis/protocol-extra", "@axis/uix"]) {
      assert.notEqual(violation(pkg, spec, src, dir), null, `${pkg}: ${spec}`);
    }
    assert.equal(violation(pkg, "node:fs", src, dir), "node:* is not allowed in this package", pkg);
    assert.equal(violation(pkg, "node:test", join(dir, "test", "a.test.ts"), dir), null, `${pkg}: tests may use node:test`);
    assert.notEqual(violation(pkg, "electron", src, dir), null, pkg);
  }
  assert.equal(violation("journal", "@axis/daemon"), null, "other packages keep their rules");
});

test("scanner: the user-principal subpath is restricted to the daemon; other journal deep imports are refused", () => {
  assert.equal(violation("journal", "@axis/audit"), null);
  assert.equal(violation("daemon", "@axis/journal"), null);
  assert.equal(violation("daemon", "@axis/journal/daemon-principal"), null);
  for (const pkg of ["protocol", "audit", "journal", "worktrees", "git-ops", "git-snapshot", "pty-policy", "providers", "challenge"]) {
    assert.notEqual(violation(pkg, "@axis/journal/daemon-principal"), null, pkg);
  }
  assert.notEqual(violation("daemon", "@axis/journal/dist/src/principal.js"), null);
  assert.notEqual(violation("daemon", "@axis/journal/src/principal"), null);
  // Other packages' own subpaths stay allowed, as on main.
  assert.equal(violation("daemon", "@axis/providers/contract"), null);
});

test("scanner: the trust-attestation subpath is restricted to the daemon; other runs deep imports are refused", () => {
  assert.equal(violation("daemon", "@axis/runs"), null);
  assert.equal(violation("daemon", "@axis/runs/daemon-attestation"), null);
  for (const pkg of ["protocol", "audit", "journal", "runs", "git-ops", "pty-policy", "providers", "challenge"]) {
    assert.notEqual(violation(pkg, "@axis/runs/daemon-attestation"), null, pkg);
  }
  assert.notEqual(violation("daemon", "@axis/runs/dist/src/attestation.js"), null);
  assert.notEqual(violation("daemon", "@axis/runs/src/attestation"), null);
});

test("scanner: sourceFiles yields .mts, .cts, .tsx, .jsx, .mjs and .cjs files, and skips dist and node_modules", () => {
  const root = mkdtempSync(join(tmpdir(), "axis-scan-"));
  try {
    for (const f of ["src/a.ts", "src/b.mts", "src/c.cts", "src/d.tsx", "src/e.jsx", "scripts/f.mjs", "scripts/g.cjs", "h.js", "src/i.d.ts", "src/j.d.mts", "src/k.json", "dist/l.js", "node_modules/m/n.js"]) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), "");
    }
    const found = [...sourceFiles(root)].map((p) => relative(root, p).split(sep).join("/")).sort();
    assert.deepEqual(found, ["h.js", "scripts/f.mjs", "scripts/g.cjs", "src/a.ts", "src/b.mts", "src/c.cts", "src/d.tsx", "src/e.jsx"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scanner: a .mts file that imports and re-exports the principal is caught end to end", () => {
  const root = mkdtempSync(join(tmpdir(), "axis-scan-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    const file = join(root, "src", "leak.mts");
    writeFileSync(file, 'import { userPrincipal } from "@axis/journal/daemon-principal";\nexport { userPrincipal };\nconst r = createRequire(import.meta.url);\n');
    const bad = [];
    for (const f of sourceFiles(root)) {
      const source = readFileSync(f, "utf8");
      for (const spec of importSpecifiers(source, f)) {
        const why = violation("providers", spec, f, root);
        if (why) bad.push(spec);
      }
      bad.push(...unsafeForms(source, f).map((m) => m.replace(/^line \d+: /, "")));
    }
    assert.equal(bad[0], "@axis/journal/daemon-principal");
    assert.equal(bad.length, 3);
    assert.match(bad[1], /createRequire/);
    assert.match(bad[2], /userPrincipal comes from a mint module and may only be called/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scanner: the daemon host is imported by nothing and imports the restricted packages only from named files", () => {
  const dir = join(packagesDir, "daemon-host");
  const at = (rel) => join(dir, ...rel.split("/"));
  // Nothing imports the host.
  for (const pkg of ["daemon", "runs", "protocol", "daemon-host"]) {
    assert.notEqual(violation(pkg, "@axis/daemon-host"), null, pkg);
    assert.notEqual(violation(pkg, "@axis/daemon-host/dist/src/index.js"), null, pkg);
  }
  // The host imports the ordinary packages anywhere.
  for (const spec of ["@axis/protocol", "@axis/daemon", "@axis/challenge", "@axis/audit", "@axis/journal", "@axis/git-ops", "@axis/pty-policy", "@axis/providers", "zod", "node:fs"]) {
    assert.equal(violation("daemon-host", spec, at("src/config.ts"), dir), null, spec);
  }
  // The user principal: only src/handlers/review.ts of the host, and still the daemon package.
  assert.equal(violation("daemon-host", "@axis/journal/daemon-principal", at("src/handlers/review.ts"), dir), null);
  assert.notEqual(violation("daemon-host", "@axis/journal/daemon-principal", at("src/handlers/git.ts"), dir), null);
  assert.notEqual(violation("daemon-host", "@axis/journal/daemon-principal", at("test/review.test.ts"), dir), null);
  assert.notEqual(violation("daemon-host", "@axis/journal/daemon-principal"), null, "a call without a file is judged strictly");
  assert.equal(violation("daemon", "@axis/journal/daemon-principal"), null);
  // Worktrees: the package only from the binding, the confirm subpath only from the gate file.
  assert.equal(violation("daemon-host", "@axis/worktrees", at("src/bindings/worktrees.ts"), dir), null);
  for (const f of ["src/handlers/worktrees.ts", "src/ports/worktrees.ts", "src/host.ts", "src/bindings/runs.ts"]) {
    assert.notEqual(violation("daemon-host", "@axis/worktrees", at(f), dir), null, f);
  }
  // GIT-SNAP-1 (H13): the run snapshotter binding is the host's one importer of @axis/git-snapshot.
  assert.equal(violation("daemon-host", "@axis/git-snapshot", at("src/bindings/snapshot.ts"), dir), null);
  assert.notEqual(violation("daemon-host", "@axis/vault", at("src/host.ts"), dir), null, "vault-importers-rule.mjs is wired in");
  for (const f of ["src/compose.ts", "src/entry.ts", "src/handlers/cli-runs.ts", "src/bindings/runs.ts"]) assert.notEqual(violation("daemon-host", "@axis/git-snapshot", at(f), dir), null, f);
  // The trust attestation: only src/gate/run-trust.ts of the host (the binding and the handler cannot mint one).
  assert.equal(violation("daemon-host", "@axis/runs/daemon-attestation", at("src/gate/run-trust.ts"), dir), null);
  for (const f of ["src/bindings/runs.ts", "src/handlers/cli-runs.ts", "src/gate/approvals.ts", "test/runs-rig.ts"]) {
    assert.notEqual(violation("daemon-host", "@axis/runs/daemon-attestation", at(f), dir), null, f);
  }
  assert.notEqual(violation("daemon-host", "@axis/runs/daemon-attestation"), null, "a call without a file is judged strictly");
  assert.notEqual(violation("daemon-host", "../gate/project-trust-gate.js", at("src/handlers/git.ts"), dir), null, "project-trust-rule.mjs is wired in");
  // The run trust minter module (a relative import): only the public index, never a handler, binding or gate neighbour.
  assert.equal(violation("daemon-host", "./gate/run-trust.js", at("src/index.ts"), dir), null);
  assert.equal(violation("daemon-host", "./gate/run-trust.js", at("src/compose.ts"), dir), null, "the composition root");
  assert.notEqual(violation("daemon-host", "./gate/run-trust.js", at("src/compose-parts.ts"), dir), null, "its helper file is not the root");
  // The launder (review daemon-host-runs-review2 N2): a handler imports a testing/ module that re-exports the minter.
  assert.notEqual(violation("daemon-host", "../../testing/zz-launder.js", at("src/handlers/zz-a.ts"), dir), null, "src importing testing/");
  assert.notEqual(violation("daemon-host", "../../test/zz-launder.js", at("src/handlers/zz-a.ts"), dir), null, "src importing test/");
  assert.equal(violation("daemon-host", "../testing/zz-launder.js", at("test/a.test.ts"), dir), null, "a test may import testing/");
  for (const [f, spec] of [
    ["src/handlers/cli-runs.ts", "../gate/run-trust.js"],
    ["src/bindings/runs.ts", "../gate/run-trust.js"],
    ["src/gate/approvals.ts", "./run-trust.js"],
    ["src/handlers/git.ts", "../gate/run-trust"],
  ]) {
    assert.notEqual(violation("daemon-host", spec, at(f), dir), null, f);
  }
  assert.equal(violation("daemon-host", "../src/gate/run-trust.js", at("test/run-trust.test.ts"), dir), null, "tests may");
  assert.equal(violation("daemon-host", "@axis/worktrees/daemon-confirm", at("src/gate/worktrees-confirm.ts"), dir), null);
  assert.notEqual(violation("daemon-host", "@axis/worktrees/daemon-confirm", at("src/bindings/worktrees.ts"), dir), null);
  // The minter itself (a relative import): only the public index, never a handler, service, binding or the gate neighbours.
  assert.equal(violation("daemon-host", "./gate/worktrees-confirm.js", at("src/index.ts"), dir), null);
  assert.equal(violation("daemon-host", "./gate/worktrees-confirm.js", at("src/compose.ts"), dir), null, "the composition root");
  assert.notEqual(violation("daemon-host", "./gate/worktrees-confirm.js", at("src/compose-parts.ts"), dir), null, "its helper file is not the root");
  for (const [f, spec] of [
    ["src/handlers/worktrees.ts", "../gate/worktrees-confirm.js"],
    ["src/worktrees/service.ts", "../gate/worktrees-confirm.js"],
    ["src/bindings/worktrees.ts", "../gate/worktrees-confirm.ts"],
    ["src/gate/approvals.ts", "./worktrees-confirm"],
  ]) {
    assert.notEqual(violation("daemon-host", spec, at(f), dir), null, f);
  }
  assert.equal(violation("daemon-host", "../src/gate/worktrees-confirm.js", at("test/worktrees-unit.test.ts"), dir), null, "tests may");
  // The composition root (it loads both minters): only the public index, never a handler, binding, gate or helper file.
  assert.equal(violation("daemon-host", "./compose.js", at("src/index.ts"), dir), null);
  assert.equal(violation("daemon-host", "./compose.js", at("src/entry.ts"), dir), null, "the process entry calls composeDaemonHost");
  assert.equal(violation("daemon-host", "../src/compose.js", at("test/compose.test.ts"), dir), null, "tests may");
  for (const [f, spec] of [["src/handlers/projects.ts", "../compose.js"], ["src/compose-parts.ts", "./compose.js"], ["src/bindings/runs.ts", "../compose"], ["src/gate/approvals.ts", "../compose.ts"], ["src/host.ts", "./compose.js"]]) {
    assert.notEqual(violation("daemon-host", spec, at(f), dir), null, f);
  }
  // The process entry is a composition point loadable by no staged file (the overlay entry is outside the package).
  for (const [f, spec] of [["src/handlers/worktrees.ts", "../entry.js"], ["src/index.ts", "./entry.js"], ["src/compose.ts", "./entry"], ["src/supervisor.ts", "./entry.ts"], ["src/bindings/runs.ts", "../entry.js"]]) {
    assert.notEqual(violation("daemon-host", spec, at(f), dir), null, `${f} -> ${spec}`);
  }
  assert.equal(violation("daemon-host", "../src/entry.js", at("test/entry.test.ts"), dir), null, "tests may");
  // The barrel hop: a handler loading the public index could reach whatever it exports.
  for (const [f, spec] of [["src/handlers/worktrees.ts", "../index.js"], ["src/worktrees/service.ts", "../index"], ["src/gate/approvals.ts", "../index.ts"]]) {
    assert.notEqual(violation("daemon-host", spec, at(f), dir), null, f);
  }
  assert.notEqual(violation("runs", "@axis/worktrees/daemon-confirm"), null);
  assert.notEqual(violation("daemon", "@axis/worktrees/daemon-confirm"), null);
  // Runs and review: bindings only.
  for (const spec of ["@axis/runs", "@axis/review"]) {
    assert.equal(violation("daemon-host", spec, at("src/bindings/runs.ts"), dir), null, spec);
    assert.notEqual(violation("daemon-host", spec, at("src/handlers/cliRuns.ts"), dir), null, spec);
    assert.notEqual(violation("daemon-host", spec, at("src/bindings/deep/runs.ts"), dir), null, spec);
    assert.equal(violation("daemon-host", spec, at("test/types/runs-port.test.ts"), dir), null, spec);
    assert.notEqual(violation("daemon-host", spec, at("test/unit.test.ts"), dir), null, spec);
  }
  // Other packages keep their existing rules for the worktrees root.
  assert.equal(violation("daemon", "@axis/worktrees"), null);
});

test("scanner: only the web host listener loads a socket built-in, and only src/web/ loads src/web/ (docs/design/web-host-entry.md)", () => {
  const dir = join(packagesDir, "daemon-host");
  const at = (rel) => join(dir, ...rel.split("/"));
  for (const spec of ["node:http", "node:net", "node:https", "node:http2", "node:tls", "node:dgram"]) {
    assert.equal(violation("daemon-host", spec, at("src/web/server.ts"), dir), null, spec);
    for (const f of ["src/web/session.ts", "src/web/index.ts", "src/entry.ts", "src/supervisor.ts", "src/host.ts", "src/compose.ts"]) assert.notEqual(violation("daemon-host", spec, at(f), dir), null, `${f} ${spec}`);
    assert.notEqual(violation("daemon-host", spec), null, "a call without a file is judged strictly");
    assert.notEqual(violation("git-ops", spec, join(packagesDir, "git-ops", "src", "web", "server.ts"), join(packagesDir, "git-ops")), null, "another package's web/server.ts is not the listener");
    assert.equal(violation("daemon-host", spec, at("test/web-host.test.ts"), dir), null, "tests may");
  }
  for (const [f, spec] of [["src/index.ts", "./web/index.js"], ["src/entry.ts", "./web/server.js"], ["src/compose.ts", "./web/index"], ["src/supervisor.ts", "./web/config.js"], ["src/transport/mux.ts", "../web/session.js"]]) {
    assert.notEqual(violation("daemon-host", spec, at(f), dir), null, `${f} -> ${spec}`);
  }
  assert.equal(violation("daemon-host", "./server.js", at("src/web/index.ts"), dir), null);
  assert.equal(violation("daemon-host", "../control/attestation.js", at("src/web/server.ts"), dir), null);
  assert.equal(violation("daemon-host", "../src/web/index.js", at("test/web-host.test.ts"), dir), null, "tests may");
  // The web host is not a composition point: it may not load the composition root, the process entry, the index or a minter.
  for (const spec of ["../compose.js", "../entry.js", "../index.js", "../gate/run-trust.js", "../gate/worktrees-confirm.js"]) assert.notEqual(violation("daemon-host", spec, at("src/web/server.ts"), dir), null, spec);
});
