// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-7: every per-kind limit and uniqueness rule of shell-modules.md section 2 at its boundary, the key counts read before
// any descriptor, the array key set, and the host's bind_missing and late switch-off cases.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LIMITS, isWorktreePath, readManifest } from "../src/index.js";
import { full } from "./fixtures.js";
import { hostOf, ns, recorder } from "./harness.js";

const code = (m: unknown) => {
  const r = readManifest(m);
  return r.ok ? "ok" : r.code;
};
const edit = (f: (m: any) => void) => {
  const m = full();
  f(m);
  return code(m);
};

test("nav items, tabs and enum values at their limits and one over", () => {
  const routes = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, title: "R" }));
  const nav = (n: number) => (m: any) => {
    m.contributes.routes = routes(n);
    m.contributes.navItems = Array.from({ length: n }, (_, i) => ({ id: `n${i}`, title: "N", icon: "files", route: `r${i}` }));
    delete m.contributes.workspaceTabs;
  };
  assert.equal(edit(nav(LIMITS.navItems)), "ok");
  assert.equal(edit(nav(LIMITS.navItems + 1)), "manifest_shape");
  const tabs = (n: number) => (m: any) => {
    m.contributes.routes.push({ id: "w", title: "W", workspace: true });
    m.contributes.workspaceTabs = Array.from({ length: n }, (_, i) => ({ id: `t${i}`, title: "T", route: "w" }));
  };
  assert.equal(edit(tabs(LIMITS.workspaceTabs)), "ok");
  assert.equal(edit(tabs(LIMITS.workspaceTabs + 1)), "manifest_shape");
  const values = (n: number) => (m: any) => (m.contributes.settings[1].values = Array.from({ length: n }, (_, i) => (i === 0 ? "name" : `v${i}`)));
  assert.equal(edit(values(LIMITS.enumValues)), "ok");
  assert.equal(edit(values(LIMITS.enumValues + 1)), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.intents = [{ intent: "openFile", priority: 1 }, { intent: "openDiff", priority: 1 }, { intent: "openTerminal", priority: 1 }])), "ok", "every intent once");
  assert.equal(edit((m) => (m.requires.topics = ["workspaces", "runs", "anchor", "tasks"])), "ok", "every topic a module may name");
  for (const t of ["approvals", "audit"]) assert.equal(edit((m) => (m.requires.topics = ["workspaces", t])), "topic_not_allowed", `${t} is the core's`);
  assert.equal(edit((m) => (m.requires.services = ["terminal-sessions", "terminal-sessions"])), "manifest_shape", "a service twice");
  assert.equal(edit((m) => (m.requires.methods = 1)), "manifest_shape");
  const methods = (n: number) => (m: any) => (m.requires.contracts = { "axis.messages/1": ["disableCliEndpoint", "enableCliEndpoint", "markRead", "pause", "read", "resume", "send", "settings", "thread", "threads", "updateSettings"].slice(0, n) });
  assert.equal(edit(methods(11)), "ok", "every method of the largest contract (under the cap of 16)");
});

test("suffixes are unique per kind (manifest_shape), and the same suffix in two kinds is fine", () => {
  const dup: Record<string, (m: any) => void> = {
    routes: (m) => m.contributes.routes.push({ id: "tree", title: "Again" }),
    navItems: (m) => {
      m.contributes.routes.push({ id: "other", title: "O" });
      m.contributes.navItems.push({ id: "files", title: "Again", icon: "files", route: "other" });
    },
    workspaceTabs: (m) => m.contributes.workspaceTabs.push({ id: "files", title: "Again", route: "workspace" }),
    projectHomeSections: (m) => m.contributes.projectHomeSections.push({ id: "recent", title: "Again" }),
    commands: (m) => m.contributes.commands.push({ id: "reveal", title: "Again" }),
    settings: (m) => m.contributes.settings.push({ id: "hidden", title: "Again", type: "boolean", default: true }),
    intents: (m) => m.contributes.intents.push({ intent: "openFile", priority: 2 }),
    topics: (m) => m.requires.topics.push("workspaces"),
    methods: (m) => m.requires.contracts["axis.files/1"].push("list"),
    enumValues: (m) => m.contributes.settings[1].values.push("kind"),
  };
  for (const [kind, f] of Object.entries(dup)) assert.equal(edit(f), "manifest_shape", kind);
  assert.equal(edit((m) => m.contributes.commands.push({ id: "tree", title: "Same suffix as a route" })), "ok");
});

