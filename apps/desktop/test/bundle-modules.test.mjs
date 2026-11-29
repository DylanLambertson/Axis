// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The files module in the production bundle (OS-14a): its code is one chunk of its own, loaded only by the module table's
// literal import(); the entry holds the manifest (data) and nothing else of it; the chunk shares React and the module SDK
// with the entry (one React, one DaemonError class) and reaches nothing else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle } from "../scripts/bundle.mjs";
import { moduleEdges } from "../../../scripts/lint/module-rules.mjs";

const out = mkdtempSync(join(tmpdir(), "axis-desktop-module-bundle-"));
const meta = (await bundle(out)).renderer;
test.after(() => rmSync(out, { recursive: true, force: true }));

const FILES = "../../packages/module-files/dist/src/";
const isModule = (p) => /(^|\/)packages\/module-[^/]+\//.test(p);
const outputs = Object.entries(meta.outputs).filter(([k]) => k.endsWith(".js")).map(([k, o]) => ({ file: k.slice(k.indexOf("/renderer/") + "/renderer/".length), ...o }));

test("the files module is its own chunk under chunks/, built from its entry and its own views only", () => {
  const mine = outputs.filter((o) => Object.keys(o.inputs).some((i) => i.startsWith(FILES) && !i.endsWith("/manifest.js")));
  assert.equal(mine.length, 1, mine.map((o) => o.file).join(", "));
  const [chunk] = mine;
  assert.match(chunk.file, /^chunks\/module-files-[A-Z0-9]{8}\.js$/, "the chunk is named for the module");
  assert.equal(chunk.entryPoint, `${FILES}module-files.js`, "the chunk is the module's entry, loaded by import()");
  assert.deepEqual(Object.keys(chunk.inputs).sort(), ["module-files.js", "pick.js", "text.js", "tree.js", "treeState.js"].map((f) => FILES + f));
  assert.deepEqual(chunk.imports.map((i) => i.kind), ["import-statement"], "it imports the shared chunk only");
});

test("the entry holds the module's manifest and nothing else of it, and loads the module by one dynamic import", () => {
  const entry = outputs.find((o) => o.file === "renderer.js");
  assert.deepEqual(Object.keys(entry.inputs).filter(isModule), [`${FILES}manifest.js`], "the manifest only: data");
  const dynamic = entry.imports.filter((i) => i.kind === "dynamic-import");
  assert.equal(dynamic.length, 1);
  assert.match(dynamic[0].path, /\/renderer\/chunks\/module-files-[A-Z0-9]{8}\.js$/);
  assert.deepEqual(meta.inputs["renderer/modules.ts"].imports.map((i) => [i.path, i.kind]).sort(), [[`${FILES}manifest.js`, "import-statement"], [`${FILES}module-files.js`, "dynamic-import"]], "the table: the manifest, and the literal loader");
});

test("the shared chunk is React and the module SDK only: one React and one DaemonError class for the app and the module", () => {
  const shared = outputs.filter((o) => o.entryPoint === undefined);
  assert.equal(shared.length, 1);
  const inputs = Object.keys(shared[0].inputs);
  assert.ok(inputs.some((i) => i.endsWith("node_modules/react/cjs/react.production.js")) && inputs.some((i) => i.endsWith("node_modules/react/cjs/react-jsx-runtime.production.js")));
  assert.deepEqual(inputs.filter((i) => !/node_modules\/react\/|packages\/shell-sdk\/dist\/src\//.test(i)), []);
  assert.deepEqual(Object.keys(meta.inputs).filter((i) => /node_modules\/react-dom\//.test(i)).filter((i) => !Object.keys(outputs.find((o) => o.file === "renderer.js").inputs).includes(i)), [], "react-dom is in the entry only");
});

test("modules (OS-7) with the real module: the walk sees its dynamic edge from the table only, and no eager edge", () => {
  const edges = moduleEdges(meta, isModule, "renderer/modules.ts");
  assert.ok(edges.reached > 50);
  assert.deepEqual(edges.eager, []);
  assert.deepEqual(edges.dynamicFrom, []);
  // Not vacuous: the same metafile with the table renamed reports the module's loader as reached from outside it.
  assert.deepEqual(moduleEdges(meta, isModule, "renderer/other.ts").dynamicFrom, ["renderer/modules.ts"]);
});

test("no module text in the entry: the module's sentences are in its chunk only", () => {
  const read = (f) => readFileSync(join(out, "renderer", f), "utf8");
  const chunk = outputs.find((o) => o.entryPoint === `${FILES}module-files.js`).file;
  for (const sentence of ["Sensitive file: not shown.", "Files are not available on this system."]) {
    assert.ok(read(chunk).includes(sentence), sentence);
    assert.ok(!read("renderer.js").includes(sentence), sentence);
  }
});
