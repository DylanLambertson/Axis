// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-7: the manifest reader (shell-modules.md section 3). One case per rule, each invalid in one way only; the Proxy,
// getter and limit cases count what the reader touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { LIMITS, readManifest, type ModuleManifest } from "../src/index.js";
import { full } from "./fixtures.js";

const code = (m: unknown) => {
  const r = readManifest(m);
  return r.ok ? "ok" : r.code;
};
const edit = (f: (m: any) => void) => {
  const m = full();
  f(m);
  return code(m);
};

test("a full manifest reads into a deep-frozen snapshot that shares nothing with the input", () => {
  const input = full();
  const r = readManifest(input);
  assert.ok(r.ok);
  const m = r.manifest as ModuleManifest;
  assert.equal(m.id, "axis.files");
  assert.equal(m.contributes.navItems![0]!.order, 50, "a missing order is 50");
  assert.ok(Object.isFrozen(m) && Object.isFrozen(m.requires.contracts["axis.files/1"]) && Object.isFrozen(m.contributes.settings![1]));
  assert.notEqual(m.requires.contracts["axis.files/1"], input.requires.contracts["axis.files/1"]);
  input.requires.contracts["axis.files/1"].push("write");
  input.contributes.routes[0].id = "changed";
  assert.deepEqual(m.requires.contracts["axis.files/1"], ["list", "stat", "read"], "a later change to the input changes nothing");
  assert.equal(m.contributes.routes![0]!.id, "tree");
  assert.equal(code(Object.assign(Object.create(null), full())), "ok", "a null-prototype manifest");
});

test("closed keys at every position, and the top-level fields", () => {
  assert.equal(edit((m) => (m.extra = 1)), "manifest_shape");
  assert.equal(edit((m) => (m.requires.extra = 1)), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.routes[0].component = "x")), "manifest_shape");
  assert.equal(edit((m) => delete m.title), "manifest_shape");
  assert.equal(edit((m) => (m.manifestVersion = 2)), "version_unsupported");
  assert.equal(edit((m) => (m.id = "files")), "id_invalid");
  assert.equal(edit((m) => (m.id = "axis.Files")), "id_invalid");
  assert.equal(edit((m) => (m.version = "1.0")), "manifest_shape");
  assert.equal(edit((m) => (m.version = "01.0.0")), "manifest_shape");
  assert.equal(edit((m) => (m[Symbol("x") as any] = 1)), "manifest_shape", "a symbol key");
});

test("requires: known contracts and methods only; approvals, audit and the terminal attach are refused as not allowed", () => {
  assert.equal(edit((m) => (m.requires.contracts = { "axis.unknown/1": ["list"] })), "contract_unknown");
  assert.equal(edit((m) => (m.requires.contracts["axis.files/1"] = ["write"])), "contract_unknown");
  assert.equal(edit((m) => (m.requires.contracts["axis.files/2"] = ["list"])), "contract_unknown");
  assert.equal(edit((m) => (m.requires.contracts = { "axis.approvals/1": ["pending"] })), "contract_not_allowed");
  assert.equal(edit((m) => (m.requires.contracts = { "axis.audit/1": ["status"] })), "contract_not_allowed");
  assert.equal(edit((m) => (m.requires.contracts = { "axis.terminals/1": ["open", "attach"] })), "contract_not_allowed");
  assert.equal(edit((m) => (m.requires.contracts = { "axis.terminals/1": ["open", "list", "close"] })), "ok");
  assert.equal(edit((m) => (m.requires.contracts["axis.files/1"] = ["list", "list"])), "manifest_shape", "a method twice");
  assert.equal(edit((m) => (m.requires.topics = ["files.changed"])), "manifest_shape", "a topic outside the protocol's list");
  assert.equal(edit((m) => (m.requires.services = ["terminal-sessions"])), "ok");
  assert.equal(edit((m) => (m.requires.services = ["clipboard"])), "manifest_shape");
});

