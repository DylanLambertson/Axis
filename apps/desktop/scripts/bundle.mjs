// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Bundles the own shell with the pinned esbuild into dist/app: main.cjs, preload.cjs, daemon.cjs and pty.cjs (Node, CommonJS, Electron
// external), renderer/renderer.js (browser, an ES module; a dynamic import is its own file under renderer/chunks/), the page and its stylesheet, and the notices:
// THIRD-PARTY-NOTICES.txt (generated from the lockfile, scripts/notices.mjs) and, when the Electron runtime is
// installed, its LICENSES.chromium.html (the Chromium licences), which ship next to the app.
//   node scripts/bundle.mjs [--out <dir>] [--smoke] [--dev]   (--dev: the development bundle in dist/dev-app)
import { build } from "esbuild";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { resolveAppPath } from "@axis/desktop-main";
import { fileURLToPath } from "node:url";
import { nativeList, readManifest, stageNative } from "./native-stage.mjs";

export const appDir = dirname(dirname(fileURLToPath(import.meta.url)));
const MANIFEST = join(appDir, "native", "node-pty.manifest.json");
/**
 * The marker of a TEST bundle: one built with the native terminal on (every such build until P6, which changes this rule) or
 * from another manifest than the committed one. Never shippable (assertShippable).
 */
export const TEST_BUNDLE_MARKER = "AXIS-TEST-BUNDLE";

/**
 * Refuses a bundle that must never ship: one stamped as a test bundle. Every packaging step calls this on the tree it packs
 * (OS-21's packaging included); every native-terminal or other-manifest bundle (the conformance's included) carries the marker.
 */
export function assertShippable(dir) {
  let marked = true;
  try {
    lstatSync(join(dir, TEST_BUNDLE_MARKER));
  } catch {
    marked = false;
  }
  if (marked) throw new Error(`bundle: ${dir} is a test bundle (built from another manifest) and must never ship`);
}

/** The Chromium licence file inside the installed Electron runtime (absent when the runtime was not downloaded). */
export function chromiumLicences(root = appDir) {
  return join(root, "..", "..", "node_modules", "electron", "dist", "LICENSES.chromium.html");
}

/**
 * The renderer's esbuild options: the one place they live, so the module smoke (smoke/modules.test.mjs) builds its fixture
 * exactly as the product is built. An ES module with code splitting: a dynamic import() becomes its own chunk under
 * `chunks/`, loaded only when called (the module table's loaders, OS-7); same-origin module scripts under the page's CSP
 * (script-src 'self').
 */
export function rendererBuildOptions(outdir, entry) {
  return {
    bundle: true,
    metafile: true,
    logLevel: "warning",
    legalComments: "linked",
    sourcemap: false,
    absWorkingDir: appDir,
    platform: "browser",
    format: "esm",
    splitting: true,
    target: "chrome140",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
    // A module is strict already; the directive stays first in every file so the strictness check reads the same.
    banner: { js: '"use strict";' },
    entryPoints: { renderer: entry },
    outdir,
    entryNames: "[name]",
    chunkNames: "chunks/[name]-[hash]",
  };
}

/**
 * The renderer output files the app scheme handler would refuse to serve (its segment and MIME allow-lists), relative to the
 * renderer directory. A chunk's name comes from its source file's name, so a file named `_x.js` or with a `$`, `~` or a space
 * would build, then fail to load as `axis-app://shell/chunks/...`; the build refuses that instead. Exact: the handler must
 * accept the path, and the URL must name exactly that path (a `#` or `?` in a name, or a `..`, would make the browser ask
 * for another file); and what esbuild wrote under `rendererDir` must be exactly what its metafile says (a `\` in a source
 * name on Linux is a directory separator in the metafile but part of the name on disk).
 */
export function unservableRendererFiles(metafile, rendererDir, copied = []) {
  const outputs = Object.keys(metafile.outputs).map((o) => relative(rendererDir, resolve(appDir, o)).split(sep).join("/"));
  const servable = (rel) => {
    const url = `axis-app://shell/${rel}`;
    if (!resolveAppPath(url, "GET").ok) return false;
    const u = new URL(url);
    return u.pathname === `/${rel}` && u.search === "" && u.hash === "";
  };
  const onDisk = existsSync(rendererDir) ? filesUnder(rendererDir) : [];
  const listed = new Set(outputs);
  const written = new Set(onDisk);
  return [...new Set([...outputs.filter((rel) => !servable(rel) || !written.has(rel)), ...onDisk.filter((f) => !listed.has(f) && !copied.includes(f))])].sort();
}

/** Every file under `dir`, relative to it, with `/` separators. */
function filesUnder(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name), base) : [relative(base, join(dir, e.name)).split(sep).join("/")]));
}

/** Builds everything into `out`; returns esbuild's metafiles by bundle name. */
/**
 * `smoke`: the smoke bundle, whose main holds the smoke modes (main/smoke-modes.ts) behind `__AXIS_SMOKE_BUILD__`. Every other
 * build defines it false, so esbuild removes those branches and their imports: the production main has no probe code.
 */
