// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-7: the context's exactness and bounds. A daemon pair is two primitive strings and the value checked is the value sent;
// params, replies and events are plain data copied and frozen per module; a core refusal reaches a module as a closed code;
// activate and intent handlers are bounded (on an injected clock), and a switch-off answers a pending use or dispatch at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACTIVATE_TIMEOUT_MS, DaemonError, HANDLER_TIMEOUT_MS, ModuleError, ModuleHost, readManifest, registerModules, type HostTimers, type ModuleContext } from "../src/index.js";
import { deferred, flush, full } from "./fixtures.js";
import { hostOf, ns, recorder } from "./harness.js";

async function activeCtx(r = recorder()) {
  let ctx!: ModuleContext;
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns((c) => void (ctx = c)) }]);
  await host.use("axis.files");
  return { r, ctx, host };
}
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);

test("a daemon pair is two primitive strings, and the strings checked are the strings sent", async () => {
  const { r, ctx } = await activeCtx();
  let flips = 0;
  const flipping = { toString: () => (flips++ === 0 ? "axis.files/1" : "axis.git/1") };
  const forms: unknown[][] = [
    [["axis.files/1"], "list"],
    [new String("axis.files/1"), "list"],
    [flipping, "list"],
    [new Proxy({}, { get: () => () => "axis.files/1" }), "list"],
    [Symbol("axis.files/1"), "list"],
    ["axis.files/1", ["list"]],
    ["axis.files/1", { toString: () => "list" }],
  ];
  for (const [i, [contract, method]] of forms.entries()) {
    const e = await rejection((ctx.daemon.request as (...a: unknown[]) => Promise<unknown>)(contract, method, {}));
    assert.ok(e instanceof ModuleError && e.code === "contract_not_allowed", `form ${i}`);
  }
  assert.equal(r.sends.length, 0, "zero sends");
  assert.equal(flips, 0, "toString was never called");
  const ok = ctx.daemon.request("axis.files/1", "list", {});
  assert.deepEqual(r.sends.map((s) => [typeof s.contract, s.contract, typeof s.method, s.method]), [["string", "axis.files/1", "string", "list"]]);
  r.reply({});
  await ok;
});

test("params are plain data, read once into a frozen copy before the send; anything else is refused with nothing sent", async () => {
  const r = recorder();
  const sent: unknown[] = [];
  const send = r.ports.send;
  const callers: string[] = [];
  (r.ports as { send: typeof send }).send = (c, m, params, s, id) => (sent.push(params), callers.push(id), send(c, m, params, s, id));
  const { ctx } = await activeCtx(r);
  const cyclic: any = { a: 1 };
  cyclic.self = cyclic;
  const bad: unknown[] = [
    "x", null, [], new Date(0), { f: () => 1 }, { get x() { return 1; } }, new Proxy({}, { ownKeys() { throw new Error("x"); } }),
    cyclic, { n: Number.NaN }, { u: undefined }, Object.create({ inherited: 1 }), { [Symbol("s")]: 1 },
  ];
  for (const params of bad) {
    const e = await rejection(ctx.daemon.request("axis.files/1", "list", params as object));
    assert.ok(e instanceof DaemonError && e.code === "E_INVALID_ARGUMENT", String(params));
  }
  assert.equal(sent.length, 0, "zero sends for refused params");
  const params = { path: "a", depth: 1, names: ["x"] };
  const call = ctx.daemon.request("axis.files/1", "list", params);
  params.path = "../../etc";
  params.names.push("y");
  assert.notEqual(sent[0], params, "a copy is sent");
  assert.deepEqual(sent[0], { path: "a", depth: 1, names: ["x"] });
  assert.deepEqual(callers, ["axis.files"], "the core is told which module calls");
  assert.ok(Object.isFrozen(sent[0]) && Object.isFrozen((sent[0] as { names: unknown }).names));
  r.reply({});
  await call;
});

test("each module gets a fresh frozen copy of a reply and of every event; one that is not plain data never arrives", async () => {
  const r = recorder();
  let deliver!: (event: unknown) => void;
  const subscribe = r.ports.subscribe!;
  (r.ports as { subscribe: typeof subscribe }).subscribe = (topic, listener) => {
    const prev = deliver;
    deliver = (e) => (prev?.(e), listener(e));
    return subscribe(topic, listener);
  };
  const ctxs: ModuleContext[] = [];
  const host = hostOf(r, [
    { id: "axis.files", load: async () => ns((c) => void ctxs.push(c)) },
    { id: "axis.other", load: async () => ns((c) => void ctxs.push(c)) },
  ]);
  await host.use("axis.files");
  await host.use("axis.other");
  const seen: unknown[][] = [[], []];
  ctxs.forEach((c, i) => c.events.subscribe("workspaces", (e) => seen[i]!.push(e)));
  const event = { topic: "workspaces", workspaceId: "ws_1" };
  deliver(event);
  deliver({ topic: "workspaces", when: new Date(0) });
  assert.equal(seen[0]!.length, 1, "the non-plain event was dropped");
  assert.notEqual(seen[0]![0], event);
  assert.notEqual(seen[0]![0], seen[1]![0], "each subscriber its own copy");
  assert.ok(Object.isFrozen(seen[0]![0]));
  const reply = { entries: [{ name: "a" }] };
  const a = ctxs[0]!.daemon.request("axis.files/1", "list", {});
  const b = ctxs[1]!.daemon.request("axis.files/1", "list", {});
  r.reply(reply);
  r.reply(reply);
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(ra, reply);
  assert.ok(ra !== reply && ra !== rb && Object.isFrozen((ra as typeof reply).entries[0]));
  const odd = ctxs[0]!.daemon.request("axis.files/1", "list", {});
  r.reply({ when: new Date(0) });
  assert.equal(((await rejection(odd)) as DaemonError).code, "E_INTERNAL");
});

