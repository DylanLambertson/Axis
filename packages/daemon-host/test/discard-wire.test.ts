// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard methods at the daemon (DC-4d; docs/design/discard-hunks.md sections 2 and 10.4): every core reason maps to
// exactly one wire answer, every wire reason is the core's or a handler's (named), defects are bare and counted, the policy
// rows are pinned, and none of the methods is served yet (DC-4f serves them together).
import { test } from "node:test";
import assert from "node:assert/strict";
import { AxisError } from "@axis/audit";
import { DISCARD_HUNKS_REASONS, DISCARD_OPERATION_REASONS, DISCARD_OPERATIONS_REASONS, RELEASE_BACKUP_REASONS, RESTORE_BACKUP_REASONS } from "@axis/protocol";
import { discardError } from "../src/discard/errors.js";
import { CORE_REASONS, CORE_TO_WIRE, failureDetail, toWire } from "../src/discard/wire.js";
import { PLUGIN_DENY_METHODS } from "../src/policy/plugin-rules.js";
import { WEB_ALLOWED } from "../src/policy/rule-table-policy.js";
import { PLANNED_RULES } from "../src/policy/index.js";
import { C as FILES, setup } from "./files-pipeline-rig.js";
import { skip } from "./files-admission-rig.js";

const METHODS = ["discardHunks", "restoreBackup", "releaseBackup", "discardOperations", "discardOperation"] as const;
const WIRE = [DISCARD_HUNKS_REASONS, RESTORE_BACKUP_REASONS, RELEASE_BACKUP_REASONS, DISCARD_OPERATIONS_REASONS, DISCARD_OPERATION_REASONS];
const wireReasons = new Set(WIRE.flatMap((t) => Object.values(t).flat() as string[]));
/** Wire reasons no core reason produces: DC-4e's and DC-4f's handlers answer them from the review, the path adapter, the scanner and the runs. */
const HANDLER_ONLY = ["head_moved", "not_head", "selection_stale", "not_hunk_discardable", "unsupported_conversion", "unsafe_path", "filtered_path", "symlink", "alias", "hard_link", "truncated_hunk", "run_active", "backup_refused", "no_hunks"];

test("every core reason maps to exactly one wire answer, and every wire reason is the core's or a named handler's", () => {
  for (const r of CORE_REASONS) {
    const w = CORE_TO_WIRE[r];
    assert.ok(w !== undefined, r);
    if (w.code === "E_INTERNAL") assert.equal(w.reason, undefined, `${r}: a defect is bare`);
    else assert.ok(wireReasons.has(w.reason as string), `${r} -> ${w.reason}: a reason the protocol names`);
  }
  assert.deepEqual([CORE_TO_WIRE.journal_refused.code, CORE_TO_WIRE.not_allowed.code], ["E_INTERNAL", "E_INTERNAL"]);
  assert.deepEqual(CORE_TO_WIRE.release_pending, { code: "E_CONFLICT", reason: "backup_released" }, "gone or going is one answer");
  const fromCore = new Set(Object.values(CORE_TO_WIRE).flatMap((w) => (w.reason === undefined ? [] : [w.reason])));
  for (const r of wireReasons) assert.ok(fromCore.has(r) || HANDLER_ONLY.includes(r), `${r}: from the core or a named handler`);
});

test("a wire answer carries a fixed message and only its closed reason; a defect is bare and counted by name", () => {
  const defects: string[] = [];
  const onDefect = (k: string): void => void defects.push(k);
  const w = toWire(discardError("release_pending"), onDefect);
  assert.deepEqual([w.code, w.message, { ...w.detail }], ["E_CONFLICT", "The discard was refused", { reason: "backup_released" }]);
  for (const r of ["journal_refused", "not_allowed"] as const) {
    const d = toWire(discardError(r), onDefect);
    assert.deepEqual([d.code, d.message, { ...d.detail }], ["E_INTERNAL", "The discard could not be completed", {}]);
  }
  assert.equal(toWire(new AxisError("E_UNAVAILABLE", "lock lost at /secret")).message, "The discard is unavailable now");
  const hostile = Object.defineProperty(new AxisError("E_CONFLICT", "x", {}), "detail", { get: () => { throw new Error("y"); } });
  assert.equal(toWire(hostile, onDefect).code, "E_INTERNAL");
  assert.equal(toWire(new Error("disk at /secret/path"), onDefect).message, "The discard could not be completed");
  assert.deepEqual(defects, ["journal_refused", "not_allowed", "internal", "internal"]);
});

test("the planned policy rows: user only, the discard and restore at 2 with project trust, the release at 4, the reads at 0; never plugin or web", () => {
  const row = (m: string) => PLANNED_RULES[`axis.worktrees/1.${m}`];
  assert.deepEqual([row("discardHunks")?.tier, row("restoreBackup")?.tier, row("releaseBackup")?.tier, row("discardOperations")?.tier, row("discardOperation")?.tier], [2, 2, 4, 0, 0]);
  assert.deepEqual([row("discardHunks")?.trust, row("restoreBackup")?.trust], ["project", "project"]);
  for (const m of METHODS) {
    assert.ok(PLUGIN_DENY_METHODS.has(`axis.worktrees/1.${m}`), `${m}: plugins denied`);
    assert.equal(WEB_ALLOWED.has(`axis.worktrees/1.${m}`), false, `${m}: never from the web`);
  }
});

test("none of the methods is served yet: each answers E_METHOD_NOT_FOUND through a real host, and the session goes on", { skip }, async (t) => {
  const s = setup(t);
  const user = await s.connect("user#conn-1#desktop", ["axis.worktrees", FILES]);
  for (const m of METHODS) assert.equal((await user.call("axis.worktrees", m, { id: "w1" })).error?.code, "E_METHOD_NOT_FOUND", m);
  assert.notEqual((await user.call("axis.worktrees", "list", {})).error?.code, "E_METHOD_NOT_FOUND", "the served methods still answer");
});

test("a handler's own reason passes with its code; a cancel stays bare; a throwing counter counts once; a failure detail is checked", () => {
  for (const [code, reason] of [["E_CONFLICT", "head_moved"], ["E_CONFLICT", "truncated_hunk"], ["E_INVALID_ARGUMENT", "no_hunks"]] as const) {
    const w = toWire(new AxisError(code, "x", { reason }));
    assert.deepEqual([w.code, { ...w.detail }], [code, { reason }], reason);
  }
  assert.equal(toWire(new AxisError("E_NOT_FOUND", "x", { reason: "head_moved" })).code, "E_INTERNAL", "a reason under the wrong code is a defect");
  assert.deepEqual([toWire(new AxisError("E_CANCELLED", "x")).code, { ...toWire(new AxisError("E_CANCELLED", "x")).detail }], ["E_CANCELLED", {}]);
  let calls = 0;
  const w = toWire(new Error("x"), () => {
    calls++;
    throw new Error("the counter failed");
  });
  assert.deepEqual([w.code, calls], ["E_INTERNAL", 1]);
  const ok = { operationId: "A".repeat(22), written: ["a".repeat(64)], possiblyWritten: [], notApplied: [], lostChange: [] };
  assert.deepEqual(failureDetail(ok), ok);
  assert.equal(failureDetail({ ...ok, extra: 1 }), undefined);
});
