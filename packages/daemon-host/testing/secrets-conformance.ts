// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
/**
 * TEST ONLY: the conformance list of main's secret store (ticket PV-N0c-2, `docs/design/secret-broker-main.md` §4), as two
 * harnesses run against a "main" the caller supplies:
 * - **Raw main** (`RAW_SCENARIOS`, this file): requests sent straight to main's `handle`, without the daemon's ordering, on a
 *   virtual clock, with the start and settlement of each held step observed. Every answer goes through the real control
 *   boundary (`@axis/protocol`'s `inspectMessage` and the control client's inbound schema).
 * - **End to end** (`END_TO_END_SCENARIOS`, `secrets-conformance-e2e.ts`): each scenario through the daemon's REAL backend,
 *   control client and mux, on real timers with short budgets.
 *
 * `daemon-host` runs both against `FakeSecretsMain`; `apps/desktop` runs both against the real store, real files and a fake
 * asynchronous `safeStorage`. A scenario the model cannot express is marked `realOnly` with its reason, and skipped for it.
 * Rows 8 and 9 (the startup reveal and the weak record's read) are the composition's, not main's: they run with the flip's
 * gate 7 (§5), not here.
 *
 * Reached from `apps/desktop` only through the `test` export condition (`@axis/daemon-host/testing/secrets-conformance`), so a
 * production bundle cannot resolve it (`apps/desktop/test/bundle.test.mjs`).
 */
import assert from "node:assert/strict";
import { inspectMessage } from "@axis/protocol";
import { inboundMessageSchema } from "../src/control/messages.js";
import type { SecretMeta } from "../src/control/secrets-messages.js";

export interface ConformanceTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** A step of an operation main can be held in: the cipher call, or the record write. */
export type HeldStep = "cipher" | "write";

export interface Hold {
  /** Resolves once the held step started. */
  readonly started: Promise<void>;
  isStarted(): boolean;
  /** Lets the step go on; it then settles normally. */
  release(): void;
}

export interface MainUnderTest {
  /** Main's request handler: one control message in, at most one answer. */
  handle(message: Record<string, unknown>, reply: (answer: unknown) => void): void;
  /** Holds the NEXT `step` of an operation on `name` once it starts, until released. */
  hold(step: HeldStep, name: string): Hold;
  /** The stored record of `name` as comparable text (bytes and metadata), or null when none exists. */
  snapshot(name: string): Promise<string | null>;
  /** How many record writes started. */
  writes(): number;
  /** Places a record of `name` whose ciphertext is under Chromium's fixed key (`v10`), with `meta` as its stored metadata. */
  placeWeak(name: string, secret: string, meta: SecretMeta): Promise<void>;
  /** Makes the next write of `name` land, then fail (a folder sync that fails after the rename). */
  failAfterWrite(name: string): void;
  /** Lets a readiness held by `holdReady` settle (ready, protected); nothing otherwise. */
  releaseReady(): void;
  /** True when no file or cipher call is in flight other than a held one: the barrier `settle` waits for. */
  quiet(): boolean;
}

export interface MainFactory {
  /** "fake" or "real", for the test titles. */
  readonly label: string;
  /** False for a model: `realOnly` scenarios are skipped for it. */
  readonly real: boolean;
  /** `holdReady`: main's readiness (its availability call and probe) does not settle until `releaseReady()`. */
  create(options: { readonly timers: ConformanceTimers; readonly slowMs: number; readonly fastMs: number; readonly holdReady?: boolean }): Promise<MainUnderTest>;
}

export interface Scenario {
  /** The §4 row, e.g. "1a". */
  readonly row: string;
  readonly title: string;
  /** Why the model cannot run it; the real store always does. */
  readonly realOnly?: string;
  run(factory: MainFactory): Promise<void>;
}

export const SECRET = "conformance-secret-0001";
export const OTHER = "conformance-secret-0002";
export const META = Object.freeze({ storedAt: 5, backend: "gnome_libsecret", protection: "os_protected", weakConsent: false } as const);
/** Main's budgets (§3.4): 60 s for `get` and `put` on Linux, 5 s for the rest. */
export const SLOW_MS = 60_000;
export const FAST_MS = 5_000;