test("contributions: suffixes, cross references, uniqueness per kind, settings and intents", () => {
  assert.equal(edit((m) => (m.contributes.routes[0].id = "Tree")), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.routes[1].id = "tree")), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.navItems[0].route = "workspace")), "manifest_shape", "a nav item needs a route without workspace");
  assert.equal(edit((m) => (m.contributes.workspaceTabs[0].route = "tree")), "manifest_shape", "a tab needs a workspace route");
  assert.equal(edit((m) => (m.contributes.navItems[0].route = "missing")), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.navItems[0].icon = "rocket")), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.navItems[0].order = 101)), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.commands[0].chord = "Mod+K; rm")), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.settings[0].default = "no")), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.settings[1].default = "size")), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.settings[1].values = [])), "manifest_shape");
  assert.equal(edit((m) => (m.contributes.settings[0].values = ["a"])), "manifest_shape", "values only on an enum");
  assert.equal(edit((m) => m.contributes.intents.push({ intent: "openFile", priority: 5 })), "manifest_shape", "one handler per intent");
  assert.equal(edit((m) => (m.contributes.intents[0].intent = "openUrl")), "manifest_shape");
  for (const priority of [-1, 101, 1.5, Number.NaN, Infinity, "10"]) assert.equal(edit((m) => (m.contributes.intents[0].priority = priority)), "manifest_shape", String(priority));
  assert.equal(edit((m) => (m.contributes.routes[0].workspace = "yes")), "manifest_shape");
});

test("strings: titles 1 to 48 code units, other strings to 128, no control, format or line-separator character", () => {
  assert.equal(edit((m) => (m.title = "t".repeat(LIMITS.title))), "ok");
  assert.equal(edit((m) => (m.title = "t".repeat(LIMITS.title + 1))), "manifest_shape");
  assert.equal(edit((m) => (m.title = "")), "manifest_shape");
  for (const bad of ["Fi‮les", "Fi​les", "Fi\nles", "Fi les", "Fi\u0000les"]) assert.equal(edit((m) => (m.title = bad)), "manifest_shape", JSON.stringify(bad));
});

test("every per-kind limit at its boundary and one over", () => {
  const kinds: [string, number, (i: number) => object][] = [
    ["routes", LIMITS.routes, (i) => ({ id: `r${i}`, title: "R" })],
    ["projectHomeSections", LIMITS.projectHomeSections, (i) => ({ id: `s${i}`, title: "S" })],
    ["commands", LIMITS.commands, (i) => ({ id: `c${i}`, title: "C" })],
    ["settings", LIMITS.settings, (i) => ({ id: `s${i}`, title: "S", type: "boolean", default: true })],
  ];
  for (const [kind, cap, make] of kinds) {
    assert.equal(edit((m) => (m.contributes[kind] = Array.from({ length: cap }, (_, i) => make(i)).concat(kind === "routes" ? [] : []))), kind === "routes" ? "manifest_shape" : "ok", `${kind} at ${cap}` /* the nav item and tab name routes that are gone */);
    assert.equal(edit((m) => (m.contributes[kind] = Array.from({ length: cap + 1 }, (_, i) => make(i)))), "manifest_shape", `${kind} at ${cap + 1}`);
  }
  assert.equal(edit((m) => { m.contributes = { routes: Array.from({ length: LIMITS.routes }, (_, i) => ({ id: `r${i}`, title: "R" })) }; }), "ok", "16 routes alone");
  const contracts = (n: number) => Object.fromEntries(["axis.files/1", "axis.review/1", "axis.git/1", "axis.worktrees/1", "axis.runs/1", "axis.cli-runs/1", "axis.forge/1", "axis.usage/1", "axis.pages/1"].slice(0, n).map((c) => [c, [c === "axis.files/1" ? "list" : c === "axis.review/1" ? "diff" : c === "axis.git/1" ? "commit" : c === "axis.worktrees/1" ? "list" : c === "axis.runs/1" ? "list" : c === "axis.cli-runs/1" ? "list" : c === "axis.forge/1" ? "pullRequests" : c === "axis.usage/1" ? "summary" : "list"]]));
  assert.equal(edit((m) => (m.requires.contracts = contracts(8))), "ok");
  assert.equal(edit((m) => (m.requires.contracts = contracts(9))), "manifest_shape");
});

test("own data only: an accessor is refused and never run, an inherited getter and toJSON are never consulted", () => {
  let runs = 0;
  const m = full();
  Object.defineProperty(m, "title", { get: () => (runs++, "Files"), enumerable: true });
  assert.equal(code(m), "manifest_unreadable");
  assert.equal(runs, 0, "the getter never ran");
  const inherited = Object.create({ get title() { runs++; return "Files"; } });
  const { title: _title, ...rest } = full();
  Object.assign(inherited, rest);
  assert.equal(code(inherited), "manifest_shape", "an object with another prototype");
  const withJson = full();
  withJson.toJSON = () => (runs++, full());
  assert.equal(code(withJson), "manifest_shape", "toJSON is an unknown key, never called");
  assert.equal(runs, 0);
  assert.equal(code(runInNewContext("({})")), "manifest_shape", "an object from another realm");
  assert.equal(edit((m) => (m.contributes.routes = runInNewContext("[]"))), "manifest_shape", "an array from another realm");
});

