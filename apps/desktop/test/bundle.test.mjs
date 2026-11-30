// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The bundle (scripts/bundle.mjs, run by the test script before this): what dist/app holds and what each bundle reaches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { appDir, bundle } from "../scripts/bundle.mjs";

const out = mkdtempSync(join(tmpdir(), "axis-desktop-bundle-"));
const meta = await bundle(out);
test.after(() => rmSync(out, { recursive: true, force: true }));

test("dist/app holds main, preload, the page, its stylesheet and script, and the notices", () => {
  for (const f of ["main.cjs", "preload.cjs", "daemon.cjs", "daemon-entry.cjs", "pty.cjs", "pty-entry.cjs", "renderer/index.html", "renderer/shell.css", "renderer/renderer.js", "THIRD-PARTY-NOTICES.txt"]) {
    assert.ok(existsSync(join(out, f)), f);
  }
});

test("the production renderer has no development entry, and the development bundle does (it is built from dev-main.tsx on the fake)", async () => {
  const prod = Object.keys(meta.renderer.inputs);
  assert.ok(prod.some((i) => i.endsWith("renderer/main.tsx")), "the production entry");
  assert.deepEqual(prod.filter((i) => /dev-main/.test(i)), [], "no development entry in production");
  const devOut = mkdtempSync(join(tmpdir(), "axis-desktop-dev-bundle-"));
  try {
    const dev = (await bundle(devOut, { dev: true })).renderer;
    const inputs = Object.keys(dev.inputs);
    assert.ok(inputs.some((i) => i.endsWith("renderer/dev-main.tsx")), "the development bundle is built from dev-main.tsx");
    assert.ok(inputs.some((i) => /shell-core\/dist\/src\/testing\//.test(i)), "and carries the fake, so the production check above is not vacuous");
    assert.match(rendererText(devOut), /Sample data from the development scenario/);
  } finally {
    rmSync(devOut, { recursive: true, force: true });
  }
  assert.doesNotMatch(rendererText(out), /Sample data from the development scenario|onerror=alert|billing-service/, "no development text in production, in any emitted file");
});

test("the renderer bundle carries no test or development code: nothing of @axis/shell-core/testing (the fake daemon, OS-5b)", () => {
  const inputs = Object.keys(meta.renderer.inputs);
  assert.ok(inputs.some((i) => i.includes("packages/shell-core/dist/src/")), "shell-core is bundled, so the check is not vacuous");
  assert.ok(existsSync(join(appDir, "..", "..", "packages", "shell-core", "dist", "src", "testing", "axisFakeDaemon.js")), "the fake is built");
  assert.deepEqual(inputs.filter((i) => /shell-core\/(dist\/)?(src\/)?testing\//.test(i)), []);
  const js = rendererText(out);
  assert.doesNotMatch(js, /billing-service|AxisFakeDaemonClient|AxisFakeProjectBridge/, "no recorded scenario or fake class text, in any emitted file");
  assert.deepEqual(inputs.filter((i) => /sample-module/.test(i)), [], "the test-only module (test/fixtures/sample-module.tsx) never ships");
  assert.doesNotMatch(js, /axis\.sample|Sample module view/, "nor its text");
});

test("the renderer bundle runs in strict mode: its first statement is the directive, so a plain function's this is undefined", () => {
  const js = readFileSync(join(out, "renderer", "renderer.js"), "utf8");
  assert.ok(js.startsWith('"use strict";'), js.slice(0, 40));
  const sloppy = spawnSync(process.execPath, ["-e", `${js.slice(0, '"use strict";'.length)}\nprocess.stdout.write(String((function () { return this; })()))`], { encoding: "utf8" });
  assert.equal(sloppy.stdout, "undefined", "the directive makes this undefined in a plain function");
});

test("the renderer bundle reaches no Node built-in and no Electron; main and preload keep Electron external", () => {
  const inputs = Object.keys(meta.renderer.inputs);
  assert.ok(inputs.some((i) => i.includes("node_modules/react-dom/")), "react-dom is bundled");
  assert.ok(inputs.some((i) => i.includes("packages/ui/dist/src/tokens.js")), "the tokens are bundled");
  for (const i of inputs) assert.doesNotMatch(i, /^node:|node_modules\/electron\//, i);
  for (const name of ["main", "preload"]) {
    const imports = Object.values(meta[name].outputs).flatMap((o) => o.imports);
    assert.ok(imports.every((i) => i.external === true && (i.path === "electron" || i.path.startsWith("node:") || ["path"].includes(i.path))), name);
  }
  assert.ok(Object.values(meta.main.outputs).flatMap((o) => o.imports).some((i) => i.path === "electron"), "main imports electron");
});

test("the page has a strict CSP: nothing by default, scripts and styles from the bundle only, Trusted Types required", () => {
  const html = readFileSync(join(out, "renderer", "index.html"), "utf8");
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
  assert.ok(csp, "a CSP meta tag");
  const dirs = new Map(csp.split(";").map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(" ")]));
  assert.equal(dirs.get("default-src"), "'none'");
  assert.equal(dirs.get("script-src"), "'self'");
  assert.equal(dirs.get("style-src"), "'self'");
  assert.equal(dirs.get("connect-src"), "'none'");
  assert.equal(dirs.get("object-src"), "'none'");
  assert.equal(dirs.get("require-trusted-types-for"), "'script'");
  assert.equal(dirs.get("trusted-types"), "'none'");
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/, "no inline script");
  assert.doesNotMatch(html, /\sstyle=|<style/, "no inline style");
});

// OS-3.1: main reaches the daemon host only through its narrow `./main` subpath. The budget is on the code esbuild emits for main's
// inputs (the metafile's bytesInOutput), not the file size, which also holds a path comment per module and so grows with the
// checkout's depth. Measured at 1,122,574 bytes when this was first set (zod is about 751 KB of it, needed for the control messages);
// the budget leaves about 5% headroom and fails when exceeded. OS-3.2b: the smoke probes are built only into the smoke bundle,
// and main's build drops dead code (`minifySyntax`): measured at 1,102,930 bytes then.
export const MAIN_BUNDLE_BUDGET = 1_180_000;
const MAIN_DAEMON_HOST_INPUTS = [
  "src/control/messages.js",
  "src/control/secrets-messages.js",
  "src/main/anchor-file.js",
  "src/main/anchor-store.js",
  "src/main/answers.js",
  "src/main/attest-sign.js",
  "src/main/connect-broker.js",
  "src/main/index.js",
  "src/main/native-queue.js",
  // OS-3b: the own shell's project actions (never the overlay's project-actions.js).
  "src/main/own-project-actions.js",
  "src/main/pty-handover-acked.js",
  "src/main/pty-handover.js",
  "src/main/pty-launch.js",
  "src/main/pty-supervisor.js",
  // PV-N0c-2: the secret store, its readiness, records and folder, and its answers.
  "src/main/secret-answers.js",
  "src/main/secret-files.js",
  "src/main/secret-readiness.js",
  "src/main/secret-records.js",
  "src/main/secret-store-types.js",
  "src/main/secret-store.js",
  "src/main/settings-scope.js",
  "src/main/window-lifecycle.js",
  "src/supervisor-env.js",
  "src/supervisor-types.js",
  "src/supervisor.js",
];

test("main reaches exactly the daemon host's main-side modules, and stays within its size budget", () => {
  const inputs = Object.keys(meta.main.inputs).filter((i) => i.includes("packages/daemon-host/")).map((i) => i.replace(/.*packages\/daemon-host\/dist\//, "")).sort();
  assert.deepEqual(inputs, MAIN_DAEMON_HOST_INPUTS, "exactly these modules: a new one is a reviewed change to this list");
  const all = Object.keys(meta.main.inputs);
  assert.ok(!all.some((i) => /packages\/(audit|journal|worktrees|runs|review|broker|git-ops|git-snapshot|vault)\//.test(i)), "none of the daemon's own packages");
  // OS-3.2: test-only code (a package's testing/ helpers, the tier-4 seeding tool) never reaches main, the preload or the children.
  for (const [name, m] of Object.entries(meta)) assert.deepEqual(testOnlyInputs(m), [], `no test-only input in the ${name} bundle`);
  const imports = Object.values(meta.main.outputs).flatMap((o) => o.imports);
  assert.ok(!imports.some((i) => i.path === "node:sqlite"), "no node:sqlite");
  const out = Object.values(meta.main.outputs)[0];
  const code = Object.values(out.inputs).reduce((sum, i) => sum + i.bytesInOutput, 0);
  assert.ok(code <= MAIN_BUNDLE_BUDGET, `main's code is ${code} bytes, over its budget of ${MAIN_BUNDLE_BUDGET}`);
  // OS-3b §5: the own shell never reads the Workspace Trust model; the Code OSS overlay builds that check itself.
  assert.ok(!inputs.includes("src/main/trust-model.js") && !inputs.includes("src/main/project-actions.js"), "main reaches neither the Workspace Trust model nor the overlay's project actions");
});

test("@axis/daemon-host exports exactly its root, ./main, ./entry, ./signal-guard and the test-only conformance list", () => {
  const pkg = JSON.parse(readFileSync(join(appDir, "..", "..", "packages", "daemon-host", "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.exports), [".", "./main", "./entry", "./signal-guard", "./testing/secrets-conformance"]);
  // PV-N0c-2: the conformance list resolves under the `test` condition only, with no unconditional fallback.
  assert.deepEqual(Object.keys(pkg.exports["./testing/secrets-conformance"]), ["test"]);
  assert.equal(pkg.exports["./main"].default, "./dist/src/main/index.js");
  assert.equal(pkg.exports["./entry"].default, "./dist/src/entry.js");
});

// OS-3p: the native backend's package reaches NO bundle until its loader lands (P4), and then only the pty entry's.
test("no bundle reaches node-pty yet", () => {
  for (const [name, m] of Object.entries(meta)) {
    assert.deepEqual(Object.keys(m.inputs).filter((i) => /node_modules\/node-pty\//.test(i)), [], `the ${name} bundle reaches node-pty`);
    // Nor as an external import (which would leave no input behind).
    const imports = Object.values(m.outputs).flatMap((o) => o.imports.map((i) => i.path));
    assert.deepEqual(imports.filter((i) => /(^|\/)node-pty(\/|$)/.test(i)), [], `the ${name} bundle imports node-pty`);
  }
  // Nor by a specifier built at run time (a string-built require, createRequire(...)("node-pty")): the emitted text itself.
  for (const f of bundleTexts()) assert.equal(nodePtyMention(readFileSync(f, "utf8")), false, `${f} names node-pty`);
});

/** The text of every JavaScript file the renderer emitted (the entry and each chunk), joined: a text check reads all of it. */
function rendererText(root) {
  const files = bundleTexts(join(root, "renderer"));
  assert.ok(files.some((f) => f.endsWith("/renderer/renderer.js")) && files.some((f) => f.includes("/renderer/chunks/")), "the entry and its chunks are read");
  return files.map((f) => readFileSync(f, "utf8")).join("\n");
}

/** Every emitted JavaScript file of the app bundle. */
function bundleTexts(root = out) {
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else if (/\.(c|m)?js$/.test(e.name)) files.push(join(d, e.name));
    }
  };
  walk(root);
  return files;
}
/** The specifier as a string in the emitted text (quoted, or split in two); a path in a comment is not a load. */
const nodePtyMention = (text) => /["'`]node-pty(\/[^"'`]*)?["'`]|["'`]node["'`]\s*\+\s*["'`]-pty["'`]/.test(text);
test("the node-pty scan catches a dynamic require and a split specifier (it is not vacuous)", () => {
  assert.equal(nodePtyMention('createRequire(__filename)("node-pty")'), true);
  assert.equal(nodePtyMention("require(\"node\" + \"-pty\")"), true);
  assert.equal(nodePtyMention("require(\"@axis/pty-process\")"), false);
  assert.equal(nodePtyMention("// ../../packages/pty-process/dist/src/node-pty.js"), false, "a source path comment");
  assert.equal(nodePtyMention("require('node-pty/lib/index.js')"), true);
  assert.ok(bundleTexts().length > 3, "the scan reads the emitted files");
  // The renderer is an ES module with code splitting (D2): a dynamic-import chunk under renderer/chunks/ is walked and caught
  // too (the real chunks are walked above; a planted one proves the walk reads a chunk's text).
  const planted = mkdtempSync(join(tmpdir(), "axis-bundle-chunks-"));
  try {
    mkdirSync(join(planted, "renderer", "chunks"), { recursive: true });
    writeFileSync(join(planted, "renderer", "chunks", "module-abc123.js"), 'export const x = () => import("node-pty");');
    const found = bundleTexts(planted);
    assert.deepEqual(found.map((f) => f.slice(planted.length)), ["/renderer/chunks/module-abc123.js"]);
    assert.equal(nodePtyMention(readFileSync(found[0], "utf8")), true);
  } finally {
    rmSync(planted, { recursive: true, force: true });
  }
});

test("the forked files reach only their guard, and load their entry bundle by import()", () => {
  for (const name of ["daemon", "pty"]) {
    const inputs = Object.keys(meta[name].inputs).filter((i) => !i.startsWith("<"));
    assert.equal(inputs.filter((i) => i.includes("packages/")).length, 1, `${name}: one package module, the guard`);
    assert.ok(inputs.some((i) => i.endsWith("signal-guard.js")), `${name}: the guard`);
    const imports = Object.values(meta[name].outputs).flatMap((o) => o.imports);
    assert.deepEqual(imports.map((i) => [i.path, i.kind, i.external]), [[`./${name}-entry.cjs`, "dynamic-import", true]], name);
  }
});

test("the bundle is the same whatever directory it is built from (absWorkingDir)", async () => {
  const here = mkdtempSync(join(tmpdir(), "b-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "axis-desktop-bundle-a-much-longer-directory-name-to-move-the-cwd-"));
  try {
    await bundle(here);
    // esbuild's service keeps the working directory it started with, so the second build runs in a child started elsewhere.
    const script = `import(${JSON.stringify(pathToFileURL(join(appDir, "scripts", "bundle.mjs")).href)}).then((m) => m.bundle(${JSON.stringify(join(elsewhere, "out"))}))`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: elsewhere, encoding: "utf8", timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    for (const f of ["main.cjs", "daemon.cjs", "pty.cjs", "preload.cjs"]) {
      assert.equal(readFileSync(join(here, f)).length, readFileSync(join(elsewhere, "out", f)).length, f);
    }
  } finally {
    rmSync(here, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

// OS-3.2b review: a release build has no behaviour an environment variable can select. The production main holds none of the
// smoke modes or probes; the smoke bundle does (a positive control, so a renamed marker cannot make this pass vacuously).
const PROBE_MARKERS = ["AXIS_DESKTOP_SMOKE", "AXIS_DESKTOP_CONNECT", "AXIS_DESKTOP_TIER4", "AXIS_DESKTOP_CLIENT", "runClientProbe", "AXIS_DESKTOP_BOUNDARY", "AXIS_DESKTOP_ANCHOR", "runConnectProbe", "runTier4Probe", "runBoundaryProbe", "windowModes", "anchorMode", "AXIS_DESKTOP_PROJECTS", "runProjectsProbe", "createScriptedDialogs", "showNativeBox", "armTrustFlip"];
test("the production main bundle holds no smoke mode or probe; the smoke bundle does", async () => {
  const prod = readFileSync(join(out, "main.cjs"), "utf8");
  for (const m of PROBE_MARKERS) assert.equal(prod.includes(m), false, `production main.cjs contains ${m}`);
  // OS-3b: no use of the scripted dialog port survives in production (every use is guarded by the smoke-build define).
  assert.equal(prod.includes("scripted."), false, "production main.cjs uses the scripted dialog port");
  const smokeOut = mkdtempSync(join(tmpdir(), "axis-desktop-smoke-bundle-"));
  try {
    await bundle(smokeOut, { smoke: true });
    const smoke = readFileSync(join(smokeOut, "main.cjs"), "utf8");
    // Every marker, so a renamed probe symbol cannot make the production check above pass vacuously.
    for (const m of PROBE_MARKERS) assert.ok(smoke.includes(m), `the smoke bundle holds ${m}`);
  } finally {
    rmSync(smokeOut, { recursive: true, force: true });
  }
});

test("modules (OS-7): no static edge from the renderer entry reaches a module's files, and only the module table loads one", async () => {
  const { moduleEdges } = await import("../../../scripts/lint/module-rules.mjs");
  const isModule = (p) => /(^|\/)packages\/module-[^/]+\//.test(p);
  const edges = moduleEdges(meta.renderer, isModule, "renderer/modules.ts");
  assert.ok(edges.reached > 50, `the walk followed the renderer's imports (${edges.reached} inputs)`);
  assert.deepEqual(edges.eager, [], "no module code in the initial bundle");
  assert.deepEqual(edges.dynamicFrom, [], "a module loaded from anywhere but the module table");
});

test("npm run dev starts the development bundle on throwaway state: profile and data roots under one temporary root", async () => {
  const { devLaunch } = await import("../scripts/dev.mjs");
  const { axisDataRoots } = await import("@axis/daemon-host/main");
  const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
  assert.equal(pkg.scripts.dev, "node scripts/dev.mjs", "the dev script goes through the launcher");
  const root = join(tmpdir(), "axis-dev-example");
  const { env, args, dirs } = devLaunch(root, { HOME: "/home/real", USERPROFILE: "C:\\Users\\real", XDG_DATA_HOME: "/home/real/.local/share", LOCALAPPDATA: "C:\\Users\\real\\AppData\\Local", DISPLAY: ":0" });
  assert.equal(env.DISPLAY, ":0", "the rest of the environment is kept");
  assert.ok(dirs.every((d) => d.startsWith(root)));
  assert.deepEqual(args, [`--user-data-dir=${join(root, "profile")}`, join(appDir, "dist", "dev-app", "main.cjs")]);
  for (const platform of ["linux", "darwin"]) {
    const roots = axisDataRoots(platform, env, env.HOME);
    assert.ok(roots.dataDir.startsWith(root) && roots.worktreeRoot.startsWith(root), `${platform}: ${roots.dataDir}`);
  }
  assert.equal(env.LOCALAPPDATA, join(root, "data"), "win32 data roots follow LOCALAPPDATA");
});

/**
 * PV-N0c-2 (secret-broker-main.md §4): what no production bundle may reach, after separator normalisation: a `testing/` or
 * `test/` path segment, or a conformance file. A bundle with no inputs at all is reported too, so the check is never vacuous.
 */
function testOnlyInputs(m) {
  const inputs = Object.keys(m.inputs).map((i) => i.split("\\").join("/"));
  if (inputs.length === 0) return ["(no inputs)"];
  return inputs.filter((i) => /(^|\/)(testing|test)\//.test(i) || /(^|\/)secrets-conformance[^/]*$/.test(i));
}

const probe = (contents, conditions) =>
  build({ stdin: { contents, resolveDir: join(appDir, "main"), loader: "ts" }, bundle: true, write: false, metafile: true, platform: "node", format: "cjs", logLevel: "silent", absWorkingDir: appDir, external: ["electron"], ...(conditions === undefined ? {} : { conditions }) });

test("the test-only check fails for each way the conformance list could reach a bundle, and the subpath needs the test condition", async () => {
  assert.deepEqual(testOnlyInputs({ inputs: {} }), ["(no inputs)"], "an empty graph is reported");
  const viaPackage = 'import { RAW_SCENARIOS } from "@axis/daemon-host/testing/secrets-conformance"; console.log(RAW_SCENARIOS.length);';
  await assert.rejects(probe(viaPackage), /Could not resolve "@axis\/daemon-host\/testing\/secrets-conformance"/, "without the test condition the subpath does not resolve");
  const turnedOn = await probe(viaPackage, ["test"]);
  assert.ok(testOnlyInputs(turnedOn.metafile).some((i) => i.endsWith("dist/testing/secrets-conformance.js")), "the test condition turned on: caught");
  const bypass = await probe('import { RAW_SCENARIOS } from "../../../packages/daemon-host/dist/testing/secrets-conformance.js"; console.log(RAW_SCENARIOS.length);');
  assert.ok(testOnlyInputs(bypass.metafile).length > 0, "a relative import around the exports map: caught");
  const clean = await probe('import { createMainSecrets } from "@axis/daemon-host/main"; console.log(typeof createMainSecrets);');
  assert.deepEqual(testOnlyInputs(clean.metafile), [], "the production subpath alone passes");
});

/** Every file under `dir`, relative and sorted. */
function listFiles(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(join(dir, e.name), base) : [relative(base, join(dir, e.name)).split(sep).join("/")])).sort();
}

/** A page that needs module semantics: a static import of a shared chunk and a dynamic import of a lazy one. */
async function splitFixture(work, lazyName = "lazy") {
  const { rendererBuildOptions } = await import("../scripts/bundle.mjs");
  const src = join(work, "src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "shared.js"), 'export const shared = "shared-text";\n');
  writeFileSync(join(src, `${lazyName}.js`), 'import { shared } from "./shared.js";\nexport const value = `only-in-the-chunk:${shared}`;\n');
  writeFileSync(join(src, "main.js"), `import { shared } from "./shared.js";\nconsole.log(shared);\nimport(${JSON.stringify(`./${lazyName}.js`)}).then((m) => console.log(m.value));\n`);
  return build({ ...rendererBuildOptions(join(work, "page"), join(src, "main.js")), logLevel: "silent" });
}

test("the shipped files are exactly these: the renderer is renderer.js, its legal file, the page and its style, and its chunks (bundle-modules.test.mjs)", () => {
  const files = listFiles(out).filter((f) => f !== "LICENSES.chromium.html");
  const chunks = files.filter((f) => f.startsWith("renderer/chunks/"));
  assert.deepEqual(chunks.map((f) => f.replace(/-[A-Z0-9]{8}\./, "-#.")).sort(), ["renderer/chunks/chunk-#.js", "renderer/chunks/chunk-#.js.LEGAL.txt", "renderer/chunks/module-files-#.js"], "one shared chunk and its legal file, and one module chunk");
  assert.deepEqual(files.filter((f) => !chunks.includes(f)), [
    "THIRD-PARTY-NOTICES.txt",
    "daemon-entry.cjs",
    "daemon.cjs",
    "main.cjs",
    "preload.cjs",
    "pty-entry.cjs",
    "pty.cjs",
    "renderer/index.html",
    "renderer/renderer.js",
    "renderer/renderer.js.LEGAL.txt",
    "renderer/shell.css",
  ]);
});

test("the renderer is an ES module with code splitting: the page loads it as a module script and a dynamic import is its own chunk", async () => {
  const { unservableRendererFiles } = await import("../scripts/bundle.mjs");
  const html = readFileSync(join(out, "renderer", "index.html"), "utf8");
  assert.match(html, /<script type="module" src="\.\/renderer\.js"><\/script>/);
  assert.equal(html.match(/<script\b/g)?.length, 1, "one script element, no inline script");
  assert.deepEqual(unservableRendererFiles(meta.renderer, join(out, "renderer"), ["index.html", "shell.css"]), [], "every product file passes the app scheme handler, and the files written are the files listed");
  const work = mkdtempSync(join(tmpdir(), "axis-renderer-split-"));
  try {
    const r = await splitFixture(work);
    const files = listFiles(join(work, "page")).filter((f) => !f.endsWith(".LEGAL.txt"));
    assert.equal(files.filter((f) => /^chunks\/lazy-[A-Z0-9]+\.js$/.test(f)).length, 1, files.join(", "));
    assert.equal(files.filter((f) => /^chunks\/chunk-[A-Z0-9]+\.js$/.test(f)).length, 1, "the shared module is its own chunk");
    const entry = readFileSync(join(work, "page", "renderer.js"), "utf8");
    assert.doesNotMatch(entry, /only-in-the-chunk/, "the lazy chunk's code is not in the entry");
    assert.match(entry, /import\("\.\/chunks\/lazy-[A-Z0-9]+\.js"\)/, "the entry loads it by a relative dynamic import");
    assert.match(entry, /from"\.\/chunks\/chunk-[A-Z0-9]+\.js"/, "and imports the shared chunk statically: it needs a module script");
    assert.deepEqual(unservableRendererFiles(r.metafile, join(work, "page")), []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("names the browser would ask for differently are caught too: a # in a name, and a backslash on Linux", async () => {
  const { unservableRendererFiles } = await import("../scripts/bundle.mjs");
  for (const name of ["x.js#"]) {
    const work = mkdtempSync(join(tmpdir(), "axis-renderer-odd-"));
    try {
      const r = await splitFixture(work, name);
      assert.ok(unservableRendererFiles(r.metafile, join(work, "page")).some((f) => f.includes(name.replace(".js#", ".js"))), name);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  if (process.platform !== "win32") {
    const work = mkdtempSync(join(tmpdir(), "axis-renderer-backslash-"));
    try {
      const r = await splitFixture(work, "a\\b");
      const refused = unservableRendererFiles(r.metafile, join(work, "page"));
      assert.ok(refused.length > 0, "the metafile's name and the file on disk differ");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
});

test("the files written must be the files listed, each way: a listed file missing on disk, and a file on disk not listed", async () => {
  const { appDir: app, unservableRendererFiles } = await import("../scripts/bundle.mjs");
  const work = mkdtempSync(join(tmpdir(), "axis-renderer-listed-"));
  try {
    const dir = join(work, "page");
    mkdirSync(join(dir, "chunks"), { recursive: true });
    writeFileSync(join(dir, "renderer.js"), "");
    const key = (f) => relative(app, join(dir, f)).split(sep).join("/");
    assert.deepEqual(unservableRendererFiles({ outputs: { [key("renderer.js")]: {}, [key("chunks/lazy-ABC.js")]: {} } }, dir), ["chunks/lazy-ABC.js"], "listed, not written");
    writeFileSync(join(dir, "chunks", "other-DEF.js"), "");
    assert.deepEqual(unservableRendererFiles({ outputs: { [key("renderer.js")]: {} } }, dir), ["chunks/other-DEF.js"], "written, not listed");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("bundle() itself refuses an unservable name and leaves no output behind", async () => {
  const work = mkdtempSync(join(tmpdir(), "axis-bundle-refused-"));
  try {
    const src = join(work, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "_internal.js"), "export const v = 1;\n");
    writeFileSync(join(src, "main.js"), 'import("./_internal.js").then((m) => console.log(m.v));\n');
    const target = join(work, "out");
    await assert.rejects(bundle(target, { rendererEntry: join(src, "main.js") }), /the app scheme would refuse chunks\/_internal-/);
    assert.equal(existsSync(target), false, "nothing is left behind");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("a chunk the app scheme would refuse is caught: a source file name the handler does not serve", async () => {
  const { unservableRendererFiles } = await import("../scripts/bundle.mjs");
  const work = mkdtempSync(join(tmpdir(), "axis-renderer-refused-"));
  try {
    const r = await splitFixture(work, "_internal");
    const refused = unservableRendererFiles(r.metafile, join(work, "page"));
    assert.ok(refused.some((f) => /^chunks\/_internal-[A-Z0-9]+\.js$/.test(f)), refused.join(", "));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
