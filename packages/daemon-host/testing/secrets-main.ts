// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import type { SecretMeta } from "../src/control/secrets-messages.js";

/**
 * TEST ONLY: main's side of the secret broker (`docs/design/secret-broker.md` §3.4) as an in-memory model, for the daemon-side
 * tests of PV-N0c-1. It keeps main's ordering rules, which the daemon's reconciliation relies on:
 * - one operation per name at a time; a later request for the same name waits behind it;
 * - at most `maxRunning` operations run at once (2, as main's store); a request whose name or slot is taken waits, at most
 *   `maxQueued` (4) in all, and a waiter whose budget passes leaves the waiting set at once and never runs;
 * - each request's budget starts when it is accepted: a request still waiting, or still working, at its budget answers
 *   `failed` at once, but a running operation keeps its name and its slot until its work settles, so a late `put` lands before
 *   any later request for that name runs;
 * - at most `maxOutstanding` (6) requests in all (running, waiting, and timed out but not settled); more answer `failed`;
 * - `info` is answered at once, never queued and never counted (main answers it from readiness, outside the slots);
 * - while readiness is held (`holdReadiness`), `info`, `put` and `get` wait for it OUTSIDE the slots, at most 4 at once (more
 *   answer `failed` at once), each to its own budget; `meta`, `list` and `remove` never wait for it.
 * The numbers are main's (`secret-broker-main.md` §3, §4); the conformance list (`secrets-conformance.ts`) runs against both.
 * The test sets how long each operation's work takes (`workMs`, `Infinity` for a hang), whether it fails without writing
 * (`failWork`), and may replace any answer with raw bytes (`rawAnswer`). It is not a real keyring and stores no file.
 */

export type SecretsOp = "info" | "put" | "get" | "meta" | "remove" | "list";
type Message = { readonly type: string; readonly requestId: string; readonly [k: string]: unknown };
type Reply = (answer: unknown) => void;

export interface FakeSecretsMainOptions {
  /** Main's budget per request, in ms. Defaults: 60 s for `get` and `put`, 5 s for the rest (§3.4). */
  readonly budgetMs?: Partial<Record<SecretsOp, number>>;
  readonly maxRunning?: number;
  readonly maxQueued?: number;
  readonly maxOutstanding?: number;
  /** The budget and work timers; real timers by default. */
  readonly timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
}

/** Main's bound on the requests waiting for readiness (`secret-readiness.ts`). */
export const MAX_READY_WAITERS = 4;
const realTimers = { set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms), clear: (h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>) };

export class FakeSecretsMain {
  readonly entries = new Map<string, { secret: string; meta: SecretMeta }>();
  info: { backend: SecretMeta["backend"]; protection: SecretMeta["protection"]; available: boolean } = { backend: "gnome_libsecret", protection: "os_protected", available: true };
  /** Every request main accepted, in arrival order. */
  readonly seen: Message[] = [];
  /** Every operation whose work ran, in the order it STARTED (name-ordered per name). */
  readonly started: Array<{ op: SecretsOp; name: string | undefined; requestId: string }> = [];
  /** How long an operation's work takes (ms; `Infinity` never settles). Default 0. */
  workMs: (op: SecretsOp, name: string | undefined) => number = () => 0;
  /** When true for an operation, its work fails and writes nothing (answered `failed`). */
  failWork: (op: SecretsOp, name: string | undefined) => boolean = () => false;
  /** Awaited when an operation's work starts, before `workMs`: a test holds the work until it resolves. */
  workGate: (op: SecretsOp, name: string | undefined) => Promise<void> | undefined = () => undefined;
  /**
   * The protection `get` and `meta` report for a stored entry, as main reads it from the ciphertext (handoff H-6); default the
   * stored metadata's own.
   */
  readProtection: (name: string) => SecretMeta["protection"] | undefined = () => undefined;
  /** Replace the answer: return the raw object to send, `null` to send nothing, `undefined` for the normal answer. */
  rawAnswer: (m: Message, normal: unknown) => unknown = () => undefined;
  readonly #budget: Record<SecretsOp, number>;
  readonly #maxRunning: number;
  readonly #maxQueued: number;
  readonly #maxOutstanding: number;
  readonly #timers: NonNullable<FakeSecretsMainOptions["timers"]>;
  readonly #held = new Map<string, Promise<void>>();
  /** Waiters for a running slot; all are woken when one frees and re-check in arrival order. */
  #slotWaiters: Array<() => void> = [];
  /** Requests waiting for a held readiness, outside the slots. */
  readonly #readyWaiters = new Set<() => void>();
  #readinessHeld = false;
  #queued = 0;
  #running = 0;
  #outstanding = 0;

