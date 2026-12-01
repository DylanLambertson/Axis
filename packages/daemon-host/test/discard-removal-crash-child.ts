// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A child that erases a REMOVING workspace's discard backups and is killed (SIGKILL) at a named point
// (discard-removal-crash.test.ts).
import type { BackupStore } from "../src/bindings/backup-store.js";
import { removalRig } from "./discard-removal-rig.js";

type Point = "before-erase" | "after-intent" | "after-blob" | "in-prune";
const [dir, workspace, point] = process.argv.slice(2) as [string, string, Point];
const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  throw new Error("unreachable");
};
let removals = 0;
const r = await removalRig(dir, {
  workspace,
  wrapStore: (s: BackupStore) => ({
    ...s,
    remove: async (op: string, f: string) => {
      if (point === "after-intent") die(); // the intent is committed, no blob removed yet
      await s.remove(op, f);
      if (point === "after-blob" && ++removals === 1) die();
    },
  }) as BackupStore,
});
if (point === "in-prune") {
  const reads = r.journal.discardReads as unknown as { pruneOldestUnit: (ws: string) => unknown };
  const real = reads.pruneOldestUnit.bind(reads);
  let pruned = 0;
  reads.pruneOldestUnit = (ws: string) => (++pruned === 2 ? die() : real(ws));
}
process.stdout.write("ready\n");
if (point === "before-erase") die();
await r.removal.erase(workspace, new AbortController().signal);
process.stdout.write("finished\n");
