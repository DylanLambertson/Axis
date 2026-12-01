// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-7: the activation context (shell-modules.md sections 6 and 7): a pair outside the snapshot is refused before anything
// is sent, undeclared topics and contributions are refused, and the context has exactly its members (no terminal member).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DaemonError, type ModuleContext } from "../src/index.js";
import { hostOf, ns, recorder } from "./harness.js";

async function active(edit?: (m: any) => void): Promise<{ r: ReturnType<typeof recorder>; ctx: ModuleContext }> {
  const r = recorder();
  let ctx!: ModuleContext;
  const host = hostOf(r, [{ id: "axis.files", edit, load: async () => ns((c) => void (ctx = c)) }]);
  assert.equal(await host.use("axis.files"), "active");
  return { r, ctx };
}

test("ctx.daemon refuses a pair outside the snapshot before sending, and an allowed pair reaches the transport", async () => {
  const { r, ctx } = await active();
  for (const [contract, method] of [["axis.files/1", "write"], ["axis.review/1", "diff"], ["axis.approvals/1", "resolve"], ["axis.files/2", "list"], ["constructor", "list"], ["__proto__", "list"]] as const) {
    await assert.rejects(ctx.daemon.request(contract, method, {}), { code: "contract_not_allowed" }, `${contract} ${method}`);
  }
  assert.equal(r.sends.length, 0, "zero sends on refused pairs");
  const allowed = ctx.daemon.request("axis.files/1", "stat", {});
  assert.deepEqual(r.sends.map((s) => [s.contract, s.method]), [["axis.files/1", "stat"]]);
  r.reply({ size: 1 });
  assert.deepEqual(await allowed, { size: 1 }, "the core's read reply is passed on");
});

test("the allow-list is the snapshot's: a later change to the input manifest widens nothing", async () => {
  const r = recorder();
  const { registerModules, ModuleHost } = await import("../src/index.js");
  const { full } = await import("./fixtures.js");
  const m = full();
  let ctx!: ModuleContext;
  const reg = registerModules([{ manifest: m, load: async () => ns((c) => void (ctx = c)) }], new Set([m.id]));
  m.requires.contracts["axis.files/1"].push("write");
  m.requires.contracts["axis.git/1"] = ["push"];
  m.requires.topics.push("audit");
  const host = new ModuleHost(reg.modules, r.ports);
  await host.use("axis.files");
  await assert.rejects(ctx.daemon.request("axis.files/1", "write", {}), { code: "contract_not_allowed" });
  await assert.rejects(ctx.daemon.request("axis.git/1", "push", {}), { code: "contract_not_allowed" });
  assert.throws(() => ctx.events.subscribe("audit", () => {}), { code: "topic_not_allowed" });
  assert.equal(r.sends.length, 0);
});

test("a failed call reaches the module as a closed code only, never the core's or the daemon's own value", async () => {
  const secret = new Error("daemon said: token=abc123 path=/home/u/secret");
  const cases: [string, (r: ReturnType<typeof recorder>) => void, (r: ReturnType<typeof recorder>) => void, string][] = [
    ["the core's code", () => {}, (r) => r.fail("E_NOT_FOUND"), "E_NOT_FOUND"],
    ["a code outside the closed form", () => {}, (r) => r.fail("token=abc123"), "E_INTERNAL"],
    ["a send that throws", (r) => ((r.ports as { send: unknown }).send = () => { throw secret; }), () => {}, "E_INTERNAL"],
    ["a send that rejects", (r) => ((r.ports as { send: unknown }).send = () => Promise.reject(secret)), () => {}, "E_INTERNAL"],
  ];
  for (const [what, setup, answer, code] of cases) {
    const r = recorder();
    setup(r);
    let ctx!: ModuleContext;
    const host = hostOf(r, [{ id: "axis.files", load: async () => ns((c) => void (ctx = c)) }]);
    await host.use("axis.files");
    const call = ctx.daemon.request("axis.files/1", "list", {});
    answer(r);
    const got = await call.then(() => undefined, (e: unknown) => e);
    assert.ok(got instanceof DaemonError, what);
    assert.equal((got as DaemonError).code, code, what);
    assert.equal((got as DaemonError).message, code, `${what}: no other text`);
    assert.notEqual(got, secret);
  }
});