/** A virtual clock: `advance` runs every timer due, in order. */
export function virtualClock(): ConformanceTimers & { advance(ms: number): void } {
  let now = 0;
  let id = 0;
  const q = new Map<number, { at: number; fn: () => void }>();
  return {
    set: (fn, ms) => (q.set(++id, { at: now + ms, fn }), id),
    clear: (h) => void q.delete(h as number),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...q].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (due === undefined) break;
        q.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
  };
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
/** Lets real file and cipher work run (a few real milliseconds), without advancing the virtual clock. */
export async function settle(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) await tick();
  await new Promise((r) => setTimeout(r, 5));
  for (let i = 0; i < rounds; i++) await tick();
}
export async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 2));
  assert.ok(cond(), what);
}

type Answer = { readonly type: string; readonly requestId: string; readonly ok: boolean; readonly error?: string; readonly value?: Record<string, unknown> };

/** One raw-main session: a main on a virtual clock, its answers checked at the control boundary as they arrive. */
export async function rawSession(factory: MainFactory, options: { readonly ready?: boolean } = {}) {
  const ready = options.ready ?? true;
  const clock = virtualClock();
  const main = await factory.create({ timers: clock, slowMs: SLOW_MS, fastMs: FAST_MS, holdReady: !ready });
  const answers = new Map<string, Answer>();
  const problems: string[] = [];
  let n = 0;
  const ask = (message: Record<string, unknown>): string => {
    const requestId = `q${++n}`;
    main.handle({ ...message, requestId }, (a) => {
      const inspected = inspectMessage(a);
      if (!inspected.ok) problems.push(`${requestId}: ${inspected.reason}`);
      if (!inboundMessageSchema.safeParse(a).success) problems.push(`${requestId}: refused by the inbound schema`);
      if (answers.has(requestId)) problems.push(`${requestId}: answered twice`);
      answers.set(requestId, a as Answer);
    });
    return requestId;
  };
  const s = {
    main,
    clock,
    ask,
    put: (name: string, secret = SECRET, meta: SecretMeta = META) => ask({ type: "secrets.put", name, secret, meta }),
    get: (name: string) => ask({ type: "secrets.get", name }),
    meta: (name: string) => ask({ type: "secrets.meta", name }),
    list: () => ask({ type: "secrets.list" }),
    info: () => ask({ type: "secrets.info" }),
    answered: (id: string) => answers.has(id),
    answer: async (id: string): Promise<Answer> => {
      await until(() => answers.has(id), `${id} answered`);
      assert.deepEqual(problems, [], "every answer passes the control boundary");
      return answers.get(id) as Answer;
    },
    error: async (id: string): Promise<string> => {
      const a = await s.answer(id);
      return a.ok ? "ok" : (a.error as string);
    },
    done: () => assert.deepEqual(problems, [], "every answer passes the control boundary"),
    /** Waits until main is quiet (no call in flight but held ones), however slow the host: a barrier, not a guess at a delay. */
    settle: async (): Promise<void> => {
      for (let i = 0; i < 3; i++) {
        await settle();
        await until(() => main.quiet(), "main is quiet");
      }
    },
  };
  // Readiness first (the real store waits for it once per process, outside the slots): the scenarios start from a ready main.
  if (ready) assert.equal((await s.answer(s.info())).ok, true, "main is ready");
  return s;
}

const protectionOf = (a: Answer): unknown => (a.value?.["meta"] as { protection?: unknown } | undefined)?.protection;

