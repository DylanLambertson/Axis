// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The deferred spend (`prepare`, then a synchronous `spend`), against `consume`: the same checks with the same audit rows
// before the spend, and a spend that re-reads the record.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChallengeManager } from "../src/index.js";
import { preparedSpend } from "../src/spend.js";
import type { Record_ } from "../src/types.js";
import { CALLER, CHANGED, approve, code, internal, issue, run, setup } from "./helpers.js";

type Setup = ReturnType<typeof setup>;

/** The rows of a run, without what differs between two managers (the record's ref and the target hash are equal anyway). */
const rows = (s: Setup): unknown[] => s.events.map((e) => ({ action: e.action, outcome: e.outcome, payload: { ...e.payload, ref: "-" } }));

/** The paths before a spend, each in a fresh manager: what state the challenge is in when the call arrives. */
type Arranged = { id: string; caller?: typeof CALLER | { actor: string; connectionId: string }; context?: Record<string, unknown> };
const SCENARIOS: Record<string, (s: Setup) => Arranged | Promise<Arranged>> = {
  "confirmed": (s) => ({ id: approve(s.manager, issue(s.manager)) }),
  "pending (not resolved)": (s) => ({ id: issue(s.manager).challenge.challengeId }),
  "awaiting the native dialog": (s) => {
    const i = issue(s.manager);
    s.manager.resolve({ actor: "user", windowId: "window-1" }, { challengeId: i.challenge.challengeId, decision: "approve", digest: i.challenge.digest });
    return { id: i.challenge.challengeId };
  },
  "denied": (s) => {
    const i = issue(s.manager);
    s.manager.resolve({ actor: "user", windowId: "window-1" }, { challengeId: i.challenge.challengeId, decision: "deny", digest: i.challenge.digest });
    return { id: i.challenge.challengeId };
  },
  "token expired": (s) => {
    const id = approve(s.manager, issue(s.manager));
    s.clock.t += 30_001;
    return { id };
  },
  "another caller": (s) => ({ id: approve(s.manager, issue(s.manager)), caller: { actor: "user", connectionId: "conn-2" } }),
  "another method": (s) => ({ id: approve(s.manager, issue(s.manager)), context: { method: "remove" } }),
  "the content changed": (s) => ({ id: approve(s.manager, issue(s.manager)), context: { currentContentDigest: CHANGED } }),
  "withdrawn": (s) => {
    const i = issue(s.manager);
    s.manager.withdraw(i.challenge.challengeId, CALLER);
    return { id: i.challenge.challengeId };
  },
  "already spent": async (s) => {
    const id = approve(s.manager, issue(s.manager));
    await s.manager.consume(id, CALLER, run, () => 1);
    return { id };
  },
};

const outcome = async (f: () => Promise<unknown>): Promise<string> => {
  try {
    await f();
    return "ok";
  } catch (e) {
    return `${(e as { code?: string }).code}`;
  }
};

test("the state-machine table: prepare+spend answers and audits exactly as consume, path by path", async () => {
  for (const [name, arrange] of Object.entries(SCENARIOS)) {
    const old = setup();
    const neu = setup();
    const a = await arrange(old);
    const b = await arrange(neu);
    const before = [old.events.length, neu.events.length];
    let ranOld = 0;
    let ranNew = 0;
    const gotOld = await outcome(() => old.manager.consume(a.id, a.caller ?? CALLER, { ...run, ...a.context }, () => void ranOld++));
    const gotNew = await outcome(async () => {
      const h = neu.manager.prepare(b.id, b.caller ?? CALLER, { ...run, ...b.context });
      h.spend();
      ranNew++;
      h.succeeded();
    });
    assert.equal(gotNew, gotOld, `${name}: the answer`);
    assert.equal(ranNew, ranOld, `${name}: the action ran`);
    assert.deepEqual(rows(neu).slice(before[1]), rows(old).slice(before[0]), `${name}: the audit rows`);
    // And afterwards the challenge is in the same state: a second consume answers the same on both.
    const againOld = await outcome(() => old.manager.consume(a.id, a.caller ?? CALLER, { ...run, ...a.context }, () => 1));
    const againNew = await outcome(() => neu.manager.consume(b.id, b.caller ?? CALLER, { ...run, ...b.context }, () => 1));
    assert.equal(againNew, againOld, `${name}: the state left behind`);
  }
});

