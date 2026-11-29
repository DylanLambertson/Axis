// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Smoke-level mutants for OS-3b (own-shell-project-actions.md §8, the tier-4 cases on the real app): each edits the built SMOKE
// bundle (main or the daemon's entry) and the projects smoke must fail. Runs only inside an unlocked keyring session, as the
// keyring job sets it:
//
//   node apps/desktop/scripts/bundle.mjs --smoke && node scripts/mutation/os-3b-smoke.mjs "$PWD"
import { fileURLToPath } from "node:url";
import { runMutants } from "./run.mjs";
const root = process.argv[2] ?? fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
if (process.env.AXIS_SMOKE_KEYRING !== "unlocked") {
  console.log("ERROR   run inside an unlocked keyring session (AXIS_SMOKE_KEYRING=unlocked): a skipped smoke would count as a survivor");
  process.exit(2);
}
const APP = `${root}/apps/desktop/dist/app`;
const SMOKE = [`${root}/apps/desktop/smoke/${process.env.AXIS_OS3B_SMOKE_FILE ?? "projects.test.mjs"}`];
const F = { main: `${APP}/main.cjs`, daemon: `${APP}/daemon-entry.cjs` };
const T = { main: SMOKE, daemon: SMOKE };
const M = [
  ["main", "(c) the trust flip does not end the epoch (T3 never flips)", "flipped++, end(windowId), flipAnswer", "flipped++, flipAnswer"],
  ["daemon", "(c) the gate ignores main's T3 answer", "{ windowEpoch } : {} }, { signal: signal2 });", "{ windowEpoch } : {} }, { signal: signal2 }).catch(() => undefined);"],
  ["daemon", "(b) the pre-check ignores an untrusted project", "  if (row4.trusted !== true)\n    return false;\n", ""],
  ["daemon", "(b) no pre-check at all", "precheckingRegistrar(createHandlerRegistrar(daemon, services.anchors), { journal, trust: services.trust }, RULES3)", "createHandlerRegistrar(daemon, services.anchors)"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 600_000 });
