// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The pipeline's deferred approval spend (DC-4f, `approvalSpend: "in-handler"`), against gates that cannot or do not give a
// spend, and a replay whose spend is refused: each answers E_INTERNAL (or the refusal), never runs the handler where it must
// not, never returns a stored reply without its own spend, and leaves a challenge it did not spend open.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ApprovalError, type ApprovalGate, type ContractRegistry } from "../src/index.js";
import { approveAndRun, fakeGate } from "./gate.js";
import { CONTRACT, KEY1, hello, testMethods, testRegistry, rig, type Rig } from "./harness.js";

const DEFERRED = { ...testMethods["danger"], approvalSpend: "in-handler" } as NonNullable<(typeof testMethods)["danger"]>;
const registry: ContractRegistry = {
  lookup: (c, v, m) => (c === CONTRACT && v === 1 && m === "deferred" ? DEFERRED : testRegistry.lookup(c, v, m)),
  versions: (c) => testRegistry.versions(c),
};
async function ready(t: TestContext, gate: ApprovalGate): Promise<{ r: Rig; ran: () => number }> {
  const r = rig({ gate, registry });
  t.after(() => r.cleanup());
  await r.handshake();
  let runs = 0;
  r.daemon.register(CONTRACT, 1, {
    deferred: (c) => {
      runs++;
      c.spendApproval?.();
      return { done: true };
    },
  });
  return { r, ran: () => runs };
}

test("a gate WITHOUT executeDeferred: the flagged method answers E_INTERNAL before any challenge, and the handler never runs", async (t) => {
  const { gate, calls } = fakeGate();
  const { r, ran } = await ready(t, gate);
  r.send({ v: 1, id: "a1", contract: CONTRACT, contractVersion: 1, method: "deferred", payload: { id: "ws-1" }, idempotencyKey: KEY1 });
  assert.equal((await r.inbox.response("a1")).error?.code, "E_INTERNAL");
  assert.equal(ran(), 0);
  assert.equal(calls.issue.length, 0, "never issued: the user is never asked");
  assert.equal(calls.execute.length, 0, "the gate's own spending path was never taken");
});

test("a gate that hands no spend: E_INTERNAL, the handler never runs, the challenge stays open", async (t) => {
  const { gate, records } = fakeGate();
  const deferred: ApprovalGate = { ...gate, executeDeferred: async (_i, _ref, _c, action) => action({} as never) };
  const { r, ran } = await ready(t, deferred);
  const id = await approveAndRun(r, "b", { id: "ws-1", __method: "deferred" });
  assert.equal((await r.inbox.response(id)).error?.code, "E_INTERNAL");
  assert.equal(ran(), 0);
  assert.equal([...records.values()][0]?.state, "open");
});

test("a deferred REPLAY whose spend is refused never returns the stored reply", async (t) => {
  const { gate } = fakeGate();
  let refuse = false;
  const deferred: ApprovalGate = {
    ...gate,
    executeDeferred: async (input, _ref, content, action) => action({
      spend: () => {
        if (refuse) throw new ApprovalError("E_CONFLICT");
        return { method: input.method, target: content.target, requester: input.actor };
      },
    }),
  };
  const { r, ran } = await ready(t, deferred);
  const first = await approveAndRun(r, "c", { id: "ws-1", __method: "deferred" });
  assert.deepEqual((await r.inbox.response(first)).result, { done: true });
  assert.equal(ran(), 1);
  // Another connection, the same key: a replay that must pay its own approval, whose spend is now refused.
  const other = r.connect("good#conn-2");
  other.client.postMessage(hello());
  await other.inbox.until((m): m is { type: string } => typeof m === "object" && m !== null && "type" in m);
  refuse = true;
  const replay = await approveAndRun(r, "d", { id: "ws-1", __method: "deferred", __key: KEY1 }, undefined, other);
  const answer = await other.inbox.response(replay);
  assert.notEqual(answer.ok, true, "no stored reply without its own spend");
  assert.equal(ran(), 1, "the handler never runs on a replay");
});

test("a policy that raises the flagged method past tier 4 is refused before a challenge is issued", async (t) => {
  const { gate, calls } = fakeGate();
  const r = rig({ gate: { ...gate, executeDeferred: async (_i, _ref, _c, action) => action({ spend: () => ({ method: "deferred", target: "t", requester: "user" }) }) }, registry, policy: { evaluate: () => ({ effect: "allow", tier: 5 }) } });
  t.after(() => r.cleanup());
  await r.handshake();
  r.daemon.register(CONTRACT, 1, { deferred: () => ({ done: true }) });
  r.send({ v: 1, id: "p1", contract: CONTRACT, contractVersion: 1, method: "deferred", payload: { id: "ws-1" }, idempotencyKey: KEY1 });
  assert.equal((await r.inbox.response("p1")).error?.code, "E_INTERNAL");
  assert.equal(calls.issue.length, 0, "no challenge issued, so no prompt");
});