test("prepare spends nothing: a handle never spent leaves the challenge CONFIRMED, retryable, and expiring as usual", async () => {
  const s = setup();
  const id = approve(s.manager, issue(s.manager));
  const h = s.manager.prepare(id, CALLER, run);
  h.close();
  assert.equal(s.events.filter((e) => e.payload["phase"] === "authorised").length, 0);
  assert.equal(await s.manager.consume(id, CALLER, run, () => 7), 7, "the same approval is still good");
  const late = approve(s.manager, issue(s.manager));
  s.manager.prepare(late, CALLER, run).close();
  s.clock.t += 30_001;
  await assert.rejects(s.manager.consume(late, CALLER, run, () => 1), code("E_CONFLICT"), "it expires as usual");
});

test("spend is single-use: a second spend or one after close throws and audits nothing", () => {
  const s = setup();
  const h = s.manager.prepare(approve(s.manager, issue(s.manager)), CALLER, run);
  assert.deepEqual(h.spend(), { method: "discard", target: "workspace:ws-1", requester: "user" });
  assert.equal(h.spent, true);
  const n = s.events.length;
  assert.throws(() => h.spend(), code("E_CONFLICT"));
  assert.equal(s.events.length, n, "no second row");
  const c = s.manager.prepare(approve(s.manager, issue(s.manager)), CALLER, run);
  c.close();
  assert.throws(() => c.spend(), code("E_CONFLICT"));
  assert.equal(c.spent, false);
});

test("the completion is recorded once, on success or failure, as consume records it", () => {
  const s = setup();
  const h = s.manager.prepare(approve(s.manager, issue(s.manager)), CALLER, run);
  h.spend();
  h.succeeded();
  assert.throws(() => h.succeeded(), code("E_INTERNAL"));
  const f = s.manager.prepare(approve(s.manager, issue(s.manager)), CALLER, run);
  f.spend();
  assert.throws(() => f.failed(new Error("/secret/path")), internal(true));
  assert.equal(s.events.at(-1)?.outcome, "error");
  assert.ok(!JSON.stringify(s.events.at(-1)).includes("/secret/path"));
  s.failWhen((e) => e.payload["phase"] === "completed");
  const g = s.manager.prepare(approve(s.manager, issue(s.manager)), CALLER, run);
  g.spend();
  assert.throws(() => g.succeeded(), internal(true), "an unaudited completion says the action ran");
});

test("a challenge with no native confirmation (below tier 4) is refused at prepare, and burned", async () => {
  const s = setup();
  const id = approve(s.manager, issue(s.manager, { tier: 3 }));
  assert.throws(() => s.manager.prepare(id, CALLER, run), code("E_POLICY_DENIED"));
  assert.equal(s.events.at(-1)?.payload["reason"], "not_native");
  await assert.rejects(s.manager.consume(id, CALLER, run, () => 1), code("E_CONFLICT"), "burned");
  // consume itself still serves tier 3 as before.
  const t3 = setup();
  assert.equal(await t3.manager.consume(approve(t3.manager, issue(t3.manager, { tier: 3 })), CALLER, run, () => 3), 3);
});

