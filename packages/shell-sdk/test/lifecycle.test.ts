// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-7: the module lifecycle (shell-modules.md section 5) with a deferred import and a deferred `activate`.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ModuleContext } from "../src/index.js";
import { deferred, flush } from "./fixtures.js";
import { hostOf, ns, recorder } from "./harness.js";

test("concurrent first uses share one import and one activation", async () => {
  const r = recorder();
  const imp = deferred<object>();
  let loads = 0;
  let activations = 0;
  const host = hostOf(r, [{ id: "axis.files", load: () => (loads++, imp.promise) }]);
  const a = host.use("axis.files");
  const b = host.use("axis.files");
  assert.equal(host.stateOf("axis.files"), "starting");
  imp.resolve(ns(() => void activations++));
  assert.deepEqual(await Promise.all([a, b]), ["active", "active"]);
  assert.equal(await host.use("axis.files"), "active");
  assert.equal(loads, 1);
  assert.equal(activations, 1);
  assert.equal(host.stateOf("axis.files"), "active");
});

test("a disabled module's loader is never called, while an enabled control's is", async () => {
  const r = recorder();
  r.enabled.set("axis.off", false);
  const calls: string[] = [];
  const host = hostOf(r, [
    { id: "axis.off", load: async () => (calls.push("off"), ns(() => {})) },
    { id: "axis.on", load: async () => (calls.push("on"), ns(() => {})) },
  ]);
  assert.equal(await host.use("axis.off"), "module_disabled");
  assert.equal(await host.use("axis.on"), "active");
  assert.deepEqual(calls, ["on"]);
  assert.equal(host.stateOf("axis.off"), "disabled");
});

for (const pause of ["import", "activate"] as const) {
  for (const action of ["off", "off then on", "window close"] as const) {
    test(`${action} while the ${pause} is pending: nothing of the old generation goes live`, async () => {
      const r = recorder();
      const imp = deferred<object>();
      const act = deferred();
      let activations = 0;
      let old: ModuleContext | undefined;
      const host = hostOf(r, [{ id: "axis.files", load: () => imp.promise }]);
      const body = async (ctx: ModuleContext) => {
        activations++;
        old ??= ctx;
        if (activations === 1 && pause === "activate") await act.promise;
        ctx.bind.command("reveal", () => {});
      };
      const first = host.use("axis.files");
      if (pause === "activate") {
        imp.resolve(ns(body));
        await flush();
        assert.equal(activations, 1);
      }
      if (action === "window close") host.dispose();
      else host.switchModule("axis.files", false);
      assert.equal(host.stateOf("axis.files"), "disabled", "off is synchronous");
      if (action === "off then on") host.switchModule("axis.files", true);
      if (pause === "import") imp.resolve(ns(body));
      else act.resolve();
      assert.equal(await first, "module_disabled");
      await flush(); // the switch-off answered at once; let the old import or activate settle before judging it
      assert.equal(activations, pause === "import" ? 0 : 1, "an old generation's import activates nothing");
      assert.equal(r.commands.size, 0, "the late activate registered nothing");
      if (old !== undefined) {
        await assert.rejects(old.daemon.request("axis.files/1", "list", {}), { code: "module_disabled" });
        assert.equal(r.sends.length, 0, "the old context sends nothing");
      }
      if (action === "off then on") {
        assert.equal(host.stateOf("axis.files"), "idle");
        assert.equal(await host.use("axis.files"), "active");
        assert.deepEqual([...r.commands], ["axis.files.reveal"], "the new generation's own registration only");
      }
    });
  }
}

test("switch off retires the context: registrations, subscriptions and calls go, disposables run in reverse, each once", async () => {
  const r = recorder();
  const order: string[] = [];
  let ctx!: ModuleContext;
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns((c) => {
    ctx = c;
    c.bind.command("reveal", () => {});
    c.events.subscribe("workspaces", () => {});
    c.disposables.add({ dispose: () => order.push("first") });
    c.disposables.add({ dispose: () => { throw new Proxy({}, { get: () => { order.push("reason read"); return undefined; } }); } });
    c.disposables.add({ dispose: () => {
      order.push("third");
      assert.throws(() => c.disposables.add({ dispose: () => {} }), { code: "module_disabled" });
      assert.throws(() => c.bind.command("reveal", () => {}), { code: "module_disabled" });
    } });
  }) }]);
  assert.equal(await host.use("axis.files"), "active");
  const pending = ctx.daemon.request("axis.files/1", "list", {});
  assert.equal(r.sends.length, 1);
  assert.equal(r.commands.size, 1);
  assert.equal(r.subscriptions.size, 1);
  host.switchModule("axis.files", false);
  host.switchModule("axis.files", false);
  host.dispose();
  assert.deepEqual(order, ["third", "first"], "reverse order, a throw does not stop the rest, each once, the reason unread");
  assert.deepEqual(r.reports.filter((d) => d.code !== "bind_missing"), [{ code: "dispose_failed", index: 0 }]);
  assert.equal(r.commands.size, 0);
  assert.equal(r.subscriptions.size, 0);
  assert.ok(r.sends[0]!.signal.aborted, "the in-flight call was aborted");
  r.reply({ files: [] });
  await assert.rejects(pending, { code: "module_disabled" }, "its reply is dropped");
  await assert.rejects(ctx.daemon.request("axis.files/1", "list", {}), { code: "module_disabled" });
  assert.throws(() => ctx.events.subscribe("workspaces", () => {}), { code: "module_disabled" });
  assert.equal(r.sends.length, 1, "zero sends after retirement");
});

test("the context is dead before any cleanup runs: the first cleanup step already sees it refuse", async () => {
  const r = recorder();
  const seen: string[] = [];
  let ctx!: ModuleContext;
  const register = r.ports.registerCommand;
  (r.ports as { registerCommand: typeof register }).registerCommand = (...args) => {
    const d = register(...args);
    return { dispose: () => {
      try {
        ctx.disposables.add({ dispose: () => seen.push("late disposable ran") });
        seen.push("accepted");
      } catch {
        seen.push("refused");
      }
      d.dispose();
    } };
  };
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns((c) => {
    ctx = c;
    c.bind.command("reveal", () => {});
  }) }]);
  await host.use("axis.files");
  host.switchModule("axis.files", false);
  assert.deepEqual(seen, ["refused"]);
});

test("a failed module switched off and on stays failed, with no retry of the import", async () => {
  const r = recorder();
  let loads = 0;
  const host = hostOf(r, [{ id: "axis.files", load: () => (loads++, Promise.reject(new Error("secret path /home/x"))) }]);
  assert.equal(await host.use("axis.files"), "load_failed");
  host.switchModule("axis.files", false);
  assert.equal(host.stateOf("axis.files"), "disabled");
  host.switchModule("axis.files", true);
  assert.equal(host.stateOf("axis.files"), "failed");
  assert.equal(await host.use("axis.files"), "load_failed");
  assert.equal(loads, 1);
  assert.deepEqual(r.reports, [{ code: "load_failed", index: 0 }]);
});

test("a namespace without an own data activate function fails to load", async () => {
  for (const namespace of [{}, { activate: 1 }, Object.create({ activate: () => {} }), { get activate() { return () => {}; } }, null]) {
    const r = recorder();
    const host = hostOf(r, [{ id: "axis.files", load: async () => namespace }]);
    assert.equal(await host.use("axis.files"), "load_failed");
  }
});
