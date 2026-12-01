// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A child that releases a discard's backup and is killed (SIGKILL) right after the approval is spent, inside the
// release's intent transaction, before its commit (discard-release-handler.test.ts).
import { openHandlerRig, type RigSpec } from "./discard-handler-rig.js";
import { releaseRig } from "./discard-release-rig.js";

const [specText, op] = process.argv.slice(2) as [string, string];
const r = await openHandlerRig(JSON.parse(specText) as RigSpec);
await r.settlement.start();
const rel = releaseRig(r);
const id = rel.approve(op);
process.stdout.write(`ready ${String(r.db.isTransaction)}\n`);
await rel.call(op, id, {
  afterSpend: () => {
    process.stdout.write(`spent ${String(r.db.isTransaction)}\n`);
    process.kill(process.pid, "SIGKILL");
  },
});
process.stdout.write("finished\n");
