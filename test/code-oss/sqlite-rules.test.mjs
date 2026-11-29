// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// scripts/code-oss/sqlite-rules.mjs: node:sqlite only by a static plain named import, and a database opened only with no
// options or a null-prototype options literal, so neither a hidden load nor a polluted Object.prototype turns on native
// extension loading. A static half (the scanner on each form) and a run-time half (Node on a polluted prototype).
import { test } from "node:test";
import assert from "node:assert/strict";
import { scanModules, unsafeForms } from "../../scripts/code-oss/stage-ast.mjs";
import * as scan from "../../scripts/code-oss/stage-scan.mjs";

const bad = (src, pkg = "audit") => unsafeForms(src, "x.ts", { pkg, pkgRel: "src/x.ts", shipped: true });
const IMP = 'import { DatabaseSync } from "node:sqlite";\n';

test("the allowed forms: no options, or a null-prototype literal of listed keys; type uses and type-only re-exports", () => {
  assert.deepEqual(bad(`${IMP}new DatabaseSync(":memory:");\n`), []);
  assert.deepEqual(bad(`${IMP}new DatabaseSync(":memory:", { __proto__: null });\nnew DatabaseSync(":memory:", { __proto__: null, readOnly: true, timeout: 10 });\n`), []);
  assert.deepEqual(bad('import type { DatabaseSync } from "node:sqlite";\nexport type { DatabaseSync };\nlet d: DatabaseSync | undefined;\nvoid d;\ntype M = typeof import("node:sqlite");\n'), []);
  assert.deepEqual(bad('import type { DatabaseSync } from "node:sqlite";\nexport class Y implements Pick<DatabaseSync, "close"> { close(): void {} }\n'), [], "implements is a type");
});

test("node:sqlite is reached only by a static plain named import: every other form refuses, whatever literal spells it", () => {
  const forms = [
    "const m = await import(`node:sqlite`);\nvoid m;",
    'const m = await import("node:sqlite");\nvoid m;',
    "const m = require(`node:sqlite`);\nvoid m;",
    'const m = require("node:sqlite");\nvoid m;',
    'const s = "node:" + "sqlite";\nconst m = await import(s);\nvoid m;',
    'import m = require("node:sqlite");\nvoid m;',
    'import * as s from "node:sqlite";\nvoid s;',
    'import s from "node:sqlite";\nvoid s;',
    'import s, { DatabaseSync } from "node:sqlite";\nvoid s; void DatabaseSync;',
    'import { DatabaseSync as D } from "node:sqlite";\nvoid D;',
    'export * from "node:sqlite";',
    'export * as S from "node:sqlite";',
    'export { DatabaseSync } from "node:sqlite";',
    'const u = import.meta.resolve("node:sqlite");\nvoid u;',
    'import { createRequire } from "node:module";\nvoid createRequire;',
    'import { x } from "node:sqlite/x";\nvoid x;',
  ];
  for (const f of forms) assert.ok(bad(`${f}\n`).length > 0, f);
});

test("every value use of DatabaseSync but the two constructions refuses", () => {
  const forms = [
    'new DatabaseSync(":memory:", { readOnly: true });',
    'new DatabaseSync(":memory:", { readOnly: true, __proto__: null });',
    'new DatabaseSync(":memory:", { __proto__: Object.prototype });',
    'new DatabaseSync(":memory:", { __proto__: undefined });',
    'new DatabaseSync(":memory:", { "__proto__": null });',
    'new DatabaseSync(":memory:", { __proto__: null, allowExtension: true });',
    'new DatabaseSync(":memory:", { __proto__: null, "allowExtension": true });',
    'new DatabaseSync(":memory:", { __proto__: null, ["allow" + "Extension"]: true });',
    'new DatabaseSync(":memory:", { __proto__: null, ...o });',
    'new DatabaseSync(":memory:", o);',
    'new DatabaseSync(...[":memory:"]);',
    'new DatabaseSync(":memory:", { __proto__: null }, 1);',
    "const D = DatabaseSync;",
    "class X extends DatabaseSync {}",
    "const X = class extends DatabaseSync {};",
    "const C = DatabaseSync<never>;",
    "Reflect.construct(DatabaseSync, [':memory:']);",
    "export { DatabaseSync };",
    "export default DatabaseSync;",
    "const o = { DatabaseSync };",
    "const m = { a: 1 };\nnew m.DatabaseSync(':memory:');",
    "void DatabaseSync.prototype;",
    'new DatabaseSync(":memory:").loadExtension("/x.so");',
    'new DatabaseSync(":memory:").enableLoadExtension(true);',
  ];
  for (const f of forms) assert.ok(bad(`${IMP}${f}\n`).length > 0, f);
});

test("the import lint, the staging hook and the staged-tree check share one scanner, with the same answer", () => {
  assert.equal(scan.unsafeForms, unsafeForms);
  assert.equal(scan.scanModules, scanModules);
  const src = "const m = await import(`node:sqlite`);\nvoid m;\n";
  // The three callers' file forms: a package-relative path (lint), the repository path (hook) and the staged path (tree).
  for (const [file, opts] of [["x.ts", { pkg: "audit", pkgRel: "src/x.ts" }], ["packages/audit/src/x.ts", { pkg: "audit" }], ["audit/x.ts", { pkg: "audit" }]]) {
    assert.ok(unsafeForms(src, file, { ...opts, shipped: true }).length > 0, file);
  }
});

test("at run time on a polluted Object.prototype, both allowed constructions still refuse native loading", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const loads = (db) => {
    try {
      db.loadExtension("/nonexistent/axis-probe.so");
      return "loaded";
    } catch (e) {
      return /not allowed/.test(String(e?.message)) ? "refused" : "attempted";
    }
  };
  Object.prototype.allowExtension = true;
  try {
    assert.equal(loads(new DatabaseSync(":memory:")), "refused", "no options: nothing is read");
    assert.equal(loads(new DatabaseSync(":memory:", { __proto__: null, readOnly: false })), "refused", "a null prototype: nothing is inherited");
    assert.equal(loads(new DatabaseSync(":memory:", { readOnly: false })), "attempted", "the control: an ordinary options object inherits allowExtension");
  } finally {
    delete Object.prototype.allowExtension;
  }
});
