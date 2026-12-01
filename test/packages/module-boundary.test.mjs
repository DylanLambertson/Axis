// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-20 part 2, the module pins (shell-modules.md section 11; scripts/lint/module-rules.mjs) on the real tree, which has no
// module yet, and on fixtures, so each rule is shown to refuse: the walk covers every module package, the module table is
// literal loaders only, a module imports only its allowed packages, a manifest is data with a type-only import graph, the
// daemon pairs in a module's source equal its manifest's, and no static bundle edge reaches a module.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { readManifest } from "@axis/shell-sdk";
import { MODULE_TABLE, checkModulePackage, modulePackageDrift, moduleEdges, scanManifestFile, scanModuleDaemonPairs, scanModuleImports, scanModuleTable } from "../../scripts/lint/module-rules.mjs";
import { violation } from "./imports-rules.mjs";
import { FILES, REPO, ROOTS, read } from "./renderer-boundary-tree.mjs";
import { MODULE_PACKAGES } from "./renderer-packages.mjs";

const PKG = "packages/module-files";
const imports = (src, file = `${PKG}/src/a.ts`) => scanModuleImports(file, src, PKG);

test("every module package is in the walk, and the module table lists exactly the module packages", () => {
  assert.deepEqual(modulePackageDrift(join(REPO, "packages"), MODULE_PACKAGES), { unlisted: [], missing: [] }, "a packages/module-* directory outside MODULE_PACKAGES would escape the walk");
  const dir = mkdtempSync(join(tmpdir(), "axis-module-dirs-"));
  try {
    mkdirSync(join(dir, "module-files"));
    mkdirSync(join(dir, "shell-core"));
    writeFileSync(join(dir, "module-notes"), "a file, not a package");
    assert.deepEqual(modulePackageDrift(dir, new Set()), { unlisted: ["module-files"], missing: [] }, "a new module directory not listed fails");
    assert.deepEqual(modulePackageDrift(dir, new Set(["module-files", "module-gone"])), { unlisted: [], missing: ["module-gone"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const p of MODULE_PACKAGES) assert.ok(ROOTS.includes(`packages/${p}/src`), p);
  const table = scanModuleTable(MODULE_TABLE, read(MODULE_TABLE));
  assert.deepEqual(table.violations, []);
  assert.deepEqual(table.modules.sort(), [...MODULE_PACKAGES].sort());
  assert.ok(FILES.includes(MODULE_TABLE), "the table itself is walked by the renderer rules");
  // Only the app's root reads the table (OS-14a): it hands it to the host; no screen or module reaches it.
  const importsTable = (text) => /from\s+["'`][^"'`]*\/modules(\.js)?["'`]|import\(\s*["'`][^"'`]*\/modules(\.js)?["'`]/.test(text);
  assert.ok(importsTable("const m = () => import(`./modules.js`);"), "a template-literal dynamic import is seen");
  const importers = FILES.filter((f) => f !== MODULE_TABLE && importsTable(read(f)));
  assert.deepEqual(importers, ["apps/desktop/renderer/App.tsx"], "only App.tsx imports renderer/modules.ts");
  for (const p of MODULE_PACKAGES) assert.deepEqual(checkModulePackage(REPO, p, readManifest), [], p);
});

test("the module table: literal loaders and manifest subpaths only", () => {
  const head = 'import type { ModuleEntry } from "@axis/shell-sdk";\nimport { manifest as files } from "@axis/module-files/manifest";\n';
  const row = 'export const MODULES: readonly ModuleEntry[] = Object.freeze([{ manifest: files, load: () => import("@axis/module-files") }]);\n';
  const ok = scanModuleTable("t.ts", head + row);
  assert.deepEqual(ok, { violations: [], modules: ["module-files"] });
  const bad = {
    "a computed loader": head + 'const n = "@axis/module-files";\nexport const MODULES = Object.freeze([{ manifest: files, load: () => import(n) }]);\n',
    "a template loader": head + "export const MODULES = Object.freeze([{ manifest: files, load: () => import(`@axis/module-${'files'}`) }]);\n",
    "a URL loader": head + 'export const MODULES = Object.freeze([{ manifest: files, load: () => import("https://example.invalid/m.js") }]);\n',
    "a relative loader": head + 'export const MODULES = Object.freeze([{ manifest: files, load: () => import("../../packages/module-files/src/index.js") }]);\n',
    "another module's loader": head + 'export const MODULES = Object.freeze([{ manifest: files, load: () => import("@axis/module-changes") }]);\n',
    "the manifest from the main entry": 'import { manifest as files } from "@axis/module-files";\nexport const MODULES = Object.freeze([{ manifest: files, load: () => import("@axis/module-files") }]);\n',
    "a module twice": head + 'export const MODULES = Object.freeze([{ manifest: files, load: () => import("@axis/module-files") }, { manifest: files, load: () => import("@axis/module-files") }]);\n',
    "an extra key": head + 'export const MODULES = Object.freeze([{ manifest: files, load: () => import("@axis/module-files"), extra: 1 }]);\n',
    "other code": head + row + "console.log(1);\n",
    "a plain array": head + 'export const MODULES = [{ manifest: files, load: () => import("@axis/module-files") }];\n',
    "an unused manifest import": head + "export const MODULES = Object.freeze([]);\n",
    "a loader taking arguments": head + 'export const MODULES = Object.freeze([{ manifest: files, load: (x) => import("@axis/module-files") }]);\n',
    "a let table": head + row.replace("export const", "export let"),
    "an unexported table": head + row.replace("export const", "const"),
  };
  for (const [what, src] of Object.entries(bad)) assert.notDeepEqual(scanModuleTable("t.ts", src).violations, [], what);
});

test("module imports: shell-sdk, ui, ui-editor, react, protocol types and its own files; nothing else, in any form", () => {
  assert.deepEqual(imports('import { readManifest } from "@axis/shell-sdk";\nimport { BRAND } from "@axis/ui";\nimport "@axis/ui-editor";\nimport type { FileEntry } from "@axis/protocol";\nimport { x } from "./x.js";\nexport { y } from "./y/z.js";\ntype T = typeof import("@axis/protocol");\nconst lazy = () => import("./view.js");\n'), []);
  const bad = {
    shellCore: 'import { localize } from "@axis/shell-core";',
    anotherModule: 'import { x } from "@axis/module-changes";',
    deepSdk: 'import { x } from "@axis/shell-sdk/dist/src/host.js";',
    protocolValue: 'import { contracts } from "@axis/protocol";',
    protocolInlineType: 'import { type Contracts } from "@axis/protocol";',
    protocolReexport: 'export { contracts } from "@axis/protocol";',
    electron: 'import { ipcRenderer } from "electron";',
    node: 'import { readFileSync } from "node:fs";',
    zod: 'import { z } from "zod";',
    preload: 'import "../../../apps/desktop/preload/preload.js";',
    outside: 'import { x } from "../../module-changes/src/x.js";',
    srcToTest: 'import { x } from "../test/fixture.js";',
    require: 'const x = require("@axis/ui");',
    computed: 'const n = "./x.js"; const m = () => import(n);',
    importMeta: "const u = import.meta.url;",
    equals: 'import x = require("@axis/shell-core");',
    typeOfCore: 'type T = typeof import("@axis/shell-core");',
    jsxPragma: '/** @jsxImportSource @axis/shell-core */\nexport const x = 1;',
    jsxRuntime: '/* @jsxRuntime classic */\nexport const x = 1;',
    reference: '/// <reference path="../../shell-core/src/index.ts" />\nexport const x = 1;',
    amdModule: '/// <amd-module name="x" />\nexport const x = 1;',
    moduleRequire: 'declare const module: any;\nexport const x = module.require("fs");',
    requireAlias: 'declare const require: any;\nconst r = require;\nexport const x = r("fs");',
    requireResolve: 'declare const require: any;\nexport const x = require.resolve("fs");',
    evalCall: 'export const x = eval("1");',
    newFunction: 'export const x = new Function("return 1");',
    reflectDaemon: 'export const f = (ctx: any) => Reflect.apply(Reflect.get(Reflect.get(ctx, "daemon"), "request"), ctx.daemon, ["axis.git/1", "push", {}]);',
  };
  for (const [what, src] of Object.entries(bad)) assert.notDeepEqual(imports(src), [], what);
  assert.deepEqual(imports('import { x } from "../src/a.js";', `${PKG}/test/a.test.ts`), [], "a test imports the module's src");
  assert.match(imports("export const x = (;").join("\n"), /does not parse/);
});

test("the general import rule holds module packages to the same list, with node:* only in tests", () => {
  const dir = join(REPO, PKG);
  const src = join(dir, "src", "a.ts");
  for (const spec of ["@axis/shell-sdk", "@axis/ui", "@axis/ui-editor", "@axis/protocol", "react"]) assert.equal(violation("module-files", spec, src, dir), null, spec);
  for (const spec of ["@axis/shell-core", "@axis/module-changes", "zod", "electron", "node:fs", "@axis/daemon", "react-dom", "react-dom/client", "react-dom/server", "react/jsx-runtime", "react-is", "preact", "React"]) assert.notEqual(violation("module-files", spec, src, dir), null, spec);
  // The module rule itself: `react` exactly (the JSX transform's react/jsx-runtime is emitted by the build, never written).
  for (const spec of ["react-dom", "react-dom/client", "react/jsx-runtime", "react-is", "preact"]) assert.ok(imports(`import x from "${spec}";\nexport const y = x;\n`).length > 0, spec);
  assert.deepEqual(imports('import { useState } from "react";\nexport const y = useState;\n'), []);
  assert.equal(violation("module-files", "node:test", join(dir, "test", "a.test.ts"), dir), null);
  for (const pkg of ["shell-core", "daemon", "ui", "module-files"]) assert.match(violation(pkg, "@axis/module-files", src, dir) ?? "", /no package imports a module/, pkg);
  assert.match(violation("shell-core", "@axis/module-files/manifest") ?? "", /no package imports a module/);
});

const MANIFEST = 'import type { ModuleManifest } from "@axis/shell-sdk";\nexport const manifest = { manifestVersion: 1, id: "axis.files", version: "1.0.0", title: "Files", requires: { contracts: { "axis.files/1": ["list", "read"] } }, contributes: { routes: [{ id: "tree", title: "Files" }] } } satisfies ModuleManifest;\n';

test("the manifest file: a type-only shell-sdk import and one plain data export, nothing else", () => {
  const ok = scanManifestFile("m.ts", MANIFEST);
  assert.deepEqual(ok.violations, []);
  assert.equal(readManifest(ok.manifest).ok, true, "the data is a manifest the reader accepts");
  const bad = {
    "its own entry": 'import "./index.js";\n' + MANIFEST,
    "a value import of shell-sdk": MANIFEST.replace("import type {", "import {"),
    "an inline type import": MANIFEST.replace("import type { ModuleManifest }", "import { type ModuleManifest }"),
    "a re-export": MANIFEST + 'export * from "./index.js";\n',
    "a named re-export": MANIFEST + 'export { activate } from "./index.js";\n',
    "a type re-export of another package": MANIFEST + 'export type { X } from "@axis/protocol";\n',
    "a dynamic import": MANIFEST.replace('title: "Files"', 'title: "Files", x: import("./index.js")'),
    "a call": MANIFEST.replace('"1.0.0"', "String(1)"),
    "a spread": MANIFEST.replace("{ manifestVersion: 1,", "{ ...base, manifestVersion: 1,"),
    "a getter": MANIFEST.replace('title: "Files",', 'get title() { return "Files"; },'),
    "a computed key": MANIFEST.replace('title: "Files",', '["title"]: "Files",'),
    "a let": MANIFEST.replace("export const manifest", "export let manifest"),
    "two exports": MANIFEST + "export const other = 1;\n",
    "no export": 'import type { ModuleManifest } from "@axis/shell-sdk";\n',
    "a __proto__ key": MANIFEST.replace('title: "Files",', '__proto__: {}, title: "Files",'),
  };
  for (const [what, src] of Object.entries(bad)) assert.notDeepEqual(scanManifestFile("m.ts", src).violations, [], what);
});

test("daemon pairs: literal pairs only; the source's set must equal the manifest's", () => {
  const r = scanModuleDaemonPairs("s.ts", 'export async function f(ctx: any) { await ctx.daemon.request("axis.files/1", "list", {}); await ctx.daemon.request("axis.files/1", "read", {}); }\n');
  assert.deepEqual(r.violations, []);
  assert.deepEqual([...r.pairs].sort(), ["axis.files/1 list", "axis.files/1 read"]);
  for (const src of ["const d = ctx.daemon; d.request('axis.files/1', 'list', {});", "const { daemon } = ctx; daemon.request('axis.files/1', 'list', {});", "Reflect.apply(Reflect.get(ctx.daemon, 'request'), ctx.daemon, ['axis.files/1', 'list', {}]);", "Object.values(ctx.daemon)[0]('axis.files/1', 'list', {});", "f(ctx.daemon);", "ctx['daemon'].request('axis.files/1', 'list', {});", "const c = 'axis.files/1'; ctx.daemon.request(c, 'list', {});", "ctx.daemon.request('axis.files/1', m, {});", "const r = ctx.daemon.request;", "const { request } = ctx.daemon;", "ctx.daemon['request']('axis.files/1', 'list', {});", "ctx.daemon[k]('axis.files/1', 'list', {});"]) {
    assert.notDeepEqual(scanModuleDaemonPairs("s.ts", src).violations, [], src);
  }
  assert.deepEqual(scanModuleDaemonPairs("s.ts", "const a = [1]; const i = 0; export const x = a[i] + ctx.rows[i];").violations, [], "ordinary indexing is not a request");
  // A bracket `request` on a receiver the daemon check cannot name: the bracket rule alone flags it, and nothing is a pair.
  for (const src of ['ctx["dae" + "mon"]["request"]("axis.files/1", "list", {});', 'const o = { request: (c, m, p) => 0 }; o["request"]("axis.git/1", "push", {});']) {
    const r = scanModuleDaemonPairs("s.ts", src);
    assert.deepEqual(r.violations, ["s.ts:1: a bracket member access (request is called by name only)"], src);
    assert.deepEqual([...r.pairs], [], src);
  }
});

/** A fixture repo with one module package; `edit` changes its files. */
function fixture(edit = (files) => files) {
  const base = mkdtempSync(join(tmpdir(), "axis-module-boundary-"));
  const files = edit({
    "package.json": JSON.stringify({ name: "@axis/module-files", type: "module", private: true, exports: { ".": { types: "./dist/src/index.d.ts", default: "./dist/src/index.js" }, "./manifest": { types: "./dist/src/manifest.d.ts", default: "./dist/src/manifest.js" } } }),
    "tsconfig.json": readFileSync(join(REPO, "packages/module-files/tsconfig.json"), "utf8"),
    "src/manifest.ts": MANIFEST,
    "src/index.ts": 'import type { ModuleContext } from "@axis/shell-sdk";\nexport async function activate(ctx: ModuleContext) { await ctx.daemon.request("axis.files/1", "list", {}); await ctx.daemon.request("axis.files/1", "read", {}); }\n',
    "test/index.test.ts": 'import { test } from "node:test";\nimport { activate } from "../src/index.js";\ntest("x", () => void activate);\n',
  });
  for (const [rel, text] of Object.entries(files)) {
    const p = join(base, PKG, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, text);
  }
  return base;
}

test("a module package: every rule at once, and each break of it fails", () => {
  const check = (edit) => {
    const base = fixture(edit);
    try {
      return checkModulePackage(base, "module-files", readManifest);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  };
  assert.deepEqual(check(), []);
  const breaks = {
    "a pair not declared": (f) => ({ ...f, "src/index.ts": f["src/index.ts"].replace('"read"', '"stat"') }),
    "a declared pair never sent": (f) => ({ ...f, "src/index.ts": f["src/index.ts"].replace(/ await ctx\.daemon\.request\("axis\.files\/1", "read", \{\}\);/, "") }),
    "shell-core imported": (f) => ({ ...f, "src/index.ts": 'import "@axis/shell-core";\n' + f["src/index.ts"] }),
    "a manifest importing its entry": (f) => ({ ...f, "src/manifest.ts": 'import "./index.js";\n' + f["src/manifest.ts"] }),
    "no manifest": (f) => { const { ["src/manifest.ts"]: _m, ...rest } = f; return rest; },
    "a manifest the reader refuses": (f) => ({ ...f, "src/manifest.ts": f["src/manifest.ts"].replace('"axis.files/1": ["list", "read"]', '"axis.approvals/1": ["pending"]') }),
    "an id that is not the package's": (f) => ({ ...f, "src/manifest.ts": f["src/manifest.ts"].replace('id: "axis.files"', 'id: "axis.other"') }),
    "a plain JavaScript file": (f) => ({ ...f, "src/extra.js": "export const x = 1;\n" }),
    "a test importing another module": (f) => ({ ...f, "test/index.test.ts": 'import "@axis/module-changes";\n' + f["test/index.test.ts"] }),
    "the manifest subpath naming the entry": (f) => ({ ...f, "package.json": f["package.json"].replace('"default":"./dist/src/manifest.js"', '"default":"./dist/src/index.js"') }),
    "a third export": (f) => ({ ...f, "package.json": f["package.json"].replace('"./manifest":', '"./internals":{"default":"./dist/src/x.js"},"./manifest":') }),
    "a main field": (f) => ({ ...f, "package.json": f["package.json"].replace('"private":true', '"private":true,"main":"./dist/src/index.js"') }),
    "no package.json": (f) => { const { ["package.json"]: _p, ...rest } = f; return rest; },
    "no tsconfig": (f) => { const { ["tsconfig.json"]: _t, ...rest } = f; return rest; },
    "a JSX factory": (f) => ({ ...f, "tsconfig.json": f["tsconfig.json"].replace('"jsx": "react-jsx"', '"jsx": "react", "jsxFactory": "h"') }),
    "paths for the bundler": (f) => ({ ...f, "tsconfig.json": f["tsconfig.json"].replace('"jsx": "react-jsx"', '"jsx": "react-jsx", "paths": { "react": ["./src/fake-react.ts"] }') }),
    "no emit helpers": (f) => ({ ...f, "tsconfig.json": f["tsconfig.json"].replace('"jsx": "react-jsx"', '"jsx": "react-jsx", "noEmitHelpers": true') }),
    "another base": (f) => ({ ...f, "tsconfig.json": f["tsconfig.json"].replace('"../../tsconfig.base.json"', '"./other.json"') }),
    "another lib": (f) => ({ ...f, "tsconfig.json": f["tsconfig.json"].replace('"DOM.Iterable"', '"DOM.Iterable", "WebWorker"') }),
    "a top-level key": (f) => ({ ...f, "tsconfig.json": f["tsconfig.json"].replace('"include"', '"watchOptions": {}, "include"') }),
    "an exclude": (f) => ({ ...f, "tsconfig.json": f["tsconfig.json"].replace('"include"', '"exclude": ["test"], "include"') }),
    "another include": (f) => ({ ...f, "tsconfig.json": f["tsconfig.json"].replace('["src", "test"]', '["src", "test", "../shell-core/src"]') }),
    "another reference": (f) => ({ ...f, "tsconfig.json": f["tsconfig.json"].replace('[{ "path": "../shell-sdk" }]', '[{ "path": "../shell-sdk" }, { "path": "../shell-core" }]') }),
    "a daemon alias": (f) => ({ ...f, "src/index.ts": f["src/index.ts"].replace("export async function", "export const alias = (c: any) => c.daemon;\nexport async function") }),
  };
  for (const [what, edit] of Object.entries(breaks)) assert.notDeepEqual(check(edit), [], what);
});

test("the bundler takes a module's tsconfig paths, so the package check refuses them before any build", async () => {
  const base = fixture((f) => ({
    ...f,
    "tsconfig.json": f["tsconfig.json"].replace('"jsx": "react-jsx"', '"jsx": "react-jsx", "paths": { "react": ["./src/fake-react.ts"] }'),
    "src/fake-react.ts": 'export const useEffect = () => "module-own-react";\n',
    "src/use.ts": 'import { useEffect } from "react";\nexport const u = useEffect;\n',
  }));
  try {
    writeFileSync(join(base, "tsconfig.base.json"), readFileSync(join(REPO, "tsconfig.base.json"), "utf8"));
    assert.ok(checkModulePackage(base, "module-files", readManifest).includes(`${PKG}/tsconfig.json: compilerOptions.paths is not the build's`));
    const r = await build({ entryPoints: [join(base, PKG, "src/use.ts")], bundle: true, write: false, format: "esm", logLevel: "silent", absWorkingDir: base });
    assert.match(r.outputFiles[0].text, /module-own-react/, "the bundler resolved react to the module's own file through its tsconfig");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the bundle check: a dynamic import from the table is no eager edge; a static import of a module is", async () => {
  const base = mkdtempSync(join(tmpdir(), "axis-module-chunks-"));
  try {
    mkdirSync(join(base, "packages", "module-files", "src"), { recursive: true });
    writeFileSync(join(base, "packages", "module-files", "index.js"), "export const activate = () => 1;\n");
    const manifest = (extra) => writeFileSync(join(base, "packages", "module-files", "src", "manifest.js"), `${extra}export const manifest = { id: "axis.files" };\n`);
    manifest("");
    writeFileSync(join(base, "modules.js"), 'import { manifest } from "./packages/module-files/src/manifest.js";\nexport const MODULES = [{ manifest, load: () => import("./packages/module-files/index.js") }];\n');
    const isModule = (p) => /(^|\/)packages\/module-[^/]+\//.test(p);
    const run = async (entry) => {
      writeFileSync(join(base, "main.js"), entry);
      return (await build({ entryPoints: [join(base, "main.js")], bundle: true, write: false, metafile: true, format: "esm", splitting: true, outdir: join(base, "out"), absWorkingDir: base, logLevel: "silent" })).metafile;
    };
    const lazy = moduleEdges(await run('import { MODULES } from "./modules.js";\nconsole.log(MODULES);\n'), isModule, "modules.js");
    assert.deepEqual(lazy.eager, []);
    assert.deepEqual(lazy.dynamicFrom, []);
    assert.ok(lazy.reached >= 2);
    const eager = moduleEdges(await run('import { MODULES } from "./modules.js";\nimport { activate } from "./packages/module-files/index.js";\nconsole.log(MODULES, activate);\n'), isModule, "modules.js");
    assert.deepEqual(eager.eager, ["packages/module-files/index.js"]);
    manifest('import { activate } from "../index.js";\nconsole.log(activate);\n');
    const pulled = moduleEdges(await run('import { MODULES } from "./modules.js";\nconsole.log(MODULES);\n'), isModule, "modules.js");
    assert.deepEqual(pulled.eager, ["packages/module-files/index.js", "packages/module-files/src/manifest.js"], "a manifest that imports its module's code");
    manifest("");
    const manifestElsewhere = moduleEdges(await run('import { MODULES } from "./modules.js";\nimport { manifest } from "./packages/module-files/src/manifest.js";\nconsole.log(MODULES, manifest);\n'), isModule, "modules.js");
    assert.deepEqual(manifestElsewhere.dynamicFrom, ["main.js"], "a manifest imported outside the table");
    const elsewhere = moduleEdges(await run('const m = () => import("./packages/module-files/index.js");\nconsole.log(m);\n'), isModule, "modules.js");
    assert.deepEqual(elsewhere.dynamicFrom, ["main.js"], "a loader outside the table");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("only first-party modules load: the allow-list names exactly the module packages' ids, and no production file widens it", () => {
  const FIRST_PARTY = "apps/desktop/renderer/modules/firstParty.ts";
  const list = /new Set\(\[([^\]]*)\]\)/.exec(read(FIRST_PARTY))?.[1] ?? "";
  const ids = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  const idOf = (p) => /\bid: "([^"]+)"/.exec(readFileSync(join(REPO, "packages", p, "src", "manifest.ts"), "utf8"))?.[1];
  assert.deepEqual(ids, [...MODULE_PACKAGES].map(idOf).sort(), "a new module package needs its id in the first-party list, and the list names nothing else");
  // The registry gets the list from the loader; only tests and the dev-only smoke pages pass another (App's `firstParty`).
  const widen = FILES.filter((f) => /\bfirstParty\b/.test(read(f)) && f !== FIRST_PARTY).sort();
  assert.deepEqual(widen, ["apps/desktop/renderer/App.tsx", "apps/desktop/renderer/modules/useModules.ts"]);
  assert.match(read("apps/desktop/renderer/modules/useModules.ts"), /registerModules\(entries, firstParty\)/);
  assert.match(read("apps/desktop/renderer/modules/useModules.ts"), /firstParty: ReadonlySet<string> = FIRST_PARTY_MODULES\)/);
});
