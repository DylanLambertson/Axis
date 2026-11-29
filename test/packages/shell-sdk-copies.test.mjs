// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The module system's renderer copies of protocol facts (shell-modules.md sections 7 and 8), pinned over the BUILT
// packages: @axis/shell-sdk imports the protocol for types only, so its contract table, event topics and id patterns are
// copies, and these tests fail when the protocol moves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EVENT_TOPICS as PROTOCOL_TOPICS, contracts, fileIdSchema, terminalIdSchema, workspaceIdSchema } from "@axis/protocol";
import { AXIS_ERROR_CODES, AXIS_ID_PATTERN } from "@axis/shell-core";
import { DAEMON_CODES, EVENT_TOPICS, FILE_ID, MODULE_CONTRACTS, TERMINAL_ID, WORKSPACE_ID } from "@axis/shell-sdk";

test("the module contract table is the protocol's contracts with their methods", () => {
  const served = Object.fromEntries(Object.entries(contracts).map(([k, methods]) => [k, Object.keys(methods).sort()]));
  const copy = Object.fromEntries(Object.entries(MODULE_CONTRACTS).map(([k, methods]) => [k, [...methods].sort()]));
  assert.deepEqual(copy, served);
});

test("the event topics are the protocol's", () => {
  assert.deepEqual([...EVENT_TOPICS], [...PROTOCOL_TOPICS]);
});

test("the intent id patterns accept exactly what the protocol's schemas accept", () => {
  const corpus = ["", "a", "A", "0", "-a", "_a", "a-b_c", "ws_1", "x".repeat(64), "x".repeat(65), "a/b", "a.b", "é", "a ".trim() + " ",
    "a".repeat(64), "A".repeat(64), "a".repeat(63), "0123456789abcdef".repeat(4), `pty_${"a".repeat(32)}`, `pty_${"A".repeat(32)}`, `pty_${"a".repeat(31)}`, `pty_${"0".repeat(33)}`];
  for (const s of corpus) {
    assert.equal(WORKSPACE_ID.test(s), workspaceIdSchema.safeParse(s).success, `workspace ${s}`);
    assert.equal(FILE_ID.test(s), fileIdSchema.safeParse(s).success, `file ${s}`);
    assert.equal(TERMINAL_ID.test(s), terminalIdSchema.safeParse(s).success, `terminal ${s}`);
  }
  assert.equal(WORKSPACE_ID.source, AXIS_ID_PATTERN.source, "the shell's id pattern");
});

test("the daemon codes a module may see are exactly the core's call error codes", () => {
  assert.deepEqual([...DAEMON_CODES], [...AXIS_ERROR_CODES]);
});
