// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The host's record of ended desktop window epochs (OS-3.2 review S2). Mutants: W1 `<` for `<=` (the ended epoch itself still
// served); W2 a lower window.gone lowering the mark; W3 a non-desktop or epoch-less identity matched; W4 the bound dropped, or the
// newest mark dropped first; W5 the verifier guard not applied; W6 window.gone closing another window's sessions or none.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Identity } from "@axis/daemon";
import { createWindowEpochs, endWindowEpoch, epochGuardedVerifier } from "../src/window-epochs.js";

const id = (windowId: string, windowEpoch?: number, clientKind: Identity["clientKind"] = "desktop") => ({ windowId, clientKind, ...(windowEpoch === undefined ? {} : { windowEpoch }) });

test("ended: at or below the window's last ended epoch, desktop identities with an epoch only", () => {
  const e = createWindowEpochs();
  assert.equal(e.ended(id("w1", 1)), false, "nothing ended yet");
  e.gone("w1", 2);
  assert.equal(e.ended(id("w1", 2)), true, "W1: the ended epoch itself");
  assert.equal(e.ended(id("w1", 1)), true);
  assert.equal(e.ended(id("w1", 3)), false, "the next lifetime");
  e.gone("w1", 1);
  assert.equal(e.endedAt("w1"), 2, "W2");
  assert.equal(e.ended(id("w2", 1)), false, "per window");
  assert.equal(e.ended(id("w1")), false, "W3: no epoch (the Code OSS shell)");
  assert.equal(e.ended(id("w1", 1, "web")), false, "W3: not a desktop identity");
  for (const [w, n] of [["", 1], ["w1", 0], ["w1", 1.5], ["w1", Number.NaN]] as const) e.gone(w, n);
  assert.equal(e.endedAt("w1"), 2);
});

test("bounded: the oldest window's mark goes first", () => {
  const e = createWindowEpochs({ maxWindows: 2 });
  e.gone("w1", 1);
  e.gone("w2", 1);
  e.gone("w1", 2); // w1 is now the most recent
  e.gone("w3", 1);
  assert.equal(e.size, 2, "W4");
  assert.equal(e.endedAt("w2"), undefined, "W4: the oldest dropped");
  assert.equal(e.endedAt("w1"), 2);
  assert.throws(() => createWindowEpochs({ maxWindows: 0 }));
});

test("the verifier refuses an ended epoch; window.gone closes exactly that window's ended sessions", async () => {
  const e = createWindowEpochs();
  const guarded = epochGuardedVerifier({ verify: (a) => a as never }, e);
  e.gone("w1", 3);
  assert.equal(await guarded.verify(id("w1", 3)), undefined, "W5");
  assert.deepEqual(await guarded.verify(id("w1", 4)), id("w1", 4));
  assert.equal(await guarded.verify(undefined), undefined);
  const sessions = [id("w2", 1), id("w2", 2), id("w2"), id("w5", 1)] as unknown as Identity[];
  const closed: Identity[] = [];
  e.gone("w5", 1); // w5's epoch 1 ended too: its session must still stay open on w2's window.gone
  const daemon = { closeSessions: (m: (i: Identity) => boolean) => sessions.filter((s) => m(s) && closed.push(s)).length };
  assert.equal(endWindowEpoch(e, daemon, "w2", 1), 1, "W6");
  assert.deepEqual(closed, [sessions[0]], "W6: only w2's epoch-1 session");
});
