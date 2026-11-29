// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `npm run dev`: builds the development bundle (scripts/bundle.mjs --dev, the fake daemon as the home's data) and starts it
// on throwaway state, so it never meets a real profile, a running instance's lock or the real data roots. The profile is
// a temporary `--user-data-dir`, and the daemon's data roots are moved there through the variables they are derived from
// (HOME, USERPROFILE, XDG_DATA_HOME, LOCALAPPDATA). The directory is removed when the app exits.
//   node scripts/dev.mjs
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appDir, bundle } from "./bundle.mjs";

/** The environment and arguments of a development run rooted at `root`. */
export function devLaunch(root, env = process.env) {
  const home = join(root, "home");
  const data = join(root, "data");
  const profile = join(root, "profile");
  return {
    dirs: [home, data, profile],
    env: { ...env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: data, LOCALAPPDATA: data },
    args: [`--user-data-dir=${profile}`, join(appDir, "dist", "dev-app", "main.cjs")],
  };
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  await bundle(join(appDir, "dist", "dev-app"), { dev: true });
  const root = mkdtempSync(join(tmpdir(), "axis-dev-"));
  const { dirs, env, args } = devLaunch(root);
  for (const d of dirs) mkdirSync(d, { recursive: true });
  const electron = createRequire(import.meta.url)("electron");
  const child = spawn(electron, args, { env, stdio: "inherit" });
  child.on("exit", (code) => {
    rmSync(root, { recursive: true, force: true });
    process.exit(code ?? 1);
  });
}
