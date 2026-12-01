// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The private port handoff's order (docs/design/renderer-lockdown.md): (i) the renderer entry's FIRST statement is
// `const link = handoff();`; (ii) its static graph, as the product is built, adds no top-level listener, sets no top-level
// `onmessage`, starts no top-level dynamic import, holds no module package's code but a manifest, and no unreviewed third-party
// package (entry-graph.mjs); (iii) the bridge adds listeners only on a port and posts one window message, the handoff, with no
// window `message` path at all (no fallback). Each check is also run on the known-bad forms it must refuse.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeProblems, graphProblems, handoffFirst, staticGraph, topLevelProblems } from "./entry-graph.mjs";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const entryPath = join(appDir, "renderer", "main.tsx");
const entry = readFileSync(entryPath, "utf8");
const bridge = readFileSync(join(appDir, "renderer", "data", "bridge.ts"), "utf8");

test("(i) the entry's first statement is the handoff", () => {
  assert.equal(handoffFirst(entry), true);
  const line = "const link = handoff();\n";
  assert.equal(entry.split(line).length, 2);
  const moved = entry.replace(line, "").replace("const dark =", `${line}const dark =`);
  assert.equal(handoffFirst(moved), false, "the handoff after another statement");
  assert.equal(handoffFirst(entry.replace(line, "const link = handoff(1);\n")), false);
  assert.equal(handoffFirst(entry.replace(line, "const link = undefined;\n")), false);
  assert.equal(handoffFirst(entry.replace(line, `document.title = "x";\n${line}`)), false);
});

test("(ii) the entry's static graph adds no listener and holds no module package's code", async () => {
  const out = mkdtempSync(join(tmpdir(), "axis-entry-graph-"));
  try {
    const { root, files } = await staticGraph(appDir, entryPath, out);
    assert.ok(files.includes("apps/desktop/renderer/main.tsx") && files.includes("apps/desktop/renderer/data/bridge.ts"), "the graph is the entry's");
    assert.ok(files.some((f) => /packages\/module-files\/dist\/src\/manifest\.js$/.test(f)), "the module table's manifest import is seen");
    assert.ok(!files.some((f) => /packages\/module-files\/dist\/src\/(tree|pick|module-files)\./.test(f)), "the module itself is a dynamic chunk");
    assert.deepEqual(graphProblems(root, files, "apps/desktop/renderer/main.tsx"), []);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("(ii) the graph checks refuse each known-bad form", () => {
  const bad = {
    "window listener": 'window.addEventListener("message", (e) => e);',
    "bare listener": 'addEventListener("message", (e) => e);',
    "a listener of any type in an import": 'document.addEventListener("keydown", (e) => e);',
    "a computed listener": 'window["addEventListener"]("message", (e) => e);',
    "onmessage set": "window.onmessage = (e) => e;",
    "bare onmessage": "onmessage = (e) => e;",
    "onmessage by key": 'window["onmessage"] = (e) => e;',
    "a top-level dynamic import": 'void import("./chunk.js");',
    "in a top-level block": 'if (true) { window.addEventListener("message", (e) => e); }',
    "in a top-level initialiser": 'const x = window.addEventListener("message", (e) => e);',
  };
  for (const [name, code] of Object.entries(bad)) assert.notDeepEqual(topLevelProblems("x.ts", code), [], name);
  assert.deepEqual(topLevelProblems("x.ts", 'export function f() { window.addEventListener("message", (e) => e); }'), [], "inside a function: runs only when called");
  assert.deepEqual(topLevelProblems("x.ts", 'export const f = () => import("./chunk.js");'), [], "a loader: a dynamic import inside a function");
  assert.deepEqual(topLevelProblems("main.tsx", 'dark.addEventListener("change", f);', true), [], "the entry's own non-message listener");
  assert.notDeepEqual(topLevelProblems("main.tsx", 'window.addEventListener("message", f);', true), []);
  assert.notDeepEqual(topLevelProblems("main.tsx", "window.addEventListener(type, f);", true), [], "a computed type");
  const root = join(appDir, "..", "..");
  assert.notDeepEqual(graphProblems(root, ["packages/module-files/dist/src/tree.js"], ""), [], "a module's code");
  assert.notDeepEqual(graphProblems(root, ["node_modules/left-pad/index.js"], ""), [], "an unreviewed package");
});

test("(iii) the bridge has no window message path: listeners on a port only, one window post (the handoff)", () => {
  assert.deepEqual(bridgeProblems(bridge), []);
  const bad = {
    "a window listener": bridge.replace("port.start();\n  const link", 'window.addEventListener("message", () => undefined);\n  port.start();\n  const link'),
    "w's listener": bridge.replace("port.start();\n  const link", 'w.addEventListener("message", () => undefined);\n  port.start();\n  const link'),
    "a window reply": bridge.replace("port.postMessage(message);", "window.postMessage(message, w.location.origin);"),
    "onmessage": bridge.replace("port.start();\n  const link", "w.onmessage = () => undefined;\n  port.start();\n  const link"),
    "no handoff post": bridge.replace("w.postMessage({ channel: PRIVATE_CHANNEL, nonce }, w.location.origin, [channel.port2]);", ""),
  };
  for (const [name, text] of Object.entries(bad)) {
    assert.notEqual(text, bridge, `${name}: the edit applies`);
    assert.notDeepEqual(bridgeProblems(text), [], name);
  }
});
