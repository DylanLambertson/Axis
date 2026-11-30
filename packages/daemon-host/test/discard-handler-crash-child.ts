// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A child that runs one discard of one hunk and is killed (SIGKILL) at a named point (discard-handler-crash.test.ts).
import { hooked } from "./discard-fs-rig.js";
import { openHandlerRig, type RigSpec } from "./discard-handler-rig.js";

type Point = "intent" | "first-mark" | "temp-write" | "before-rename" | "after-rename" | "before-finish";
const [specText, point] = process.argv.slice(2) as [string, Point];
const spec = JSON.parse(specText) as RigSpec;
const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  throw new Error("unreachable");
};
const r = await openHandlerRig(spec, {
  // Inside the intent's transaction, after every blob was put: the trust re-check is the first thing it reads.
  ...(point === "intent" ? { revokedAfter: -1, wrapCore: (c) => c } : {}),
  brokerFs: hooked({
    ...(point === "temp-write" ? { onTempWrite: die } : {}),
    ...(point === "before-rename" ? { beforeRename: die } : {}),
    ...(point === "after-rename" ? { afterRename: die } : {}),
  }),
  wrapCore: (c) => ({
    ...c,
    mark: (...a: Parameters<typeof c.mark>) => (point === "first-mark" ? die() : c.mark(...a)),
    finish: (...a: Parameters<typeof c.finish>) => (point === "before-finish" ? die() : c.finish(...a)),
  }),
});
if (point === "intent") (r.deps.revoked as { isRevoked: () => boolean }).isRevoked = die;
await r.settlement.start();
const sel = await r.select("a.txt", [0]);
process.stdout.write("selected\n");
await r.discard([sel]);
process.stdout.write("finished\n");