test("arrays: the length first (an oversized array is refused with no index read), then exactly its indices", () => {
  let reads = 0;
  const big = new Proxy([] as unknown[], {
    getOwnPropertyDescriptor(t, k) {
      if (k === "length") return { value: 4_294_967_295, writable: true, enumerable: false, configurable: false };
      reads++;
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
  });
  assert.equal(edit((m) => (m.contributes.routes = big)), "manifest_shape");
  assert.equal(reads, 0, "no index was inspected");
  const holey = full();
  holey.contributes.commands = [, { id: "c", title: "C" }];
  assert.equal(code(holey), "manifest_shape", "a hole");
  const extra = full();
  (extra.contributes.commands as any).named = 1;
  assert.equal(code(extra), "manifest_shape", "an extra array key");
});

test("the prototype alone refuses: a manifest valid in every key but with another prototype", () => {
  assert.equal(code(Object.setPrototypeOf(full(), { extra: 1 })), "manifest_shape", "the top level");
  assert.equal(edit((m) => Object.setPrototypeOf(m.requires, Object.create(null))), "manifest_shape", "a nested object");
  assert.equal(edit((m) => Object.setPrototypeOf(m.contributes.routes[0], { workspace: true })), "manifest_shape", "a list item");
});

test("a repeated reference refuses even where each use alone is valid", () => {
  const methods = ["list"];
  assert.equal(edit((m) => (m.requires.contracts = { "axis.runs/1": methods, "axis.cli-runs/1": methods })), "manifest_shape");
  assert.equal(edit((m) => (m.requires.contracts = { "axis.runs/1": ["list"], "axis.cli-runs/1": ["list"] })), "ok", "two equal arrays are fine");
});

test("cycles, repeated references and nesting are refused", () => {
  const cyclic = full();
  cyclic.requires.self = cyclic;
  assert.equal(code(cyclic), "manifest_shape");
  const shared = { id: "a", title: "A" };
  assert.equal(edit((m) => (m.contributes.projectHomeSections = [shared, shared])), "manifest_shape", "the same object twice");
  const loop: any[] = [];
  loop.push(loop);
  assert.equal(edit((m) => (m.contributes.commands = loop)), "manifest_shape");
});

test("Proxies: every throwing or revoked trap refuses, each key is asked once, and the thrown value is never read", () => {
  let inspected = 0;
  const reasonReads: string[] = [];
  const hostile = new Proxy({}, { get(_t, k) { reasonReads.push(String(k)); return undefined; } });
  for (const trap of ["ownKeys", "getOwnPropertyDescriptor", "getPrototypeOf"] as const) {
    assert.equal(code(new Proxy(full(), { [trap]() { throw hostile; } })), "manifest_unreadable", `object ${trap}`);
    assert.equal(edit((m) => (m.contributes.commands = new Proxy([{ id: "c", title: "C" }], { [trap]() { throw hostile; } }))), "manifest_unreadable", `array ${trap}`);
  }
  assert.deepEqual(reasonReads, [], "the thrown value was never touched");
  const { proxy, revoke } = Proxy.revocable(full(), {});
  revoke();
  assert.equal(code(proxy), "manifest_unreadable", "a revoked Proxy");
  let flip = 0;
  const changing = new Proxy(full(), {
    getOwnPropertyDescriptor(t, k) {
      inspected++;
      if (k === "title") return { value: flip++ === 0 ? "Files" : "x".repeat(500), writable: true, enumerable: true, configurable: true };
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
  });
  const r = readManifest(changing);
  assert.ok(r.ok && r.manifest.title === "Files", "the first answer is the snapshot's");
  assert.equal(flip, 1, "the title was asked once");
  assert.equal(inspected, 6, "each top-level key once");
});

test("a diagnostic is a closed code only, whatever the input holds", () => {
  const r = readManifest({ ...full(), id: "axis.secret-NAME" });
  assert.deepEqual(r, { ok: false, code: "id_invalid" });
  assert.deepEqual(Object.keys(r), ["ok", "code"]);
});
