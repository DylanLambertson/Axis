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
  const r = registerModules([row("axis.files"), row("axis.social")], new Set(["axis.files", "axis.social"]));
  assert.deepEqual(r.modules.map((m) => m.manifest.id), ["axis.files", "axis.social"]);
  assert.deepEqual(r.refusals, []);
});

test("every core id is refused; a duplicate is refused while the first keeps working", () => {
  for (const id of CORE_IDS) assert.deepEqual(registerModules([row(id)], new Set([id])).refusals, [{ code: "id_reserved", index: 0 }], id);
  const r = registerModules([row("axis.files"), row("axis.files", (m) => (m.title = "Second"))], new Set(["axis.files"]));
  assert.equal(r.modules.length, 1);
  assert.equal(r.modules[0]!.manifest.title, "Files");
  assert.deepEqual(r.refusals, [{ code: "id_duplicate", index: 1 }]);
});

test("with the app's first-party list, any other id is refused and the listed ones load", () => {
  const r = registerModules([row("axis.files"), row("axis.social"), row("axis.files", (m) => (m.title = "Second"))], new Set(["axis.files"]));
  assert.deepEqual(r.modules.map((m) => m.manifest.id), ["axis.files"]);
  assert.deepEqual(r.refusals, [{ code: "id_not_allowed", index: 1 }, { code: "id_duplicate", index: 2 }]);
  assert.deepEqual(registerModules([row("axis.social")], new Set()).refusals, [{ code: "id_not_allowed", index: 0 }]);
  // A caller that passes no list (plain JavaScript) fails closed: every module refused.
  assert.deepEqual(registerModules([row("axis.files")], undefined as never).refusals, [{ code: "id_not_allowed", index: 0 }]);
});

test("the module cap at its boundary and one over; a refusal names the index and the code only", () => {
  const rows = Array.from({ length: LIMITS.modules + 1 }, (_, i) => row(`axis.m${i}`));
  const r = registerModules(rows, new Set(rows.map((x) => (x.manifest as { id: string }).id)));
  assert.equal(r.modules.length, LIMITS.modules);
  assert.deepEqual(r.refusals, [{ code: "manifest_shape", index: LIMITS.modules }]);
  const bad = registerModules([row("axis.files", (m) => (m.contributes.commands[0].id = "SECRET-key"))], new Set(["axis.files"]));
  assert.deepEqual(bad.refusals, [{ code: "manifest_shape", index: 0 }]);
  assert.deepEqual(Object.keys(bad.refusals[0]!).sort(), ["code", "index"]);
});

test("a row without a loader function is refused", () => {
  assert.deepEqual(registerModules([{ manifest: full(), load: "x" as never }], new Set(["axis.files"])).refusals, [{ code: "manifest_shape", index: 0 }]);
});
