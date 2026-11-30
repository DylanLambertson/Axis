// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A child that restores one discarded file and is killed (SIGKILL) at a named point (discard-restore-crash.test.ts).
import { hooked } from "./discard-fs-rig.js";
import { openHandlerRig, type RigSpec } from "./discard-handler-rig.js";

type Point = "intent" | "first-mark" | "temp-write" | "before-rename" | "after-rename" | "before-finish";
const [specText, op, point] = process.argv.slice(2) as [string, string, Point];
const spec = JSON.parse(specText) as RigSpec;
const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  throw new Error("unreachable");
};
const r = await openHandlerRig(spec, {
  brokerFs: hooked({
    ...(point === "temp-write" ? { onTempWrite: die } : {}),
    ...(point === "before-rename" ? { beforeRename: die } : {}),
    ...(point === "after-rename" ? { afterRename: die } : {}),
  }),
  wrapRestoreCore: (c) => ({
    ...c,
    mark: (...a: Parameters<typeof c.mark>) => (point === "first-mark" ? die() : c.mark(...a)),
    finish: (...a: Parameters<typeof c.finish>) => (point === "before-finish" ? die() : c.finish(...a)),
  }),
});
// Inside the restore's intent transaction: the trust re-check is the first thing it reads there.
if (point === "intent") (r.deps.revoked as { isRevoked: () => boolean }).isRevoked = die;
await r.settlement.start();
process.stdout.write("ready\n");
await r.restore(op, ["a.txt"]);
process.stdout.write("finished\n");
