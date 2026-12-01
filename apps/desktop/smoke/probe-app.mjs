// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A temporary app for a probe smoke (connect, tier4, projects): the app's package.json and, at dist/app, a COPY of the built
// smoke bundle (apps/desktop/dist/app, from `node scripts/bundle.mjs --smoke`) whose renderer is replaced by the probe page
// (smoke/probe-page.ts). Main, the preload, the daemon and the pty process are the very files the smoke bundle holds, so a
// smoke mutation runner that edits them (scripts/mutation/os-3-2b-smoke.mjs, os-3b-smoke.mjs: dist/app/main.cjs and
// daemon-entry.cjs) is what the probe runs. Only the renderer differs: the probe drives the page through the preload itself and
// makes the document's handoff itself (docs/design/renderer-lockdown.md: the product entry takes the one-shot `private()`
// first, so a probe cannot share its page). Electron runs it as `electron <dir>`: main finds its bundle at <dir>/dist/app.
// It does not check that the smoke bundle is fresh: `npm run smoke` and CI rebuild it first; a probe smoke run by hand after
// editing main runs the old main until `node scripts/bundle.mjs --smoke` is run again.
import { cpSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { appDir, rendererBuildOptions } from "../scripts/bundle.mjs";

export const PROBE_PAGE = join(dirname(fileURLToPath(import.meta.url)), "probe-page.ts");
/** A string only the smoke bundle's main holds (its smoke modes): a product main would run no probe. */
const SMOKE_ONLY = "AXIS_DESKTOP_CONNECT";

/** Builds the probe page as a renderer directory: its entry, the product's index.html and stylesheet. */
export async function buildProbeRenderer(rendererDir) {
  rmSync(rendererDir, { recursive: true, force: true });
  await build({ ...rendererBuildOptions(rendererDir, PROBE_PAGE), logLevel: "silent" });
  copyFileSync(join(appDir, "renderer", "index.html"), join(rendererDir, "index.html"));
  copyFileSync(join(appDir, "renderer", "shell.css"), join(rendererDir, "shell.css"));
}

/** Builds the probe app under a new temporary directory from the built smoke bundle and returns it (the caller removes it). */
export async function probeApp(smokeBundle = join(appDir, "dist", "app")) {
  const main = join(smokeBundle, "main.cjs");
  if (!existsSync(main) || !readFileSync(main, "utf8").includes(SMOKE_ONLY)) throw new Error(`${smokeBundle} is not a smoke bundle: run node scripts/bundle.mjs --smoke first`);
  const dir = mkdtempSync(join(tmpdir(), "axis-probe-app-"));
  mkdirSync(join(dir, "dist"), { recursive: true });
  copyFileSync(join(appDir, "package.json"), join(dir, "package.json"));
  cpSync(smokeBundle, join(dir, "dist", "app"), { recursive: true });
  await buildProbeRenderer(join(dir, "dist", "app", "renderer"));
  return dir;
}