/** Every change that can reach a prepared record between prepare and spend: each one makes the spend refuse. */
const BETWEEN: Record<string, (m: ChallengeManager, s: Setup, id: string) => void> = {
  "withdrawn by its caller": (m, _s, id) => void m.withdraw(id, CALLER),
  "its connection closed": (m) => void m.withdrawConnection("conn-1"),
  "spent by another call": (m, _s, id) => void m.consume(id, CALLER, run, () => 1),
  "spent by another prepared handle": (m, _s, id) => void m.prepare(id, CALLER, run).spend(),
  "its token expired and was swept": (m, s) => {
    s.clock.t += 30_001;
    m.outstanding();
  },
  "its token expired, not yet swept": (_m, s) => void (s.clock.t += 30_001),
  "burned by a call for another request": (m, _s, id) => assert.throws(() => m.prepare(id, CALLER, { ...run, method: "remove" })),
  "burned by a call whose content changed": (m, _s, id) => assert.throws(() => m.prepare(id, CALLER, { ...run, currentContentDigest: CHANGED })),
  "the clock failed": (m, s) => {
    const t = s.clock.t;
    s.clock.t = Number.NaN;
    assert.throws(() => m.outstanding());
    s.clock.t = t;
  },
};

test("spend re-reads the record: every change between prepare and spend refuses it, and nothing is authorised", () => {
  for (const [name, change] of Object.entries(BETWEEN)) {
    const s = setup();
    const id = approve(s.manager, issue(s.manager));
    const h = s.manager.prepare(id, CALLER, run);
    change(s.manager, s, id);
    const authorised = s.events.filter((e) => e.payload["phase"] === "authorised").length;
    assert.throws(() => h.spend(), code("E_CONFLICT"), name);
    assert.equal(h.spent, false, name);
    assert.equal(s.events.filter((e) => e.payload["phase"] === "authorised").length, authorised, `${name}: no authorised row from this handle`);
  }
});

test("two handles on one approval: exactly one spends", () => {
  const s = setup();
  const id = approve(s.manager, issue(s.manager));
  const a = s.manager.prepare(id, CALLER, run);
  const b = s.manager.prepare(id, CALLER, run);
  a.spend();
  assert.throws(() => b.spend(), code("E_CONFLICT"));
  assert.equal(s.events.filter((e) => e.payload["phase"] === "authorised").length, 1);
});

test("a deferred spend refuses a record whose generation, caller, request or content binding changed, even still CONFIRMED", () => {
  const base = (): Record_ => ({
    ref: "r", requester: "user", connectionId: "c", windowId: "w", contract: "x", version: 1, method: "m", target: "t",
    requestDigest: "q".repeat(64), digest: "d".repeat(64), tier: 4, native: true, expiresAt: 1e9, wallExpiresAt: 1e9,
    nativeProof: null, proofTaken: false, state: "CONFIRMED", tokenExpiresAt: 1e9, endedAt: 0, generation: 5,
  });
  const site = (rec: Record_, live = true) => ({
    rec, deferred: true, live: () => live, mono: () => 0, last: () => 0, emit: () => undefined, expire: () => undefined,
    bound: { generation: 5, actor: "user", connectionId: "c", requestDigest: "q".repeat(64), digest: "d".repeat(64) },
  });
  assert.doesNotThrow(() => preparedSpend(site(base())).spend(), "unchanged: spent");
  for (const [name, change] of [
    ["the generation", { generation: 6 }],
    ["the requester", { requester: "plugin:p" }],
    ["the connection", { connectionId: "c2" }],
    ["the request digest", { requestDigest: "z".repeat(64) }],
    ["the challenge digest", { digest: "e".repeat(64) }],
  ] as const) {
    assert.throws(() => preparedSpend(site({ ...base(), ...change } as Record_)).spend(), code("E_CONFLICT"), name);
  }
  assert.throws(() => preparedSpend(site(base(), false)).spend(), code("E_CONFLICT"), "no longer stored");
  const expired = { ...site(base()), mono: () => 1e9 };
  assert.throws(() => preparedSpend(expired).spend(), code("E_CONFLICT"), "the token's deadline");
  // consume's own spend runs straight after its checks and does not re-read.
  assert.doesNotThrow(() => preparedSpend({ ...site({ ...base(), generation: 9 }), deferred: false }).spend());
});