  constructor(options: FakeSecretsMainOptions = {}) {
    this.#budget = { info: 5_000, put: 60_000, get: 60_000, meta: 5_000, remove: 5_000, list: 5_000, ...options.budgetMs };
    this.#maxRunning = options.maxRunning ?? 2;
    this.#maxQueued = options.maxQueued ?? 4;
    this.#maxOutstanding = options.maxOutstanding ?? 6;
    this.#timers = options.timers ?? realTimers;
  }

  /** True for a control message this model answers. */
  static handles(m: { readonly type: string }): boolean {
    return m.type.startsWith("secrets.");
  }

  /** Holds main's readiness until the returned function is called; the waiters then go on, each with its budget from accept. */
  holdReadiness(): () => void {
    this.#readinessHeld = true;
    return () => {
      this.#readinessHeld = false;
      for (const wake of [...this.#readyWaiters]) wake();
    };
  }

  /** Take one request; `reply` is called at most once, with the answer to send. */
  handle(m: Message, reply: Reply): void {
    this.seen.push(m);
    const op = m.type.slice("secrets.".length) as SecretsOp;
    const name = typeof m["name"] === "string" ? (m["name"] as string) : undefined;
    let answered = false;
    const send = (answer: unknown): void => {
      if (answered) return;
      answered = true;
      const raw = this.rawAnswer(m, answer);
      if (raw === null) return;
      reply(raw === undefined ? answer : raw);
    };
    const failed = { type: "secrets.result", requestId: m.requestId, ok: false, error: "failed" };
    // The budget starts at accept, whether the request then waits for readiness, waits for its name or slot, or runs.
    let onBudget: () => void = () => send(failed);
    const timer = this.#timers.set(() => onBudget(), this.#budget[op]);
    if (this.#readinessHeld && (op === "info" || op === "put" || op === "get")) {
      if (this.#readyWaiters.size >= MAX_READY_WAITERS) {
        this.#timers.clear(timer);
        return send(failed);
      }
      // The waiter keeps its name in arrival order, as the store does: a later request for the name queues behind it.
      const before = name === undefined ? undefined : this.#held.get(name);
      let free: () => void = () => undefined;
      const slot = new Promise<void>((r) => (free = r));
      if (name !== undefined) this.#held.set(name, slot);
      const leave = (): void =>
        void (before ?? Promise.resolve()).then(() => {
          if (name !== undefined && this.#held.get(name) === slot) this.#held.delete(name);
          free();
        });
      const wake = (): void => {
        this.#readyWaiters.delete(wake);
        this.#admit(m, op, name, send, failed, timer, (f) => (onBudget = f), { before, slot, free, leave });
      };
      onBudget = () => {
        this.#readyWaiters.delete(wake);
        send(failed);
        leave();
      };
      this.#readyWaiters.add(wake);
      return;
    }
    this.#admit(m, op, name, send, failed, timer, (f) => (onBudget = f));
  }

  /** `place`: the name's place a readiness waiter kept, taken over by this request (or given up if it is refused). */
  #admit(m: Message, op: SecretsOp, name: string | undefined, send: (answer: unknown) => void, failed: unknown, timer: unknown, setOnBudget: (f: () => void) => void, place?: { before: Promise<void> | undefined; slot: Promise<void>; free: () => void; leave: () => void }): void {
    const refuse = (answer: unknown): void => {
      this.#timers.clear(timer);
      send(answer);
      place?.leave();
    };
    if (op === "info") return refuse({ type: "secrets.result", requestId: m.requestId, ok: true, value: { op: "info", ...this.info } });
    if (this.#outstanding >= this.#maxOutstanding) return refuse(failed);
    const before = place !== undefined ? place.before : name === undefined ? undefined : this.#held.get(name);
    const waits = before !== undefined || this.#running >= this.#maxRunning;
    if (waits && this.#queued >= this.#maxQueued) return refuse(failed);
    this.#outstanding += 1;
    if (waits) this.#queued += 1;
    const st: { phase: "waiting" | "running" | "left" } = { phase: waits ? "waiting" : "running" };
    let wake: (() => void) | undefined;
    setOnBudget(() => {
      send(failed);
      if (st.phase !== "waiting") return; // a running operation keeps its slot and its name until it settles
      st.phase = "left"; // a waiter leaves the waiting set at its budget and no longer counts
      this.#queued -= 1;
      this.#outstanding -= 1;
      wake?.();
    });
    let release: () => void = () => undefined;
    const mine = new Promise<void>((r) => void (release = r));
    if (name !== undefined && (place === undefined || this.#held.get(name) === place.slot)) this.#held.set(name, mine);
    if (place !== undefined) void mine.then(place.free); // a later request queued behind the kept place now waits for this one
    void (async () => {
      if (before !== undefined) await before;
      while (st.phase === "waiting" && this.#running >= this.#maxRunning) await new Promise<void>((r) => this.#slotWaiters.push((wake = r)));
      if (st.phase === "left") return this.#settle(name, mine, release, timer, false); // it never runs
      if (st.phase === "waiting") {
        this.#queued -= 1;
        st.phase = "running";
      }
      this.#running += 1;
      this.started.push({ op, name, requestId: m.requestId });
      await this.workGate(op, name);
      const ms = this.workMs(op, name);
      if (ms === Infinity) return; // a hung operation pins its name, its slot and its outstanding count for good
      if (ms > 0) await new Promise((r) => this.#timers.set(() => r(undefined), ms));
      send(this.failWork(op, name) ? failed : this.#do(op, m, name));
      this.#running -= 1;
      const waiters = this.#slotWaiters;
      this.#slotWaiters = [];
      for (const w of waiters) w();
      this.#settle(name, mine, release, timer, true);
    })();
  }

  #settle(name: string | undefined, mine: Promise<void>, release: () => void, timer: unknown, counted: boolean): void {
    this.#timers.clear(timer);
    if (counted) this.#outstanding -= 1;
    if (name !== undefined && this.#held.get(name) === mine) this.#held.delete(name);
    release();
  }
  /** A fresh copy (no shared reference inside an answer, handoff H-7) with the protection read from the "ciphertext". */
  #read(name: string, meta: SecretMeta): SecretMeta {
    const p = this.readProtection(name);
    return { ...meta, ...(p === undefined ? {} : { protection: p }) };
  }

  #do(op: SecretsOp, m: Message, name: string | undefined): unknown {
    const ok = (value: unknown) => ({ type: "secrets.result", requestId: m.requestId, ok: true, value });
    const notFound = { type: "secrets.result", requestId: m.requestId, ok: false, error: "not_found" };
    const e = name === undefined ? undefined : this.entries.get(name);
    switch (op) {
      case "put": {
        const meta = m["meta"] as SecretMeta;
        // The vault's contract (handoff H-4): refuse, never write, when the write would land elsewhere than the decision.
        const elsewhere = meta.backend !== this.info.backend || meta.protection !== this.info.protection;
        if (!this.info.available || this.info.protection === "none" || elsewhere) return { type: "secrets.result", requestId: m.requestId, ok: false, error: "refused" };
        this.entries.set(name as string, { secret: m["secret"] as string, meta: { ...meta } });
        return ok({ op: "put", landedOn: { backend: this.info.backend, protection: this.info.protection } });
      }
      case "get":
        return e === undefined ? notFound : ok({ op: "get", secret: e.secret, meta: this.#read(name as string, e.meta) });
      case "meta":
        return e === undefined ? notFound : ok({ op: "meta", meta: this.#read(name as string, e.meta) });
      case "remove":
        return ok({ op: "remove", removed: this.entries.delete(name as string) });
      case "list":
        return ok({ op: "list", entries: [...this.entries].map(([n, v]) => ({ name: n, meta: this.#read(n, v.meta) })) });
      default:
        return { type: "secrets.result", requestId: m.requestId, ok: false, error: "failed" };
    }
  }
}
