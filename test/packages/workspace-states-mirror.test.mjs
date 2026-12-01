// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// The workspace state set is parsed in two copies that must agree (DC-4f added REMOVING): shell-core's reply reader and the
// Code OSS overlay's mirror. Both parsers are strict (an unknown state invalidates the whole list), so a copy that drifts
// rejects every list the daemon sends. This reads both literals and the protocol's enum and pins them equal, in the normal
// gate (the overlay's own tests need a Code OSS tree).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const statesIn = (rel, pattern) => {
  const m = pattern.exec(readFileSync(`${root}/${rel}`, "utf8"));
  assert.ok(m, `${rel}: the state literal was found`);
  return [...m[1].matchAll(/['"]([A-Z]+)['"]/g)].map((x) => x[1]);
};
const LITERAL = /const WORKSPACE_STATES = \[([^\]]*)\]/;
const TYPE = /export type AxisWorkspaceState = ([^;]*);/;

test("shell-core, the overlay mirror and the protocol agree on the workspace states, REMOVING included", async () => {
  const shell = statesIn("packages/shell-core/src/daemon/axisDaemonReplies.ts", LITERAL);
  const overlay = statesIn("code-oss/overlay/src/vs/axis/services/daemon/common/axisDaemonReplies.ts", LITERAL);
  assert.deepEqual(overlay, shell, "the overlay's reply reader mirrors shell-core's");
  assert.deepEqual(statesIn("code-oss/overlay/src/vs/axis/services/workspaces/common/axisWorkspaceData.ts", TYPE), statesIn("packages/shell-core/src/workspaces/axisWorkspaceData.ts", TYPE), "and the type");
  const { workspaceStateSchema } = await import("../../packages/protocol/dist/src/index.js");
  assert.deepEqual([...shell].sort(), [...workspaceStateSchema.options].sort(), "the protocol's closed set");
  assert.ok(shell.includes("REMOVING"));
});
