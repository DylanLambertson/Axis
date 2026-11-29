// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b review S1: a tier-4 request's native confirmation carries the asking window's lifetime, so main can refuse to show it
// over a later document. Mutants: E1 the epoch not sent; E2 an epoch sent for an identity that has none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { outboundMessageSchema } from "../src/control/messages.js";
import { issue4 } from "./approvals-helpers.js";
import { rig } from "./approvals-rig.js";

test("native.confirm carries the desktop identity's window epoch, and none when the identity has none", async (t) => {
  const r = await rig({});
  t.after(() => r.cleanup());
  const withEpoch = await r.connect("user#conn-7#win-1#4");
  const a = await issue4(r, withEpoch);
  assert.equal(a.sent["windowEpoch"], 4, "E1");
  assert.equal(outboundMessageSchema.safeParse(a.sent).success, true, "the wire message is valid");
  const without = await r.connect("user#conn-8#win-1");
  const before = r.nativeConfirms().length;
  const b = await issue4(r, without);
  assert.ok(r.nativeConfirms().length > before);
  assert.equal(Object.hasOwn(b.sent, "windowEpoch"), false, "E2");
});

test("the schema: an optional window epoch, a whole number of at least 1", () => {
  const base = { type: "native.confirm", challengeId: "c".repeat(43), proof: "p".repeat(43), windowId: "w1", summary: "Delete" };
  for (const windowEpoch of [1, 2 ** 40]) assert.equal(outboundMessageSchema.safeParse({ ...base, windowEpoch }).success, true);
  for (const windowEpoch of [0, -1, 1.5, "1"]) assert.equal(outboundMessageSchema.safeParse({ ...base, windowEpoch }).success, false, String(windowEpoch));
});