export const RAW_SCENARIOS: readonly Scenario[] = [
  {
    row: "1a",
    title: "a put whose write started is held past its budget; a later get for the name starts after the write settled and sees the record",
    async run(f) {
      const s = await rawSession(f);
      const h = s.main.hold("write", "c1");
      const p = s.put("c1");
      await h.started;
      s.clock.advance(SLOW_MS);
      assert.equal(await s.error(p), "failed", "answered failed at its budget");
      const g = s.get("c1");
      await s.settle();
      assert.equal(s.answered(g), false, "the get waits behind the running put");
      h.release();
      const a = await s.answer(g);
      assert.equal(a.ok && (a.value as { secret?: unknown }).secret, SECRET, "the landed record");
      s.done();
    },
  },
  {
    row: "1b",
    title: "a put whose encrypt is held past its budget writes nothing; a get arriving meanwhile starts after the encrypt settled",
    realOnly: "the model has one work step per operation; a cipher step before the write is the real store's",
    async run(f) {
      const s = await rawSession(f);
      const h = s.main.hold("cipher", "c1");
      const p = s.put("c1");
      await h.started;
      s.clock.advance(SLOW_MS);
      assert.equal(await s.error(p), "failed");
      const g = s.get("c1");
      await s.settle();
      assert.equal(s.answered(g), false, "the get waits behind the held encrypt");
      h.release();
      assert.equal(await s.error(g), "not_found");
      assert.deepEqual([s.main.writes(), await s.main.snapshot("c1")], [0, null], "nothing written");
      s.done();
    },
  },
  {
    row: "2",
    title: "a put answered failed while it waited never runs",
    async run(f) {
      const s = await rawSession(f);
      const h = s.main.hold("write", "c1");
      const first = s.put("c1", SECRET);
      await h.started;
      const second = s.put("c1", OTHER);
      s.clock.advance(SLOW_MS);
      assert.deepEqual([await s.error(first), await s.error(second)], ["failed", "failed"]);
      h.release();
      await s.settle();
      const a = await s.answer(s.get("c1"));
      assert.equal((a.value as { secret?: unknown }).secret, SECRET, "the waiting put's value was never written");
      assert.equal(s.main.writes(), 1);
      s.done();
    },
  },
  {
    row: "3",
    title: "only failed may mean maybe written: a refused put leaves the record's bytes and metadata unchanged",
    async run(f) {
      const s = await rawSession(f);
      assert.equal(await s.error(s.put("c1")), "ok");
      const before = await s.main.snapshot("c1");
      for (const meta of [{ ...META, backend: "kwallet6" as const }, { ...META, protection: "none" as const }]) assert.equal(await s.error(s.put("c1", OTHER, meta)), "refused", JSON.stringify(meta));
      assert.equal(await s.main.snapshot("c1"), before);
      s.done();
    },
  },
  {
    row: "4",
    title: "a put whose meta.backend or meta.protection is not where main would write is refused and never written",
    async run(f) {
      const s = await rawSession(f);
      for (const meta of [{ ...META, backend: "kwallet6" as const }, { ...META, protection: "none" as const }, { ...META, protection: "ephemeral" as const }]) assert.equal(await s.error(s.put("c1", SECRET, meta)), "refused", JSON.stringify(meta));
      assert.deepEqual([s.main.writes(), await s.main.snapshot("c1")], [0, null]);
      s.done();
    },
  },
  {
    row: "5",
    title: "2 run, 4 wait, the 7th fails at once; info answers while all are held; each budget counts from its own accept; an overdue run keeps its slot",
    async run(f) {
      const s = await rawSession(f);
      const names = ["n1", "n2", "n3", "n4", "n5", "n6", "n8"];
      const holds = new Map(names.map((n) => [n, s.main.hold("write", n)]));
      const six = names.slice(0, 6).map((n) => s.put(n));
      await until(() => holds.get("n1")!.isStarted() && holds.get("n2")!.isStarted(), "two run");
      await s.settle();
      assert.deepEqual(names.slice(2, 6).map((n) => holds.get(n)!.isStarted()), [false, false, false, false], "four wait");
      assert.equal(await s.error(s.put("n7")), "failed", "the seventh at once");
      assert.equal(await s.error(s.info()), "ok", "info while every slot is held");
      s.clock.advance(SLOW_MS - 1);
      await s.settle();
      assert.deepEqual(six.map((id) => s.answered(id)), [false, false, false, false, false, false], "not before their budget");
      s.clock.advance(1);
      for (const id of six) assert.equal(await s.error(id), "failed");
      const late = s.put("n8"); // accepted now: its own budget starts here
      s.clock.advance(SLOW_MS - 1);
      await s.settle();
      assert.equal(s.answered(late), false, "its budget counts from its own accept");
      assert.equal(holds.get("n8")!.isStarted(), false, "the overdue runs keep their slots");
      s.clock.advance(1);
      assert.equal(await s.error(late), "failed");
      holds.get("n1")!.release();
      holds.get("n2")!.release();
      await s.settle();
      assert.deepEqual(names.slice(2).map((n) => holds.get(n)!.isStarted()), [false, false, false, false, false], "no expired waiter ever ran");
      s.done();
    },
  },
  {
    row: "5r",
    title: "a readiness that hangs: info, put and get wait outside the slots, at most 4, each to its budget; meta, list and remove are served",
    async run(f) {
      const s = await rawSession(f, { ready: false });
      const [p1, g2, info, p3] = [s.put("n1"), s.get("n2"), s.info(), s.put("n3")];
      assert.equal(await s.error(s.put("n4")), "failed", "a fifth waiter at once");
      const behind = s.meta("n1"); // a later request for a waiting name keeps its place behind it
      assert.equal(await s.error(s.list()), "ok", "list while readiness hangs");
      assert.equal(await s.error(s.meta("x1")), "not_found", "meta while readiness hangs (another name: a waiter keeps its own name in order)");
      assert.equal(await s.error(s.ask({ type: "secrets.remove", name: "x1" })), "ok", "remove while readiness hangs");
      s.clock.advance(FAST_MS);
      assert.equal(await s.error(info), "failed", "info at its own budget");
      assert.equal(await s.error(behind), "failed", "the meta behind the waiting put never overtook it");
      s.clock.advance(SLOW_MS - FAST_MS - 1);
      await s.settle();
      assert.deepEqual([p1, g2, p3].map((id) => s.answered(id)), [false, false, false], "not before their budget");
      s.clock.advance(1);
      for (const id of [p1, g2, p3]) assert.equal(await s.error(id), "failed");
      s.main.releaseReady();
      assert.equal(await s.error(s.put("n5")), "ok", "ready once readiness settles");
      assert.equal(s.main.writes(), 1, "no expired waiter ever wrote");
      s.done();
    },
  },
  {
    row: "5a",
    title: "a request woken by readiness keeps the budget it was accepted with",
    async run(f) {
      const s = await rawSession(f, { ready: false });
      const h = s.main.hold("write", "n1");
      const p = s.put("n1");
      s.clock.advance(SLOW_MS - 10);
      await s.settle();
      assert.equal(s.answered(p), false);
      s.main.releaseReady();
      await h.started;
      s.clock.advance(10);
      assert.equal(await s.error(p), "failed", "its budget counted from accept, not from the wake");
      h.release();
      await s.settle();
      s.done();
    },
  },
  {
    row: "6",
    title: "a v10 record, even one whose stored metadata says os_protected, reads protection none on get, meta and list",
    async run(f) {
      const s = await rawSession(f);
      await s.main.placeWeak("c1", SECRET, META);
      assert.equal(protectionOf(await s.answer(s.get("c1"))), "none", "get");
      assert.equal(protectionOf(await s.answer(s.meta("c1"))), "none", "meta");
      const l = await s.answer(s.list());
      assert.deepEqual((l.value?.["entries"] as Array<{ meta: { protection: string } }>).map((e) => e.meta.protection), ["none"], "list");
      s.done();
    },
  },
  {
    row: "7",
    title: "a list whose entries could share one metadata object shares none: the answer passes inspectMessage",
    async run(f) {
      const s = await rawSession(f);
      for (const n of ["a1", "a2", "a3"]) assert.equal(await s.error(s.put(n, SECRET, META)), "ok");
      const l = await s.answer(s.list());
      const entries = l.value?.["entries"] as Array<{ meta: object }>;
      assert.equal(entries.length, 3);
      assert.equal(new Set(entries.map((e) => e.meta)).size, 3, "three metadata objects");
      assert.deepEqual(inspectMessage(l), { ok: true });
      s.done();
    },
  },
];

export { END_TO_END_SCENARIOS } from "./secrets-conformance-e2e.js";
