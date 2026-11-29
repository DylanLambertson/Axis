// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Smoke-level mutants for OS-3.2b (review B1): the epoch-end abort hooks main wires into its lifetime ender, removed from the
// built SMOKE bundle, must make the real-Electron smoke fail. The tier-4 smoke needs an unlocked throwaway keyring, so this runs
// only inside the keyring session (AXIS_SMOKE_KEYRING=unlocked, as the advisory keyring job sets it):
//
//   node apps/desktop/scripts/bundle.mjs --smoke && node scripts/mutation/os-3-2b-smoke.mjs "$PWD"
//
// The native-queue hook is backed up at the close by registry.onClosed, so its removal is caught by E2 (the reload), the path
// the hook exists for. The link hook's removal is caught by the connect smoke (the new document's link would be refused busy).
import { fileURLToPath } from "node:url";
import { runMutants } from "./run.mjs";
// The repository root: the argument, or this file's own location (scripts/mutation/ is two levels below it).
const root = process.argv[2] ?? fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
if (process.env.AXIS_SMOKE_KEYRING !== "unlocked") {
  console.log("ERROR   run inside an unlocked keyring session (AXIS_SMOKE_KEYRING=unlocked): a skipped tier-4 smoke would count as a survivor");
  process.exit(2);
}
const MAIN = `${root}/apps/desktop/dist/app/main.cjs`;
const S = `${root}/apps/desktop/smoke`;
const F = { n: MAIN, l: MAIN };
const T = { n: [`${S}/tier4.test.mjs`], l: [`${S}/connect.test.mjs`] };
const M = [
  ["n", "B1 the native dialogs not aborted at a lifetime end", "abort: [(windowId) => seam?.answers.windowClosed(windowId), ", "abort: ["],
  // OS-3b added the project actions' hook after the link hook: the mutant removes the link hook only.
  ["l", "S3 the link dialog not aborted at a lifetime end", ", (windowId) => opener.windowClosed(windowId), (windowId) => actions?.windowEnded(windowId)]", ", (windowId) => actions?.windowEnded(windowId)]"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 600_000 });