test("every state-changing path bumps the record's generation (a runtime proof through the test-only accessor)", async () => {
  const { recordOf } = await import("../src/testing.js");
  const WIN_CALLER = { actor: "user", windowId: "window-1" } as const;
  /** Runs `change` on a fresh challenge brought to `from`, and answers whether its generation went up. */
  const bumps = async (from: "pending" | "awaiting" | "confirmed", change: (s: ReturnType<typeof setup>, id: string, proof: string | null, digest: string) => unknown, tier: 3 | 4 = 4): Promise<boolean> => {
    const s = setup({ ttl: 60_000 });
    const i = issue(s.manager, { tier });
    const id = i.challenge.challengeId;
    if (from !== "pending") s.manager.resolve(WIN_CALLER, { challengeId: id, decision: "approve", digest: i.challenge.digest });
    if (from === "confirmed" && i.nativeProof !== null) s.manager.confirmNative({ windowId: "window-1" }, { challengeId: id, proof: i.nativeProof, confirmed: true });
    const view = recordOf(s.manager, id);
    assert.ok(view !== undefined);
    const before = view.generation;
    try {
      await change(s, id, i.nativeProof, i.challenge.digest);
    } catch {
      // a refusal still changes the state where it ends the challenge
    }
    return view.generation > before;
  };
  const paths: Array<[string, "pending" | "awaiting" | "confirmed", (s: ReturnType<typeof setup>, id: string, proof: string | null, digest: string) => unknown, (3 | 4)?]> = [
    ["resolve approves (to AWAITING_NATIVE)", "pending", (s, id, _p, digest) => s.manager.resolve(WIN_CALLER, { challengeId: id, decision: "approve", digest })],
    ["resolve approves a tier-3 challenge (confirm)", "pending", (s, id, _p, digest) => s.manager.resolve(WIN_CALLER, { challengeId: id, decision: "approve", digest }), 3],
    ["resolve denies", "pending", (s, id, _p, digest) => s.manager.resolve(WIN_CALLER, { challengeId: id, decision: "deny", digest })],
    ["resolve with another digest (burn)", "pending", (s, id) => s.manager.resolve(WIN_CALLER, { challengeId: id, decision: "approve", digest: "0".repeat(64) })],
    ["native confirmation (confirm)", "awaiting", (s, id, proof) => s.manager.confirmNative({ windowId: "window-1" }, { challengeId: id, proof: String(proof), confirmed: true })],
    ["native cancel (deny)", "awaiting", (s, id, proof) => s.manager.confirmNative({ windowId: "window-1" }, { challengeId: id, proof: String(proof), confirmed: false })],
    ["native with a wrong proof (burn)", "awaiting", (s, id) => s.manager.confirmNative({ windowId: "window-1" }, { challengeId: id, proof: "x".repeat(43), confirmed: true })],
    ["consume (spend)", "confirmed", (s, id) => s.manager.consume(id, CALLER, run, () => 1)],
    ["prepare + spend", "confirmed", (s, id) => s.manager.prepare(id, CALLER, run).spend()],
    ["consume of another request (burn)", "confirmed", (s, id) => s.manager.consume(id, CALLER, { ...run, method: "remove" }, () => 1)],
    ["consume with changed content (burn)", "confirmed", (s, id) => s.manager.consume(id, CALLER, { ...run, currentContentDigest: CHANGED }, () => 1)],
    ["prepare of a tier-3 challenge (burn)", "confirmed", (s, id) => s.manager.prepare(id, CALLER, run), 3],
    ["the token expired at use", "confirmed", (s, id) => ((s.clock.t += 30_001), s.manager.consume(id, CALLER, run, () => 1))],
    ["the token expired at the sweep", "confirmed", (s) => ((s.clock.t += 30_001), s.manager.outstanding())],
    ["an open challenge expired at the sweep", "pending", (s) => ((s.clock.t += 60_001), s.manager.outstanding())],
    ["withdraw (drop)", "pending", (s, id) => s.manager.withdraw(id, CALLER)],
    ["withdraw of a confirmed one past its token", "confirmed", (s, id) => ((s.clock.t += 30_001), s.manager.withdraw(id, CALLER))],
    ["the connection closed", "confirmed", (s) => s.manager.withdrawConnection("conn-1")],
    ["the clock failed", "confirmed", (s) => {
      const t = s.clock.t;
      s.clock.t = Number.NaN;
      try {
        s.manager.outstanding();
      } finally {
        s.clock.t = t;
      }
    }],
  ];
  for (const [name, from, change, tier] of paths) assert.equal(await bumps(from, change, tier ?? 4), true, name);
  // The sweep's drop of an ENDED record (two TTLs after its end) bumps too, though nothing can spend it any more.
  const s = setup({ ttl: 60_000 });
  const i = issue(s.manager);
  s.manager.resolve(WIN_CALLER, { challengeId: i.challenge.challengeId, decision: "deny", digest: i.challenge.digest });
  const view = recordOf(s.manager, i.challenge.challengeId);
  const ended = view?.generation ?? -1;
  s.clock.t += 120_001;
  s.manager.outstanding();
  assert.equal(recordOf(s.manager, i.challenge.challengeId), undefined, "dropped");
  assert.ok((view?.generation ?? -1) > ended, "the drop bumped it");
  // A read changes nothing: no bump without a state change.
  const r = setup();
  const k = issue(r.manager);
  const kv = recordOf(r.manager, k.challenge.challengeId);
  const g = kv?.generation;
  r.manager.outstanding();
  assert.equal(kv?.generation, g);
});