test("ports.ui must be frozen: one module cannot change what another calls", () => {
  const r = recorder();
  (r.ports as { ui: object }).ui = { localize: () => "x" };
  assert.throws(() => hostOf(r, [{ id: "axis.files", load: async () => ns(() => {}) }]), /ports\.ui must be frozen/);
});

test("a subscription disposed by the module is disposed once in the core, also when the context retires", async () => {
  const r = recorder();
  let disposals = 0;
  const subscribe = r.ports.subscribe!;
  (r.ports as { subscribe: typeof subscribe }).subscribe = (topic, listener) => {
    const d = subscribe(topic, listener);
    return { dispose: () => (disposals++, d.dispose()) };
  };
  let ctx!: ModuleContext;
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns((c) => void (ctx = c)) }]);
  await host.use("axis.files");
  const sub = ctx.events.subscribe("workspaces", () => {});
  sub.dispose();
  sub.dispose();
  host.dispose();
  assert.equal(disposals, 1);
});

test("after retirement a delivered event and a run command call nothing in the module", async () => {
  const r = recorder();
  const calls: string[] = [];
  let runCommand!: () => void;
  const register = r.ports.registerCommand;
  (r.ports as { registerCommand: typeof register }).registerCommand = (id, title, chord, run) => ((runCommand = run), register(id, title, chord, run));
  const subscribe = r.ports.subscribe!;
  let deliver!: (event: unknown) => void;
  (r.ports as { subscribe: typeof subscribe }).subscribe = (topic, listener) => ((deliver = listener), subscribe(topic, listener));
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns((c) => {
    c.events.subscribe("workspaces", () => calls.push("event"));
    c.bind.command("reveal", () => calls.push("command"));
  }) }]);
  await host.use("axis.files");
  deliver({});
  runCommand();
  host.dispose();
  deliver({});
  runCommand();
  assert.deepEqual(calls, ["event", "command"]);
});

test("undeclared topics, routes, sections, commands, intents and settings are refused", async () => {
  const { r, ctx } = await active();
  assert.throws(() => ctx.events.subscribe("audit", () => {}), { code: "topic_not_allowed" });
  assert.throws(() => ctx.bind.route("other", {}), { code: "contribution_invalid" });
  assert.throws(() => ctx.bind.section("other", {}), { code: "contribution_invalid" });
  assert.throws(() => ctx.bind.command("other", () => {}), { code: "contribution_invalid" });
  assert.throws(() => ctx.bind.intent("openDiff", () => {}), { code: "contribution_invalid" });
  assert.throws(() => ctx.settings.get("enabled"), { code: "contribution_invalid" }, "the module's switch is not its setting");
  assert.equal(ctx.settings.get("sort"), "name");
  assert.equal(ctx.settings.get("hidden"), false);
  ctx.bind.command("reveal", () => {});
  assert.deepEqual([...r.commands], ["axis.files.reveal"], "namespaced by the module id");
});

test("the router opens the module's own routes only, a workspace route with a checked workspace id", async () => {
  const { r, ctx } = await active();
  ctx.router.open("tree");
  ctx.router.open("workspace", "ws_1");
  assert.deepEqual(r.navigations, ["m/files/tree", "m/files/workspace/ws_1"]);
  assert.throws(() => ctx.router.open("settings"), { code: "contribution_invalid" });
  assert.throws(() => ctx.router.open("tree", "ws_1"), { code: "contribution_invalid" });
  for (const bad of [undefined, "../x", "a/b", "", "x".repeat(65)]) assert.throws(() => ctx.router.open("workspace", bad), { code: "intent_invalid" }, String(bad));
  assert.equal(r.navigations.length, 2);
});

test("the context has exactly its members, frozen, and no terminal member until the terminal bridge's final wiring", async () => {
  const { ctx } = await active((m) => (m.requires.services = ["terminal-sessions"]));
  assert.deepEqual(Object.keys(ctx).sort(), ["bind", "daemon", "disposables", "events", "intents", "router", "settings", "ui"]);
  assert.equal("terminals" in ctx, false);
  assert.ok(Object.isFrozen(ctx) && Object.isFrozen(ctx.daemon) && Object.isFrozen(ctx.bind));
  assert.equal(Object.getPrototypeOf(ctx.daemon), Object.prototype);
  assert.equal("call" in ctx.daemon, false, "no raw call");
});
