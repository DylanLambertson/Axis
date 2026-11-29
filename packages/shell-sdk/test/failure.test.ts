// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-7: failure retires before it shows (shell-modules.md section 5 rule 4): nothing of a failed module stays live, no
// retry, and a rejection reason is never read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ModuleError, type ModuleContext } from "../src/index.js";
import { deferred, flush } from "./fixtures.js";
import { hostOf, ns, recorder } from "./harness.js";

test("an activate that binds a command and subscribes, then throws synchronously: zero live registrations, failed, no retry", async () => {
  const r = recorder();
  let activations = 0;
  let ctx!: ModuleContext;
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns((c) => {
    activations++;
    ctx = c;
    c.bind.command("reveal", () => {});
    c.events.subscribe("workspaces", () => {});
    throw new Error("boom");
  }) }]);
  assert.equal(await host.use("axis.files"), "activate_failed");
  assert.equal(r.commands.size, 0);
  assert.equal(r.subscriptions.size, 0);
  assert.equal(host.stateOf("axis.files"), "failed");
  assert.equal(await host.use("axis.files"), "activate_failed");
  assert.equal(activations, 1, "no retry");
  await assert.rejects(ctx.daemon.request("axis.files/1", "list", {}), { code: "module_disabled" });
  assert.equal(r.sends.length, 0);
  assert.deepEqual(r.reports, [{ code: "activate_failed", index: 0 }]);
});

test("an activate that calls the daemon and then rejects after an await: the call is aborted, its reply dropped, zero sends after", async () => {
  const r = recorder();
  let ctx!: ModuleContext;
  let pending!: Promise<unknown>;
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns(async (c) => {
    ctx = c;
    pending = c.daemon.request("axis.files/1", "list", {});
    pending.catch(() => {});
    await flush();
    throw new Error("later");
  }) }]);
  assert.equal(await host.use("axis.files"), "activate_failed");
  assert.equal(r.sends.length, 1);
  assert.ok(r.sends[0]!.signal.aborted);
  r.reply({ entries: [] });
  await assert.rejects(pending, { code: "module_disabled" });
  await assert.rejects(ctx.daemon.request("axis.files/1", "list", {}), { code: "module_disabled" });
  assert.equal(r.sends.length, 1, "zero sends from the failed context");
});

test("an old generation's activate rejecting after off and on sets failed and retires the current context, each once", async () => {
  const r = recorder();
  const first = deferred();
  const disposed: string[] = [];
  let n = 0;
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns(async (c) => {
    const me = ++n;
    c.disposables.add({ dispose: () => disposed.push(`ctx${me}`) });
    c.bind.command("reveal", () => {});
    if (me === 1) await first.promise;
  }) }]);
  const old = host.use("axis.files");
  await flush();
  host.switchModule("axis.files", false);
  host.switchModule("axis.files", true);
  assert.equal(await host.use("axis.files"), "active");
  assert.equal(r.commands.size, 1);
  first.reject(new Error("old generation failed"));
  assert.equal(await old, "module_disabled", "the old use() was answered at the switch-off, not when the hung activate ended");
  await flush();
  assert.equal(host.stateOf("axis.files"), "failed");
  assert.equal(r.commands.size, 0, "the current generation's context was retired too");
  assert.deepEqual(disposed, ["ctx1", "ctx2"], "each context retired once");
  host.switchModule("axis.files", false);
  host.switchModule("axis.files", true);
  assert.equal(host.stateOf("axis.files"), "failed");
  assert.deepEqual(disposed, ["ctx1", "ctx2"]);
});

test("load and activate rejections with a Proxy, a thenable and a getter-bearing reason are never read", async () => {
  let traps = 0;
  let thens = 0;
  const proxy = new Proxy({}, new Proxy({}, { get: () => () => { traps++; return undefined; } }));
  const thenable = { then: () => void thens++ };
  const getters = Object.defineProperties({}, {
    message: { get: () => { traps++; return "secret"; } },
    cause: { get: () => { traps++; return "secret"; } },
    toJSON: { get: () => { traps++; return () => "secret"; } },
  });
  for (const reason of [proxy, thenable, getters]) {
    for (const where of ["load", "activate sync", "activate async"] as const) {
      const r = recorder();
      const host = hostOf(r, [{
        id: "axis.files",
        load: where === "load" ? () => Promise.reject(reason) : async () => ns(where === "activate sync" ? () => { throw reason; } : async () => { await flush(); throw reason; }),
      }]);
      assert.equal(await host.use("axis.files"), where === "load" ? "load_failed" : "activate_failed");
      assert.deepEqual(r.reports, [{ code: where === "load" ? "load_failed" : "activate_failed", index: 0 }], "the code and index only");
    }
  }
  assert.equal(traps, 0, "no trap or getter ran");
  assert.equal(thens, 0, "no then was called");
});

test("only this context's own dead refusal retires a late activate; every other rejection fails it, unread", async () => {
  // Module B's dead context gives a refusal that A then rejects with.
  const r0 = recorder();
  let other!: ModuleContext;
  const hostB = hostOf(r0, [{ id: "axis.other", load: async () => ns((c) => void (other = c)) }]);
  await hostB.use("axis.other");
  hostB.dispose();
  let othersRefusal: unknown;
  try {
    other.disposables.add({ dispose: () => {} });
  } catch (thrown) {
    othersRefusal = thrown;
  }
  assert.ok(othersRefusal instanceof ModuleError);
  let traps = 0;
  // expected: how the late rejection is judged; "module_disabled" (retired, the module stays usable) or "activate_failed".
  const reasons: [string, () => unknown, "module_disabled" | "activate_failed"][] = [
    ["its own refusal", () => "own", "module_disabled"],
    ["another module's refusal", () => othersRefusal, "activate_failed"],
    ["a forged ModuleError", () => new ModuleError("module_disabled"), "activate_failed"],
    ["a look-alike", () => ({ name: "ModuleError", code: "module_disabled", message: "module_disabled" }), "activate_failed"],
    ["a string", () => "module_disabled", "activate_failed"],
    ["a Proxy", () => new Proxy({}, new Proxy({}, { get: () => () => { traps++; return undefined; } })), "activate_failed"],
    ["a thenable", () => ({ then: () => void traps++ }), "activate_failed"],
    ["a throwing getter", () => Object.defineProperty({}, "code", { get: () => { traps++; throw new Error("x"); } }), "activate_failed"],
  ];
  for (const [what, reason, expected] of reasons) {
    const r = recorder();
    const gate = deferred();
    const host = hostOf(r, [{ id: "axis.files", load: async () => ns(async (c) => {
      await gate.promise;
      if (reason() === "own") c.bind.command("reveal", () => {}); // throws this context's own refusal
      throw reason();
    }) }]);
    const started = host.use("axis.files");
    await flush();
    host.switchModule("axis.files", false);
    gate.resolve();
    assert.equal(await started, "module_disabled", `${what}: answered at the switch-off`);
    await flush(); // the late rejection is judged after the answer
    host.switchModule("axis.files", true);
    assert.equal(host.stateOf("axis.files"), expected === "module_disabled" ? "idle" : "failed", `${what}: state after on`);
  }
  assert.equal(traps, 0, "no trap, getter or then ran");
});
