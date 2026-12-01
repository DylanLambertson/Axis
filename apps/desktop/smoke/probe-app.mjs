// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A temporary app for a probe smoke (connect, tier4, projects): the app's package.json and, at dist/app, a SMOKE bundle whose
// renderer is the probe page (smoke/probe-page.ts), not the product entry. The probe drives the page through the preload
// itself and makes the document's handoff itself (docs/design/renderer-lockdown.md: the product entry takes the one-shot
// `private()` first, so a probe cannot share its page). Electron runs it as `electron <dir>`: main finds its bundle at
// <dir>/dist/app as in the product.
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appDir, bundle } from "../scripts/bundle.mjs";

export const PROBE_PAGE = join(dirname(fileURLToPath(import.meta.url)), "probe-page.ts");

/** Builds the probe app under a new temporary directory and returns that directory (the caller removes it). */
export async function probeApp() {
  const dir = mkdtempSync(join(tmpdir(), "axis-probe-app-"));
  mkdirSync(join(dir, "dist"), { recursive: true });
  copyFileSync(join(appDir, "package.json"), join(dir, "package.json"));
  await bundle(join(dir, "dist", "app"), { smoke: true, rendererEntry: PROBE_PAGE });
  return dir;
}
