// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The deferred tier-4 spend through the real daemon, gate, manager and native confirmation (DC-4f): `axis.test/1.defer4`
// is `axis.test/1.spend4` with `approvalSpend: "in-handler"`, so each property is shown against the path it replaces.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { challengeOf, newKey, type Client, type Rig } from "./approvals-rig.js";
import { resolve, setup, waitFor } from "./approvals-helpers.js";

const T = "axis.test";
type Issued = { challengeId: string; key: string };

async function issue(r: Rig, user: Client, method: string, key = newKey()): Promise<Issued & { digest: string; proof: string }> {
  const before = r.nativeConfirms().length;
  const first = await user.call(T, method, { id: "ws-1" }, key);
  assert.equal(first.error?.code, "E_APPROVAL_REQUIRED", method);
  const challenge = challengeOf(first);
  await waitFor(() => r.nativeConfirms().length > before);
  return { challengeId: challenge.challengeId, digest: challenge.digest, key, proof: String(r.nativeConfirms().at(-1)?.["proof"]) };
}
async function approved(r: Rig, user: Client, method: string, key?: string): Promise<Issued> {
  const i = await issue(r, user, method, key);
  assert.equal((await resolve(user, i)).ok, true);
  r.answer(i.challengeId, i.proof, true);
  await waitFor(() => r.approvals.stats().native.entries === 0);
  return i;
}
const spendWith = (user: Client, method: string, i: Issued, key = i.key) => user.call(T, method, { id: "ws-1", approval: { challengeId: i.challengeId } }, key);
const phases = (r: Rig): string[] => r.challengeEvents.filter((e) => e.action === "tier4.execute").map((e) => `${e.outcome}:${String(e.payload["phase"])}`);
const authorised = (r: Rig): number => phases(r).filter((p) => p === "success:authorised").length;

async function rigged(t: TestContext, options: Parameters<typeof setup>[1] = {}) {
  const { r, user } = await setup(t, options);
  return { r, user };
}

test("a call refused before its spend costs nothing: the same approval then succeeds, spent once", async (t) => {
  const { r, user } = await rigged(t);
  const i = await approved(r, user, "defer4");
  r.deferNext("refuse", "spend");
  const refused = await spendWith(user, "defer4", i);
  assert.equal(refused.error?.code, "E_CONFLICT");
  assert.equal(authorised(r), 0, "nothing authorised");
  assert.deepEqual(phases(r), [], "no execute row at all: nothing was spent or completed");
  const done = await spendWith(user, "defer4", i, newKey());
  assert.equal(done.ok, true);
  assert.deepEqual(phases(r), ["success:authorised", "success:completed"]);
  assert.equal(r.runs.length, 2);
  assert.equal(r.runs[1]?.approved, undefined, "the handler gets the spend, not an already spent approval");
  // Spent: a further call is refused before the handler.
  assert.equal((await spendWith(user, "defer4", i, newKey())).error?.code, "E_CONFLICT");
  assert.equal(r.runs.length, 2);
});

test("spent and succeeded: the same answer and the same audit rows as the gate's own spend", async (t) => {
  const old = await rigged(t);
  const neu = await rigged(t);
  const a = await approved(old.r, old.user, "spend4");
  const b = await approved(neu.r, neu.user, "defer4");
  const ra = await spendWith(old.user, "spend4", a);
  const rb = await spendWith(neu.user, "defer4", b);
  assert.deepEqual([rb.ok, rb.result], [ra.ok, ra.result]);
  assert.deepEqual(phases(neu.r), phases(old.r));
  assert.deepEqual(neu.r.spends, [{ spent: true }]);
});

test("spent, then the action fails (a failed commit): the approval is burned, the completion row says error, a retry needs a fresh approval", async (t) => {
  const { r, user } = await rigged(t);
  const i = await approved(r, user, "defer4");
  r.deferNext("spend-then-fail");
  const failed = await spendWith(user, "defer4", i);
  assert.equal(failed.error?.code, "E_INTERNAL");
  assert.deepEqual(phases(r), ["success:authorised", "error:completed"]);
  const completion = r.challengeEvents.at(-1);
  assert.equal(completion?.outcome, "error");
  assert.equal(completion?.payload["ref"], r.challengeEvents.find((e) => e.payload["phase"] === "authorised")?.payload["ref"], "the completion names the consumed challenge");
  assert.equal((await spendWith(user, "defer4", i, newKey())).error?.code, "E_CONFLICT", "burned");
});