test("a send that answers a plain value, a code outside the closed list and the core's own refusals give closed codes", async () => {
  const r = recorder();
  (r.ports as { send: unknown }).send = () => ({ ok: true, value: 7 });
  const { ctx } = await activeCtx(r);
  assert.equal(await ctx.daemon.request("axis.files/1", "list", {}), 7, "a non-promise answer is taken, not a synchronous throw");
  for (const [code, want] of [["E_TIMEOUT", "E_TIMEOUT"], ["unavailable", "unavailable"], ["E_" + "X".repeat(39), "E_INTERNAL"], ["E_SECRET", "E_INTERNAL"]]) {
    (r.ports as { send: unknown }).send = () => Promise.resolve({ ok: false, code });
    assert.equal(((await rejection(ctx.daemon.request("axis.files/1", "list", {}))) as DaemonError).code, want, code);
  }
  const r2 = recorder();
  (r2.ports as { registerCommand: unknown }).registerCommand = () => { throw new Error("dup axis.files.reveal secret"); };
  (r2.ports as { subscribe: unknown }).subscribe = () => { throw new Error("budget secret"); };
  const { ctx: c2 } = await activeCtx(r2);
  const e1 = (() => { try { c2.bind.command("reveal", () => {}); } catch (e) { return e; } return undefined; })();
  assert.ok(e1 instanceof ModuleError && e1.code === "contribution_collision" && e1.message === "contribution_collision");
  const e2 = (() => { try { c2.events.subscribe("workspaces", () => {}); } catch (e) { return e; } return undefined; })();
  assert.ok(e2 instanceof ModuleError && e2.code === "topic_not_allowed" && !String(e2.message).includes("secret"));
});

test("a retired context's dispatch reaches no module, and a send that rejects after death gives this context's own refusal", async () => {
  const r = recorder();
  let handled = 0;
  let filesCtx!: ModuleContext;
  const host = hostOf(r, [
    { id: "axis.files", edit: (m) => (m.contributes.intents = []), load: async () => ns((c) => void (filesCtx = c)) },
    { id: "axis.viewer", load: async () => ns((c) => c.bind.intent("openFile", () => void handled++)) },
  ]);
  await host.use("axis.files");
  host.switchModule("axis.files", false);
  assert.equal(await filesCtx.intents.dispatch("openFile", { workspaceId: "w", path: "a" }), "module_disabled");
  assert.equal(handled, 0, "the other module's handler never ran");
  // A call in flight when the context dies, rejected by the core afterwards: the module's own dead refusal, so an activate
  // awaiting it counts as retired, not failed.
  const r2 = recorder();
  const gate = deferred<void>();
  (r2.ports as { send: unknown }).send = () => gate.promise.then(() => Promise.reject(new Error("late")));
  const h2 = hostOf(r2, [{ id: "axis.files", load: async () => ns(async (c) => { await c.daemon.request("axis.files/1", "list", {}); }) }]);
  const started = h2.use("axis.files");
  await flush();
  h2.switchModule("axis.files", false);
  gate.resolve();
  assert.equal(await started, "module_disabled");
  await flush();
  h2.switchModule("axis.files", true);
  assert.equal(h2.stateOf("axis.files"), "idle", "retired, not failed");
});

test("dispatch skips a failed module of higher priority, and a second late failure keeps the first code and reports once", async () => {
  const r = recorder();
  let handled = "";
  const host = hostOf(r, [
    { id: "axis.broken", edit: (m) => (m.contributes.intents = [{ intent: "openFile", priority: 90 }]), load: () => Promise.reject(new Error("x")) },
    { id: "axis.viewer", edit: (m) => (m.contributes.intents = [{ intent: "openFile", priority: 10 }]), load: async () => ns((c) => c.bind.intent("openFile", () => void (handled = "viewer"))) },
  ]);
  assert.equal(await host.use("axis.broken"), "load_failed");
  assert.equal(await host.dispatch("openFile", { workspaceId: "w", path: "a" }), "handled");
  assert.equal(handled, "viewer");
  const r2 = recorder();
  const first = deferred<void>();
  const second = deferred<void>();
  let n = 0;
  const h2 = hostOf(r2, [{ id: "axis.files", load: async () => ns(async () => { await (++n === 1 ? first.promise : second.promise); }) }]);
  void h2.use("axis.files");
  await flush();
  h2.switchModule("axis.files", false);
  h2.switchModule("axis.files", true);
  void h2.use("axis.files");
  await flush();
  first.reject(new Error("a"));
  await flush();
  second.reject(new Error("b"));
  await flush();
  assert.equal(h2.stateOf("axis.files"), "failed");
  assert.deepEqual(r2.reports.filter((d) => d.code === "activate_failed"), [{ code: "activate_failed", index: 0 }], "reported once");
});

