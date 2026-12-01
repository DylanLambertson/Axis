// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The private port handoff's order (docs/design/renderer-lockdown.md). The preload hides the handoff from every other listener
// (capture phase, stopImmediatePropagation: preload-handoff.mjs); these pins keep the page's side honest as defence in depth:
// (i) the entry's FIRST import is data/handoff.ts, which imports nothing and makes the link as it is evaluated, and in the built
//     bundle the handoff's code comes before React's;
// (ii) the entry's static graph, as the product is built, adds no `message` listener (nor one of a computed type) and sets no
//     `onmessage` at ANY depth, replaces none of the page's members the handoff relies on, starts no top-level dynamic import,
//     holds no module package's code but a manifest, and no unreviewed third-party package (entry-graph.mjs);
// (iii) the two port modules' traffic is exact: the handoff's one window post and one listener on port1, the daemon port's
//     listeners and post in wrapPort; no alias, Reflect, .call/.apply/.bind or string-keyed access. Each check is also run on
//     the known-bad forms it must refuse.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { graphProblems, handoffFirst, handoffOrder, PORT_TRAFFIC, portModuleProblems, staticGraph, topLevelProblems } from "./entry-graph.mjs";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const entryPath = join(appDir, "renderer", "main.tsx");
const entry = readFileSync(entryPath, "utf8");
const handoff = readFileSync(join(appDir, "renderer", "data", "handoff.ts"), "utf8");
const bridge = readFileSync(join(appDir, "renderer", "data", "bridge.ts"), "utf8");
const port = (name, text) => portModuleProblems(name, text, PORT_TRAFFIC[name].expect, PORT_TRAFFIC[name].aliases);

test("(i) the entry imports the handoff first; it imports nothing and makes the link as it is evaluated", () => {
  assert.equal(handoffFirst(entry, handoff), true);
  const first = 'import { link } from "./data/handoff.js";\n';
  assert.equal(entry.split(first).length, 2);
  assert.equal(handoffFirst(entry.replace(first, "").replace('import { useEffect } from "react";\n', `import { useEffect } from "react";\n${first}`), handoff), false, "the handoff imported after React");
  assert.equal(handoffFirst(entry, `import { x } from "./x.js";\n${handoff}`), false, "the handoff module imports something");
  assert.equal(handoffFirst(entry, `export { y } from "./y.js";\n${handoff}`), false, "a re-export is an import");
  assert.equal(handoffFirst(entry, handoff.replace('typeof window === "undefined" ? undefined : handoff();', "undefined;")), false, "no link made on evaluation");
});

