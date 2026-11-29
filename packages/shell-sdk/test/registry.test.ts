// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-7: the registry (shell-modules.md section 3): reserved and duplicate ids, the module cap, diagnostics by index only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CORE_IDS, LIMITS, registerModules } from "../src/index.js";
import { full } from "./fixtures.js";

const row = (id: string, edit?: (m: any) => void) => {
  const m = full();
  m.id = id;
  edit?.(m);
  return { manifest: m, load: async () => ({}) };
};

test("a module may share its own contract's stem: axis.files with axis.files/1, axis.social with axis.social/1", () => {
  const r = registerModules([row("axis.files"), row("axis.social")]);
  assert.deepEqual(r.modules.map((m) => m.manifest.id), ["axis.files", "axis.social"]);
  assert.deepEqual(r.refusals, []);
});

test("every core id is refused; a duplicate is refused while the first keeps working", () => {
  for (const id of CORE_IDS) assert.deepEqual(registerModules([row(id)]).refusals, [{ code: "id_reserved", index: 0 }], id);
  const r = registerModules([row("axis.files"), row("axis.files", (m) => (m.title = "Second"))]);
  assert.equal(r.modules.length, 1);
  assert.equal(r.modules[0]!.manifest.title, "Files");
  assert.deepEqual(r.refusals, [{ code: "id_duplicate", index: 1 }]);
});

test("the module cap at its boundary and one over; a refusal names the index and the code only", () => {
  const rows = Array.from({ length: LIMITS.modules + 1 }, (_, i) => row(`axis.m${i}`));
  const r = registerModules(rows);
  assert.equal(r.modules.length, LIMITS.modules);
  assert.deepEqual(r.refusals, [{ code: "manifest_shape", index: LIMITS.modules }]);
  const bad = registerModules([row("axis.files", (m) => (m.contributes.commands[0].id = "SECRET-key"))]);
  assert.deepEqual(bad.refusals, [{ code: "contribution_invalid", index: 0 }]);
  assert.deepEqual(Object.keys(bad.refusals[0]!).sort(), ["code", "index"]);
});

test("a row without a loader function is refused", () => {
  assert.deepEqual(registerModules([{ manifest: full(), load: "x" as never }]).refusals, [{ code: "manifest_shape", index: 0 }]);
});
