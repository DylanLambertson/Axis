// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard pieces over a worktrees rig's own journal and database (DC-4f): one backup store, core, release,
// settlement, running registry and removal, as the host composes them, so `remove` erases real backups.
import { acquireInstanceLock, withTransaction, type AuditLog, type DatabaseSync } from "@axis/audit";
import type { Journal } from "@axis/journal";
import { openBackupStore } from "../src/bindings/backup-store.js";
import { createDiscardCore } from "../src/discard/core.js";
import { createDiscardRelease, journalTx } from "../src/discard/release.js";
import { createDiscardRemoval } from "../src/discard/removal.js";
import { createRunningRegistry } from "../src/discard/running.js";
import { createDiscardSettlement } from "../src/discard/settle.js";
import { ticketed } from "./discard-core-rig.js";

export async function discardStack(dir: string, db: DatabaseSync, journal: Journal, log: AuditLog, o: { budgetMs?: number; countsDelta?: number } = {}) {
  const store = await openBackupStore(dir, { lock: acquireInstanceLock(dir), uid: process.getuid?.(), platform: "linux" });
  const raw = createDiscardCore({ journal, audit: { append: (e) => log.append(e) }, transact: (fn) => withTransaction(db, fn), store, now: () => 0 });
  const release = createDiscardRelease({ journal, audit: { append: (e) => log.append(e) }, tx: journalTx(db), store });
  const settlement = createDiscardSettlement({ journal, store, core: raw, release, observe: async () => null });
  const running = createRunningRegistry();
  const removal = createDiscardRemoval({ journal, settlement, release, running });
  await settlement.start();
  // The erase's budget per call (changeable mid-test), and what `remove` reads as the backups now (a delta: a disagreement).
  const knobs: { budgetMs: number | undefined; countsDelta: number; eraseThrowsAfter: boolean; readiness: "ready" | "starting" | "failed" } = { budgetMs: o.budgetMs, countsDelta: o.countsDelta ?? 0, eraseThrowsAfter: false, readiness: "ready" };
  const wired = {
    ...removal,
    erase: async (ws: string, signal: AbortSignal) => {
      const out = await removal.erase(ws, signal, knobs.budgetMs);
      if (knobs.eraseThrowsAfter) throw Object.assign(new Error("EIO after the erase did its work"), { code: "EIO" });
      return out;
    },
    counts: (ws: string) => {
      const c = removal.counts(ws);
      return { operations: c.operations + knobs.countsDelta, bytes: c.bytes };
    },
  };
  /** A settled discard of `files` (path -> backed-up text) in `workspaceId`; answers its operation id. */
  const discard = async (workspaceId: string, files: Record<string, string>): Promise<string> => {
    const core = ticketed(raw, journal);
    const begun = await core.beginDiscard({ workspaceId, hunkCount: 1, secretFindingCount: 0, files: Object.entries(files).map(([path, t]) => ({ path, before: Buffer.from(t), afterDigest: `sha256:${"0".repeat(64)}` })) });
    for (const f of begun.fileIds) core.mark(begun.operationId, f, "replacing");
    for (const f of begun.fileIds) core.mark(begun.operationId, f, "written");
    core.finish(begun.operationId);
    return begun.operationId;
  };
  return { store, core: raw, release, settlement, running, removal: wired, raw: removal, discard, knobs };
}
export type DiscardStack = Awaited<ReturnType<typeof discardStack>>;
