// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b decision D2: the rail shows the modules' items with a client that is connecting, ready or degraded; hides them when
// the daemon is down or failed and with no client; and once hidden brings them back on ready or degraded, never on connecting
// (no blink while the reconnect loop goes down, connecting, down).
import { test } from "node:test";
import assert from "node:assert/strict";
import { railShowsModules } from "../renderer/modules/railRule.js";

test("each status, from shown and from hidden", () => {
  const cases: Array<[string | undefined, boolean, boolean, boolean]> = [
    // status, has a client, from shown, from hidden
    ["connecting", true, true, false],
    ["ready", true, true, true],
    ["degraded", true, true, true],
    ["down", true, false, false],
    ["failed", true, false, false],
    [undefined, true, false, false],
    ["ready", false, false, false],
    ["connecting", false, false, false],
  ];
  for (const [status, client, fromShown, fromHidden] of cases) {
    assert.equal(railShowsModules(true, status as never, client), fromShown, `${status} ${client} from shown`);
    assert.equal(railShowsModules(false, status as never, client), fromHidden, `${status} ${client} from hidden`);
  }
});

test("a reconnect loop does not blink: hidden through connecting and down, back on ready or degraded, never on connecting", () => {
  let shown = true;
  const seen: boolean[] = [];
  for (const s of ["connecting", "ready", "connecting", "down", "connecting", "down", "connecting", "degraded", "ready", "degraded"] as const) {
    shown = railShowsModules(shown, s, true);
    seen.push(shown);
  }
  assert.deepEqual(seen, [true, true, true, false, false, false, false, true, true, true], "back on degraded (usable) as on ready");
});
