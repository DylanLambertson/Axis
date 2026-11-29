// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-7: the activation context (shell-modules.md sections 6 and 7): a pair outside the snapshot is refused before anything
// is sent, undeclared topics and contributions are refused, and the context has exactly its members (no terminal member).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ModuleContext } from "../src/index.js";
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
  const reg = registerModules([{ manifest: m, load: async () => ns((c) => void (ctx = c)) }]);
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

test("a send that throws synchronously becomes a rejection", async () => {
  const r = recorder();
  (r.ports as { send: unknown }).send = () => { throw new Error("transport down"); };
  let ctx!: ModuleContext;
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns((c) => void (ctx = c)) }]);
  await host.use("axis.files");
  await assert.rejects(ctx.daemon.request("axis.files/1", "list", {}), /transport down/);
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