test("an object's key count is checked before any descriptor is read, against the position's own cap", () => {
  let reads = 0;
  const many = Object.fromEntries(["axis.files/1", "axis.review/1", "axis.git/1", "axis.worktrees/1", "axis.runs/1", "axis.cli-runs/1", "axis.forge/1", "axis.usage/1", "axis.pages/1"].map((c) => [c, ["list"]]));
  const counting = new Proxy(many, { getOwnPropertyDescriptor(t, k) { reads++; return Reflect.getOwnPropertyDescriptor(t, k); } });
  assert.equal(edit((m) => (m.requires.contracts = counting)), "manifest_shape");
  assert.equal(reads, 0, "nine contracts refused on the count alone");
  const extra = new Proxy({ ...full(), a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }, { getOwnPropertyDescriptor(t, k) { reads++; return Reflect.getOwnPropertyDescriptor(t, k); } });
  assert.equal(code(extra), "manifest_shape");
  assert.equal(reads, 0, "more top-level keys than the closed set");
});

test("an array's keys are exactly length and its indices, whatever the key list claims", () => {
  const asked: string[] = [];
  const lying = new Proxy([{ id: "c", title: "C" }], {
    ownKeys: () => ["length", "evil"],
    getOwnPropertyDescriptor(t, k) {
      asked.push(String(k));
      return k === "evil" ? { value: 1, writable: true, enumerable: true, configurable: true } : Reflect.getOwnPropertyDescriptor(t, k);
    },
  });
  assert.equal(edit((m) => (m.contributes.commands = lying)), "manifest_shape");
  assert.deepEqual(asked, ["length"], "no index read once the key set is wrong");
  const holeAndExtra: any = [{ id: "c", title: "C" }, , ];
  holeAndExtra.length = 2;
  holeAndExtra.x = 1;
  assert.equal(edit((m) => (m.contributes.commands = holeAndExtra)), "manifest_shape");
});

test("lone surrogates are refused in titles and paths; a surrogate pair is a character", () => {
  for (const t of ["a\uD800", "a\uDFFF", "\uDC00b"]) assert.equal(edit((m) => (m.title = t)), "manifest_shape", JSON.stringify(t));
  assert.equal(edit((m) => (m.title = "Files \u{1F4C1}")), "ok");
  assert.equal(isWorktreePath("a\uD800/b"), false);
  assert.equal(isWorktreePath("a\u{1F4C1}/b"), true);
  assert.equal(isWorktreePath("x".repeat(64 * 1024 * 1024)), false, "refused on the unit count before encoding");
});

test("a declared contribution left unbound when activate settles is reported once; a fully bound module is not", async () => {
  const partial = recorder();
  const h1 = hostOf(partial, [{ id: "axis.files", load: async () => ns((c) => c.bind.route("tree", {})) }]);
  assert.equal(await h1.use("axis.files"), "active");
  assert.deepEqual(partial.reports, [{ code: "bind_missing", index: 0 }]);
  assert.equal(await h1.dispatch("openFile", { workspaceId: "w", path: "a" }), "bind_missing");
  assert.equal(partial.reports.length, 1, "not reported again at dispatch");
  const whole = recorder();
  const h2 = hostOf(whole, [{ id: "axis.files", load: async () => ns((c) => {
    c.bind.route("tree", {});
    c.bind.route("workspace", {});
    c.bind.section("recent", {});
    c.bind.command("reveal", () => {});
    c.bind.intent("openFile", () => {});
  }) }]);
  assert.equal(await h2.use("axis.files"), "active");
  assert.deepEqual(whole.reports, []);
});

test("a module switched off between its start and the dispatch's handler lookup handles nothing and reports nothing", async () => {
  const r = recorder();
  let handled = 0;
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns((c) => c.bind.intent("openFile", () => void handled++)) }]);
  // The activation promise is shared: a callback chained on it now runs after "active" and before dispatch's own await
  // continues, which is exactly the window the re-check closes.
  const started = host.use("axis.files");
  void started.then(() => host.switchModule("axis.files", false));
  const result = await host.dispatch("openFile", { workspaceId: "w", path: "a" });
  assert.equal(await started, "active");
  assert.equal(result, "module_disabled");
  assert.equal(handled, 0);
  assert.deepEqual(r.reports.filter((d) => d.code !== "bind_missing"), []);
});

test("module ids and command suffixes have no hyphen: their full id must pass the command registry's rule", () => {
  assert.equal(edit((m) => (m.id = "axis.file-tree")), "id_invalid");
  assert.equal(edit((m) => (m.contributes.commands[0].id = "re-veal")), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.commands[0].id = "revealall2")), "ok", "letters and digits are fine");
  assert.equal(edit((m) => (m.contributes.routes.push({ id: "side-panel", title: "Side" }))), "ok", "a route suffix may still have one");
});

test("the host signals every state change: active, switched off, failed", async () => {
  const r = recorder();
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns(() => {}) }, { id: "axis.bad", load: () => Promise.reject(new Error("x")) }]);
  let changes = 0;
  const watch = host.onChange(() => void changes++);
  await host.use("axis.files");
  assert.equal(changes, 1, "active");
  host.switchModule("axis.files", false);
  assert.equal(changes, 2, "switched off");
  await host.use("axis.bad");
  assert.equal(changes, 3, "failed");
  watch.dispose();
  host.switchModule("axis.files", true);
  assert.equal(changes, 3, "a disposed watch hears nothing");
});