test("the reader never probes a thrown value: a has trap is never asked, and a thrown look-alike code is not echoed", () => {
  let asked = 0;
  const hostile = new Proxy({}, { has: () => (asked++, true), get: () => (asked++, "id_reserved") });
  assert.deepEqual(readManifest(new Proxy(full(), { ownKeys() { throw hostile; } })), { ok: false, code: "manifest_unreadable" });
  assert.deepEqual(readManifest(new Proxy(full(), { ownKeys() { throw { code: "id_reserved" }; } })), { ok: false, code: "manifest_unreadable" });
  assert.equal(asked, 0);
});

/** A clock that only moves when told. */
function fakeTimers(): HostTimers & { advance(ms: number): void } {
  let now = 0;
  const due: { at: number; run: () => void; id: number }[] = [];
  let next = 0;
  return {
    setTimeout: (run, ms) => (due.push({ at: now + ms, run, id: ++next }), next),
    clearTimeout: (id) => {
      const at = due.findIndex((t) => t.id === id);
      if (at !== -1) due.splice(at, 1);
    },
    advance(ms) {
      now += ms;
      for (const t of due.filter((x) => x.at <= now)) {
        due.splice(due.indexOf(t), 1);
        t.run();
      }
    },
  };
}

test("the bounds are 10 s for activate and 5 s for a handler", () => {
  assert.equal(ACTIVATE_TIMEOUT_MS, 10_000);
  assert.equal(HANDLER_TIMEOUT_MS, 5_000);
});

test("an activate that never settles fails the module at its bound, retired with nothing live; a switch-off answers at once", async () => {
  const r = recorder();
  const timers = fakeTimers();
  const reg = registerModules([{ manifest: { ...full(), id: "axis.files" }, load: async () => ns((c) => { c.bind.command("reveal", () => {}); return new Promise(() => {}); }) }], new Set(["axis.files"]));
  const host = new ModuleHost(reg.modules, r.ports, { timers });
  const pending = host.use("axis.files");
  await flush();
  assert.equal(r.commands.size, 1);
  timers.advance(ACTIVATE_TIMEOUT_MS - 1);
  await flush();
  assert.equal(host.stateOf("axis.files"), "starting", "not before the bound");
  timers.advance(1);
  assert.equal(await pending, "activate_failed");
  assert.equal(host.stateOf("axis.files"), "failed");
  assert.equal(r.commands.size, 0, "retired before it shows failed");
  const r2 = recorder();
  const reg2 = registerModules([{ manifest: { ...full(), id: "axis.files" }, load: async () => ns(() => new Promise(() => {})) }], new Set(["axis.files"]));
  const h2 = new ModuleHost(reg2.modules, r2.ports, { timers: fakeTimers() });
  const hung = h2.use("axis.files");
  await flush();
  h2.switchModule("axis.files", false);
  assert.equal(await hung, "module_disabled", "answered without waiting for the hung activate");
});

test("a handler that does not settle answers intent_timeout at its bound; a switch-off during it answers at once", async () => {
  const r = recorder();
  const timers = fakeTimers();
  const reg = registerModules([{ manifest: { ...full(), id: "axis.files" }, load: async () => ns((c) => c.bind.intent("openFile", () => new Promise(() => {}))) }], new Set(["axis.files"]));
  const host = new ModuleHost(reg.modules, r.ports, { timers });
  const d = host.dispatch("openFile", { workspaceId: "w", path: "a" });
  await flush();
  timers.advance(HANDLER_TIMEOUT_MS);
  assert.equal(await d, "intent_timeout");
  assert.ok(r.reports.some((x) => x.code === "intent_timeout"));
  const d2 = host.dispatch("openFile", { workspaceId: "w", path: "a" });
  await flush();
  host.switchModule("axis.files", false);
  assert.equal(await d2, "module_disabled");
});

test("ports.ui is deep-frozen: its functions and nested objects too", async () => {
  const r = recorder();
  const button = () => "b";
  const nested = { x: 1 };
  (r.ports as { ui: object }).ui = Object.freeze({ Button: button, nested });
  const { ctx } = await activeCtx(r);
  assert.ok(Object.isFrozen(button) && Object.isFrozen(nested));
  assert.throws(() => { (ctx.ui as { nested: { x: number } }).nested.x = 2; });
});
