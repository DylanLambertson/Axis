// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A child for test/discard-release-crash.test.ts: releases <operation> in <dataDir> and is killed (SIGKILL, no cleanup)
// at the named step: before the first blob's removal, or after it.
import { acquireInstanceLock, withTransaction } from "@axis/audit";
import { openBackupStore } from "../src/bindings/backup-store.js";
import { createDiscardRelease } from "../src/discard/release.js";
import { coreRig } from "./discard-core-rig.js";

const [dir, workspace, operation, step] = process.argv.slice(2) as [string, string, string, string];
const real = await openBackupStore(dir, { lock: acquireInstanceLock(dir), uid: process.getuid?.(), platform: "linux" });
let removals = 0;
const store = { remove: async (op: string, f: string) => {
  if (step === "before-removal") process.kill(process.pid, "SIGKILL");
  await real.remove(op, f);
  if (step === "after-one-removal" && ++removals === 1) process.kill(process.pid, "SIGKILL");
} };
const r = await coreRig(dir, { workspace, store: real });
const release = createDiscardRelease({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, transact: (fn) => withTransaction(r.db, fn), inTransaction: () => r.db.isTransaction, store });
await release.releaseBackup(operation, { consume: () => true });
process.kill(process.pid, "SIGKILL");