test("the test-only accessor is not part of the package's main entry", async () => {
  const main = await import("../src/index.js");
  for (const name of ["recordOf", "RECORDS", "generationOf"]) assert.equal(Object.hasOwn(main, name), false, name);
});

test("a completion only for a handle that spent, once: succeeded or failed without a spend, or failed twice, throw", () => {
  const s = setup();
  const unspent = s.manager.prepare(approve(s.manager, issue(s.manager)), CALLER, run);
  const n = s.events.length;
  assert.throws(() => unspent.succeeded(), code("E_INTERNAL"));
  assert.throws(() => unspent.failed(new Error("x")), code("E_INTERNAL"));
  assert.equal(s.events.length, n, "no forged completion row");
  const spent = s.manager.prepare(approve(s.manager, issue(s.manager)), CALLER, run);
  spent.spend();
  assert.throws(() => spent.failed(new Error("x")), internal(true));
  assert.throws(() => spent.failed(new Error("again")), code("E_INTERNAL"));
  assert.equal(s.events.filter((e) => e.payload["phase"] === "completed").length, 1, "one completion row");
});

test("a refused deferred spend can be recorded again after its caller's rollback, once; a successful one records nothing more", () => {
  const s = setup();
  const id = approve(s.manager, issue(s.manager));
  const h = s.manager.prepare(id, CALLER, run);
  s.clock.t += 30_001; // the token expires between prepare and spend
  assert.throws(() => h.spend(), code("E_CONFLICT"));
  const before = s.events.length;
  h.recordRefusal();
  h.recordRefusal();
  const added = s.events.slice(before);
  assert.deepEqual(added.map((e) => [e.outcome, e.payload["phase"], e.payload["reason"]]), [["denied", "spend_refused", "token_expired"]]);
  const ok = s.manager.prepare(approve(s.manager, issue(s.manager)), CALLER, run);
  ok.spend();
  const n = s.events.length;
  ok.recordRefusal();
  assert.equal(s.events.length, n);
  // A spend refused because the record changed: the same closing row, with its reason.
  const w = approve(s.manager, issue(s.manager));
  const g = s.manager.prepare(w, CALLER, run);
  s.manager.withdraw(w, CALLER);
  assert.throws(() => g.spend(), code("E_CONFLICT"));
  g.recordRefusal();
  assert.deepEqual([s.events.at(-1)?.payload["phase"], s.events.at(-1)?.payload["reason"]], ["spend_refused", "not_live"]);
});