test("a handler that answers success without spending is refused (E_INTERNAL), and its approval was never spent", async (t) => {
  const { r, user } = await rigged(t);
  const i = await approved(r, user, "defer4");
  r.deferNext("no-spend");
  assert.equal((await spendWith(user, "defer4", i)).error?.code, "E_INTERNAL");
  assert.equal(authorised(r), 0);
  assert.deepEqual(phases(r), [], "no completion row either: nothing was spent");
});

test("a spend kept past its call cannot be used: the handle is closed when the action ends", async (t) => {
  const { r, user } = await rigged(t);
  const i = await approved(r, user, "defer4");
  r.deferNext("refuse-keep");
  assert.equal((await spendWith(user, "defer4", i)).error?.code, "E_CONFLICT");
  assert.equal(r.kept.length, 1);
  assert.throws(() => r.kept[0]?.());
  assert.equal(authorised(r), 0);
  assert.equal((await spendWith(user, "defer4", i, newKey())).ok, true, "the approval itself is still good");
});

test("a second spend in one call throws and writes nothing", async (t) => {
  const { r, user } = await rigged(t);
  const i = await approved(r, user, "defer4");
  r.deferNext("spend-twice");
  assert.equal((await spendWith(user, "defer4", i)).ok, true);
  assert.deepEqual(r.spends, [{ spent: true }, { spent: false, error: "E_CONFLICT", kind: "ApprovalError" }], "the gate's closed refusal, never the manager's own error");
  assert.equal(authorised(r), 1);
});

test("a cancel after the gate's checks and before the handler's spend withdraws the approval: the spend then refuses", async (t) => {
  const { r, user } = await rigged(t);
  const i = await approved(r, user, "defer4");
  let release!: () => void;
  const held = new Promise<void>((res) => (release = res));
  let reached = false;
  r.holdNextRun(async () => {
    reached = true;
    await held;
  });
  user.send(T, "defer4", { id: "ws-1", approval: { challengeId: i.challengeId } }, "c1", i.key);
  await waitFor(() => reached);
  user.port.postMessage({ v: 1, cancel: "c1" });
  await waitFor(() => r.challengeEvents.some((e) => e.payload["phase"] === "withdraw"), 60_000, "the withdraw");
  release();
  await waitFor(() => r.spends.length === 1);
  assert.deepEqual(r.spends, [{ spent: false, error: "E_CONFLICT" }]);
  assert.equal(authorised(r), 0);
});

test("a replay from another connection costs a fresh approval on both paths, and never runs the handler again", async (t) => {
  for (const method of ["spend4", "defer4"]) {
    const { r, user } = await rigged(t);
    const first = await approved(r, user, method);
    assert.equal((await spendWith(user, method, first)).ok, true);
    const other = await r.connect("user#conn-2#win-1");
    const second = await approved(r, other, method, first.key);
    const replay = await spendWith(other, method, second, first.key);
    assert.deepEqual([replay.ok, replay.result], [true, { done: true }], method);
    assert.equal(r.runs.length, 1, `${method}: the handler ran once`);
    assert.equal(authorised(r), 2, `${method}: the replay spent its own approval`);
    // Same connection: the stored reply before any approval.
    const n = r.challengeEvents.length;
    assert.equal((await spendWith(user, method, first)).ok, true);
    assert.equal(r.challengeEvents.length, n, `${method}: a same-connection replay touches no approval`);
  }
});

test("the flag below tier 4 is refused BEFORE a challenge is issued: the user is never asked, the handler never runs", async (t) => {
  const { r, user } = await rigged(t);
  const first = await user.call(T, "defer3", { id: "ws-1" }, newKey());
  assert.equal(first.error?.code, "E_INTERNAL");
  assert.equal(r.challengeEvents.filter((e) => e.payload["phase"] === "issued").length, 0, "no challenge, no prompt");
  assert.equal(r.nativeConfirms().length, 0);
  assert.equal(r.runs.length, 0);
});

test("the gate's deferred spend refuses a tier below 4 before preparing anything", async (t) => {
  const { r } = await rigged(t);
  const input = { tier: 3 } as Parameters<NonNullable<Rig["approvals"]["gate"]["executeDeferred"]>>[0];
  await assert.rejects(r.approvals.gate.executeDeferred!(input, { challengeId: "A".repeat(43) }, { target: "t", contentDigest: "0".repeat(64) }, async () => 1), (e: unknown) => (e as { code?: string }).code === "E_INVALID_ARGUMENT");
  assert.equal(r.challengeEvents.length, 0);
});