test("(i, ii) the built entry: the handoff's code comes before React's; the static graph adds no listener and holds no module's code", async () => {
  const out = mkdtempSync(join(tmpdir(), "axis-entry-graph-"));
  try {
    const { root, files, text } = await staticGraph(appDir, entryPath, out);
    assert.ok(files.includes("apps/desktop/renderer/main.tsx") && files.includes("apps/desktop/renderer/data/bridge.ts") && files.includes("apps/desktop/renderer/data/handoff.ts"), "the graph is the entry's");
    const order = handoffOrder(text);
    assert.ok(order.link !== -1 && order.link < order.firstRequire && order.link < order.firstModule, `the handoff is evaluated before React and every other module of the entry's own output (a shared chunk it imports is evaluated first, and is held to the graph checks): ${JSON.stringify(order)}`);
    assert.ok(files.some((f) => /packages\/module-files\/dist\/src\/manifest\.js$/.test(f)), "the module table's manifest import is seen");
    assert.ok(!files.some((f) => /packages\/module-files\/dist\/src\/(tree|pick|module-files)\./.test(f)), "the module itself is a dynamic chunk");
    assert.deepEqual(graphProblems(root, files, "apps/desktop/renderer/main.tsx"), []);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("(ii) the graph checks refuse each known-bad form, at any depth", () => {
  const bad = {
    "window listener": 'window.addEventListener("message", (e) => e);',
    "bare listener": 'addEventListener("message", (e) => e);',
    "a computed type": "window.addEventListener(type, f);",
    "a computed member": 'window["addEventListener"]("message", (e) => e);',
    "through call": 'EventTarget.prototype.addEventListener.call(window, "message", f);',
    "through apply": 'window.addEventListener.apply(window, ["message", f]);',
    "through Reflect.apply": 'Reflect.apply(window.addEventListener, window, ["message", f]);',
    "an IIFE": '(() => { window.addEventListener("message", f, true); })();',
    "in a function called at once": 'export function installKeyboard() { window.addEventListener("message", f); }',
    "a microtask": 'queueMicrotask(() => addEventListener("message", f));',
    "a timer": 'setTimeout(() => addEventListener("message", f), 0);',
    "a class static block": 'class X { static { window.addEventListener("message", f); } }',
    "a field initialiser": 'class X { y = window.addEventListener("message", f); }',
    "onmessage set": "window.onmessage = (e) => e;",
    "bare onmessage": "onmessage = (e) => e;",
    "onmessage by key": 'window["onmessage"] = (e) => e;',
    "postMessage replaced": "window.postMessage = () => undefined;",
    "MessageChannel replaced": "globalThis.MessageChannel = class {};",
    "getRandomValues replaced": "crypto.getRandomValues = (a) => a;",
    "addEventListener replaced": "EventTarget.prototype.addEventListener = f;",
    "redefined": 'Object.defineProperty(window, "postMessage", { value: f });',
    "a top-level dynamic import": 'void import("./chunk.js");',
  };
  for (const [name, code] of Object.entries(bad)) assert.notDeepEqual(topLevelProblems("x.ts", code), [], name);
  assert.deepEqual(topLevelProblems("x.ts", 'export const f = () => import("./chunk.js");'), [], "a loader: a dynamic import inside a function");
  assert.deepEqual(topLevelProblems("x.ts", 'export function f(el) { el.addEventListener("keydown", g); }'), [], "a listener of another, literal type");
  const root = join(appDir, "..", "..");
  assert.notDeepEqual(graphProblems(root, ["packages/module-files/dist/src/tree.js"], ""), [], "a module's code");
  assert.notDeepEqual(graphProblems(root, ["node_modules/left-pad/index.js"], ""), [], "an unreviewed package");
});

test("(iii) the port modules' traffic is exact, and each known-bad form is refused", () => {
  assert.deepEqual(port("handoff.ts", handoff), []);
  assert.deepEqual(port("bridge.ts", bridge), []);
  const badHandoff = {
    "a window listener": handoff.replace("  port.start();\n", '  window.addEventListener("message", () => undefined);\n  port.start();\n'),
    "a second window post": handoff.replace("  port.start();\n", '  window.postMessage({}, "*");\n  port.start();\n'),
    "a post by element access": handoff.replace("  port.start();\n", '  window["postMessage"]({}, "*");\n  port.start();\n'),
    "an alias named port": handoff.replace("  port.start();\n", "  const other = window;\n  port.start();\n"),
    "Reflect.apply": handoff.replace("  port.start();\n", "  Reflect.apply(f, window, []);\n  port.start();\n"),
    ".call": handoff.replace("  port.start();\n", "  f.call(window);\n  port.start();\n"),
    "onmessage": handoff.replace("  port.start();\n", "  port.onmessage = null;\n  port.start();\n"),
    "no handoff post": handoff.replace("    w.postMessage({ channel: PRIVATE_CHANNEL, nonce }, w.location.origin, [channel.port2]);\n", ""),
  };
  for (const [name, text] of Object.entries(badHandoff)) {
    assert.notEqual(text, handoff, `${name}: the edit applies`);
    assert.notDeepEqual(port("handoff.ts", text), [], `handoff.ts: ${name}`);
  }
  const badBridge = {
    "a window listener": bridge.replace("  port.start();\n", '  window.addEventListener("message", () => undefined);\n  port.start();\n'),
    "a window post": bridge.replace("      port.postMessage(message);", '      window.postMessage(message, "*");'),
    "an alias named port": bridge.replace("  port.start();\n", '  const port2 = port;\n  port2.addEventListener("message", f);\n  port.start();\n'),
  };
  for (const [name, text] of Object.entries(badBridge)) {
    assert.notEqual(text, bridge, `${name}: the edit applies`);
    assert.notDeepEqual(port("bridge.ts", text), [], `bridge.ts: ${name}`);
  }
});
