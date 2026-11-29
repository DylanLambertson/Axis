// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-14a: every pair in the core's module table is a read in the BUILT protocol (side effect "read", tier 0 or 1), so a
// write or a confirmation-tier method added to the table fails here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lookupMethod } from "@axis/protocol";
import { AXIS_MODULE_PAIRS } from "@axis/shell-core";

test("the module table holds reads only", () => {
  for (const pair of AXIS_MODULE_PAIRS) {
    const [contractVersion, method] = pair.split(" ");
    const at = contractVersion.lastIndexOf("/");
    const spec = lookupMethod(contractVersion.slice(0, at), Number(contractVersion.slice(at + 1)), method);
    assert.ok(spec, `${pair} exists in the protocol`);
    assert.equal(spec.sideEffect, "read", pair);
    assert.ok(spec.tier <= 1, `${pair} needs no confirmation (tier ${spec.tier})`);
  }
});