test("a handler that swallows a REFUSED spend and answers success is refused (E_INTERNAL); the refusal has its closing row", async (t) => {
  const { r, user } = await rigged(t);
  const i = await approved(r, user, "defer4");
  r.deferNext("swallow");
  const res = await spendWith(user, "defer4", i);
  assert.equal(res.error?.code, "E_INTERNAL");
  assert.deepEqual(r.spends, [{ spent: false, error: "E_CONFLICT" }]);
  assert.equal(authorised(r), 0);
  assert.ok(r.challengeEvents.some((e) => e.payload["phase"] === "spend_refused" && e.payload["reason"] === "token_expired"), "the refusal is in the audit");
  assert.ok(r.rpcEvents.some((e) => e.payload["reason"] === "approval_not_spent"));
});

test("a spend kept past a SUCCESS that spent nothing: E_INTERNAL, and the later spend is refused", async (t) => {
  const { r, user } = await rigged(t);
  const i = await approved(r, user, "defer4");
  r.deferNext("keep-success");
  assert.equal((await spendWith(user, "defer4", i)).error?.code, "E_INTERNAL");
  assert.equal(r.kept.length, 1);
  assert.throws(() => r.kept[0]?.());
  assert.equal(authorised(r), 0);
});

test("the deferred path makes execute's own checks first: a challenge issued at tier 3 is refused at tier 4 before anything is prepared", async (t) => {
  const { requestDigest } = await import("@axis/daemon");
  const { r } = await rigged(t);
  const conn = "conn-1".padEnd(22, "_");
  const base = {
    identity: { actor: "user", actorId: "user-id", connectionId: conn, windowId: "win-1", trusted: true, clientKind: "desktop" },
    actor: "user", connectionId: conn, requestId: "q1", correlationId: "c1", contract: "axis.test", contractVersion: 1, method: "defer4",
    args: { id: "ws-1" }, digest: requestDigest("axis.test", 1, "defer4", { id: "ws-1" }), signal: new AbortController().signal,
  };
  const content = { target: "request:x", contentDigest: "0".repeat(64) };
  const c = await r.approvals.gate.issue({ ...base, tier: 3 } as never, content);
  const n = r.challengeEvents.filter((e) => e.action === "tier4.execute").length;
  let ran = false;
  await assert.rejects(
    r.approvals.gate.executeDeferred!({ ...base, tier: 4 } as never, { challengeId: c.challengeId }, content, async () => void (ran = true)),
    (e: unknown) => (e as { code?: string }).code === "E_CONFLICT",
  );
  assert.equal(ran, false);
  assert.equal(r.challengeEvents.filter((e) => e.action === "tier4.execute").length, n, "nothing prepared: no execute row");
});

test("a successful deferred spend forgets the challenge: its issued tier is kept BEFORE the spend and gone AFTER it", async (t) => {
  const { requestDigest } = await import("@axis/daemon");
  const { r, user } = await rigged(t);
  const i = await approved(r, user, "defer4");
  const conn = "conn-1".padEnd(22, "_");
  // A call claiming tier 3 for this challenge: while the gate still knows it was issued at 4, it refuses before the manager
  // is asked (no execute row); once forgotten, the manager is asked and writes its own refusal row.
  const claim = () => r.approvals.gate.execute(
    { identity: { actor: "user", actorId: "user-id", connectionId: conn, windowId: "win-1", trusted: true, clientKind: "desktop" }, actor: "user", connectionId: conn, requestId: "q", correlationId: "c", contract: "axis.test", contractVersion: 1, method: "defer4", tier: 3, args: { id: "ws-1" }, digest: requestDigest("axis.test", 1, "defer4", { id: "ws-1" }), signal: new AbortController().signal } as never,
    { challengeId: i.challengeId }, { target: "request:x", contentDigest: "0".repeat(64) }, async () => 1,
  );
  const executeRows = (): number => r.challengeEvents.filter((e) => e.action === "tier4.execute").length;
  await assert.rejects(claim(), (e: unknown) => (e as { code?: string }).code === "E_CONFLICT");
  assert.equal(executeRows(), 0, "before: refused by the gate's own record, nothing asked of the manager");
  assert.equal((await spendWith(user, "defer4", i)).ok, true);
  const after = executeRows();
  await assert.rejects(claim());
  assert.equal(executeRows(), after + 1, "after: the gate no longer knows the challenge, so the manager answers (and audits)");
  assert.equal(r.approvals.stats().pending, 0);
});