/**
 * `dev`: the development bundle (OS-8), whose renderer is renderer/dev-main.tsx on the fake daemon; it goes to dist/dev-app,
 * never to the production renderer.
 */
/**
 * The native terminal (OS-3p): `nativeTerminal` stays false in every build until P6 (the owner's acceptance of RR-111 and a second
 * review); the pty entry then refuses every spawn and holds none of the loader. Its approved list comes from the manifest alone
 * (never the attestations). `native`: a directory holding the promoted build's files at the manifest's paths, staged with the
 * package's runtime files into native/node-pty beside the pty entry (refused unless the platform is promoted).
 * `manifestPath` (a function parameter only: no CLI flag and no environment variable sets it): another manifest, for the native
 * conformance's tests (OS-3p P5: an unpromoted fixture's scratch promotion; the CI run uses the committed manifest). With it, or with `nativeTerminal`, the output is stamped as a TEST bundle, which
 * assertShippable refuses: so a conformance bundle cannot ship, before or after the promotion.
 */
export async function bundle(out = join(appDir, "dist", "app"), { smoke = false, dev = false, rendererEntry = undefined, nativeTerminal = false, native = undefined, platform = process.platform, arch = process.arch, manifestPath = MANIFEST } = {}) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "renderer"), { recursive: true });
  if (nativeTerminal || manifestPath !== MANIFEST) writeFileSync(join(out, TEST_BUNDLE_MARKER), `A test bundle (native terminal ${nativeTerminal ? "on" : "off"}, manifest ${manifestPath}): never ship it.\n`);
  // absWorkingDir: the path comments esbuild writes are relative to the app, not to `out`, so the output is the same wherever it is built.
  const common = { bundle: true, metafile: true, logLevel: "warning", legalComments: "linked", sourcemap: false, absWorkingDir: appDir };
  const node = { ...common, platform: "node", format: "cjs", target: "node24", external: ["electron"] };
  const meta = {};
  meta.main = (await build({ ...node, entryPoints: [join(appDir, "main", "entry.ts")], outfile: join(out, "main.cjs"), define: { __AXIS_SMOKE_BUILD__: smoke ? "true" : "false" }, minifySyntax: true })).metafile;
  meta.preload = (await build({ ...node, entryPoints: [join(appDir, "preload", "preload.ts")], outfile: join(out, "preload.cjs") })).metafile;
  // The two files main forks (OS-3.1): each is tiny, the guard and then its entry bundle by import(), so V8 parses next to nothing
  // before the SIGUSR1 listener exists. The entry bundles are separate files beside them.
  for (const [name, dir] of [["daemon", "daemon"], ["pty", "pty"]]) {
    meta[name] = (await build({ ...node, entryPoints: [join(appDir, dir, `${name}-main.ts`)], outfile: join(out, `${name}.cjs`), external: ["electron", `./${name}-entry.cjs`] })).metafile;
    const defines = name === "pty" ? { define: { __AXIS_NATIVE_TERMINAL__: nativeTerminal ? "true" : "false", __AXIS_NATIVE_LIST__: JSON.stringify(nativeList(readManifest(manifestPath), `${platform}-${arch}`)) }, minifySyntax: true } : {};
    meta[`${name}Entry`] = (await build({ ...node, entryPoints: [join(appDir, dir, `${name}-entry.ts`)], outfile: join(out, `${name}-entry.cjs`), ...defines })).metafile;
  }
  // `rendererEntry` is for the bundle test's refused-name case only.
  meta.renderer = (await build(rendererBuildOptions(join(out, "renderer"), rendererEntry ?? join(appDir, "renderer", dev ? "dev-main.tsx" : "main.tsx")))).metafile;
  const unservable = unservableRendererFiles(meta.renderer, join(out, "renderer"));
  if (unservable.length > 0) {
    // A refused build leaves nothing behind: esbuild has already written the files.
    rmSync(out, { recursive: true, force: true });
    throw new Error(`bundle: the app scheme would refuse ${unservable.join(", ")}; rename the source files`);
  }
  copyFileSync(join(appDir, "renderer", "index.html"), join(out, "renderer", "index.html"));
  copyFileSync(join(appDir, "renderer", "shell.css"), join(out, "renderer", "shell.css"));
  copyFileSync(join(appDir, "THIRD-PARTY-NOTICES.txt"), join(out, "THIRD-PARTY-NOTICES.txt"));
  if (existsSync(chromiumLicences())) copyFileSync(chromiumLicences(), join(out, "LICENSES.chromium.html"));
  if (native !== undefined) {
    mkdirSync(join(out, "native"), { mode: 0o700 });
    stageNative({ manifest: readManifest(manifestPath), pkgDir: join(appDir, "..", "..", "node_modules", "node-pty"), nativeDir: native, outDir: join(out, "native", "node-pty"), platform, arch });
  }
  return meta;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--out");
  const dev = process.argv.includes("--dev");
  const nat = process.argv.indexOf("--native");
  await bundle(at === -1 ? (dev ? join(appDir, "dist", "dev-app") : undefined) : resolve(process.argv[at + 1]), { smoke: process.argv.includes("--smoke"), dev, ...(nat === -1 ? {} : { native: resolve(process.argv[nat + 1]) }) });
}
