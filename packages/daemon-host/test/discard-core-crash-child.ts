// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A child for test/discard-core-crash.test.ts: begins a three-file discard in <dataDir> for <workspace> and is killed
// (SIGKILL, no cleanup) right after the named step, as a killed daemon would be.
import { acquireInstanceLock } from "@axis/audit";
import { openBackupStore } from "../src/bindings/backup-store.js";
import { coreRig, D } from "./discard-core-rig.js";

const [dir, workspace, step] = process.argv.slice(2) as [string, string, string];
const die = (at: string): void => {
  if (at === step) process.kill(process.pid, "SIGKILL");
};
const real = await openBackupStore(dir, { lock: acquireInstanceLock(dir), uid: process.getuid?.(), platform: "linux" });
await real.sweep(() => true); // as at startup (nothing is an orphan yet); the core refuses before the sweep
let puts = 0;
const store = { ...real, put: async (...a: Parameters<typeof real.put>) => {
  const r = await real.put(...a);
  die(`blob-${++puts}`);
  return r;
} };
const r = await coreRig(dir, { workspace, store: store as typeof real });
await r.core.beginDiscard({ workspaceId: workspace, hunkCount: 3, secretFindingCount: 0, files: ["a", "b", "c"].map((n) => ({ path: `src/${n}.ts`, before: Buffer.from(`${n}-before`), afterDigest: D(`${n}-after`) })) });
die("intent");
process.kill(process.pid, "SIGKILL");
