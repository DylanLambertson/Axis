// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b: a module's per-call cancel, `ctx.daemon.request(contract, method, params, { signal })` (src/call-signal.ts). The
// options are read once and refused unless plain, with `signal` the only key and a real AbortSignal; an aborted call
// rejects E_CANCELLED at once and never hands the module the late value, in either order; every listener on the module's
// signal is gone once its call settles, so a long-lived signal holds nothing for 10,000 ended calls (each call's signal is
// AbortSignal.any of the context's and the module's, held weakly by its sources).
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { ModuleContext } from "../src/index.js";
import { hostOf, ns, recorder } from "./harness.js";

async function active(): Promise<{ r: ReturnType<typeof recorder>; ctx: ModuleContext; retire: () => void }> {
  const r = recorder();
  let ctx!: ModuleContext;
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns((c) => void (ctx = c)) }]);
  assert.equal(await host.use("axis.files"), "active");
  return { r, ctx, retire: () => host.switchModule("axis.files", false) };
}

const ask = (ctx: ModuleContext, options?: unknown) => (ctx.daemon.request as (c: string, m: string, p: object, o?: unknown) => Promise<unknown>)("axis.files/1", "stat", {}, options);

test("options: undefined, {} and { signal: undefined } pass; anything not a plain object with only a real signal is refused, nothing sent", async () => {
  const { r, ctx } = await active();
  for (const ok of [undefined, {}, { signal: undefined }, Object.assign(Object.create(null), { signal: new AbortController().signal })]) {
    const p = ask(ctx, ok);
    r.reply({ size: 1 });
    assert.deepEqual(await p, { size: 1 });
  }
  const sent = r.sends.length;
  const fake = { aborted: false, reason: undefined, addEventListener() {}, removeEventListener() {}, onabort: null, throwIfAborted() {} };
  class Shaped extends EventTarget {}
  for (const bad of [null, "x", 1, [], [new AbortController().signal], new Date(), () => undefined, { signal: fake }, { signal: Object.create(AbortSignal.prototype) }, { signal: new Shaped() }, { signal: new AbortController().signal, extra: 1 }, { signal: null }, { [Symbol("k")]: 1 }, new (class Options { signal = new AbortController().signal })()]) {
    await assert.rejects(ask(ctx, bad), { code: "E_INVALID_ARGUMENT" }, String(bad));
  }
  assert.equal(r.sends.length, sent, "nothing sent for a refused options object");
});

test("options and signal are read once: an accessor runs once, a Proxy's traps once each, and the signal's own `aborted` is never read", async () => {
  const { r, ctx } = await active();
  const ac = new AbortController();
  let reads = 0;
  const p = ask(ctx, { get signal() { reads++; return ac.signal; } });
  r.reply(1);
  await p;
  assert.equal(reads, 1, "the getter ran once");
  const traps: string[] = [];
  const proxy = new Proxy({ signal: ac.signal }, { getPrototypeOf: (t) => (traps.push("proto"), Object.getPrototypeOf(t)), ownKeys: (t) => (traps.push("keys"), Reflect.ownKeys(t)), get: (t, k) => (traps.push(`get:${String(k)}`), Reflect.get(t, k)) });
  const q = ask(ctx, proxy);
  r.reply(1);
  await q;
  assert.deepEqual(traps, ["proto", "keys", "get:signal"]);
  const dead = new AbortController();
  let own = 0;
  Object.defineProperty(dead.signal, "aborted", { get: () => (own++, false) });
  dead.abort();
  await assert.rejects(ask(ctx, { signal: dead.signal }), { code: "E_CANCELLED" }, "the intrinsic getter sees the abort");
  assert.equal(own, 0, "the signal's own `aborted` is never read");
});

test("a Proxy around a real signal: refused E_INVALID_ARGUMENT, never a throw out of request (Node's getter lets it through; Chromium's does not)", async () => {
  const { r, ctx } = await active();
  const proxied = new Proxy(new AbortController().signal, {});
  let thrown: unknown;
  let p: Promise<unknown> | undefined;
  try {
    p = ask(ctx, { signal: proxied });
  } catch (e) {
    thrown = e;
  }
  assert.equal(thrown, undefined, "no synchronous throw");
  await assert.rejects(p!, { code: "E_INVALID_ARGUMENT" });
  assert.equal(r.sends.length, 0);
});

test("an already-aborted signal rejects E_CANCELLED and sends nothing", async () => {
  const { r, ctx } = await active();
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(ask(ctx, { signal: ac.signal }), { code: "E_CANCELLED" });
  assert.equal(r.sends.length, 0);
});

test("an abort cancels this call only: its send's signal aborts, the module gets E_CANCELLED, and the late value never, in either order", async () => {
  const { r, ctx } = await active();
  // Abort, then the reply in the same tick.
  const a = new AbortController();
  const first = ask(ctx, { signal: a.signal });
  const other = ask(ctx);
  assert.equal(r.sends[0]!.signal.aborted, false);
  a.abort();
  assert.equal(r.sends[0]!.signal.aborted, true, "the call's own signal aborts");
  assert.equal(r.sends[1]!.signal.aborted, false, "another call is untouched");
  r.reply("late");
  await assert.rejects(first, { code: "E_CANCELLED" });
  r.reply("other");
  assert.equal(await other, "other");
  // The reply, then the abort in the same tick (before the host reads the reply).
  const b = new AbortController();
  const second = ask(ctx, { signal: b.signal });
  r.reply("late");
  b.abort();
  await assert.rejects(second, { code: "E_CANCELLED" });
  // A reply read before the abort is the module's.
  const c = new AbortController();
  const third = ask(ctx, { signal: c.signal });
  r.reply("kept");
  assert.equal(await third, "kept");
  c.abort();
});

test("10,000 calls on one long-lived signal: their per-call signals are collectable (and no listener is left: a regression guard, since AbortSignal.any adds none)", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const { r, ctx } = await active();
  const long = new AbortController();
  const refs: WeakRef<AbortSignal>[] = [];
  for (let i = 0; i < 10_000; i++) {
    const p = ask(ctx, { signal: long.signal });
    refs.push(new WeakRef(r.sends[r.sends.length - 1]!.signal));
    if (i % 2 === 0) r.reply(i);
    else r.fail("E_NOT_FOUND");
    await p.catch(() => undefined);
  }
  assert.equal(getEventListeners(long.signal, "abort").length, 0, "no listener left on the module's signal");
  r.sends.length = 0;
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
  assert.equal(refs.filter((w) => w.deref() !== undefined).length, 0, "no ended call's signal is retained");
  const live = ask(ctx, { signal: long.signal });
  long.abort();
  assert.equal(r.sends[r.sends.length - 1]!.signal.aborted, true, "a call in flight is still linked to the module's signal");
  r.reply(0);
  await assert.rejects(live, { code: "E_CANCELLED" });
  assert.equal(getEventListeners(long.signal, "abort").length, 0);
});

test("retiring the module aborts every call's signal and removes the listeners on the module's signals", async () => {
  const { r, ctx, retire } = await active();
  const long = new AbortController();
  const p = ask(ctx, { signal: long.signal });
  retire();
  assert.equal(r.sends[0]!.signal.aborted, true);
  r.reply(1);
  await assert.rejects(p);
  assert.equal(getEventListeners(long.signal, "abort").length, 0);
});
