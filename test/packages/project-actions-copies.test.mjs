// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-9: the renderer's copies of main's project action contract, pinned over the BUILT packages (@axis/shell-core may not
// import @axis/daemon-host or @axis/desktop-main): the actions, the outcomes and the nonce form.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OWN_PROJECT_ACTIONS, OWN_PROJECT_OUTCOMES } from "@axis/daemon-host/main";
import { PRELOAD_PROJECT_ACTIONS, REQUEST_NONCE } from "@axis/desktop-main";
import { projectIdSchema } from "@axis/protocol";
import { AXIS_ID_PATTERN, AXIS_OWN_PROJECT_ACTIONS, AXIS_OWN_PROJECT_NONCE, AXIS_OWN_PROJECT_OUTCOMES } from "@axis/shell-core";

test("the renderer's project actions and outcomes are main's", () => {
  assert.deepEqual([...AXIS_OWN_PROJECT_ACTIONS], [...OWN_PROJECT_ACTIONS]);
  assert.deepEqual([...AXIS_OWN_PROJECT_ACTIONS], [...PRELOAD_PROJECT_ACTIONS]);
  assert.deepEqual([...AXIS_OWN_PROJECT_OUTCOMES], [...OWN_PROJECT_OUTCOMES]);
});

test("every nonce the renderer makes is one main's preload contract accepts", () => {
  for (const n of ["A".repeat(22), "abc-_XYZ0123456789abcd"]) {
    assert.ok(AXIS_OWN_PROJECT_NONCE.test(n));
    assert.ok(REQUEST_NONCE.test(n), n);
  }
});

test("the project ids the renderer sends match exactly what main's schema accepts", () => {
  for (const id of ["proj-1", "p", "A_b-9", "", "-x", "_x", "a/b", "a.b", "x".repeat(64), "x".repeat(65), "é", "a b", "proj-billing"]) {
    assert.equal(AXIS_ID_PATTERN.test(id), projectIdSchema.safeParse(id).success, id);
  }
});
