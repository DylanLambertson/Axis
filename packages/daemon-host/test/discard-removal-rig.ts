// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The removal's pieces over a core rig (DC-4f): its release, settlement, running registry and removal, as the host composes
// them, with discards seeded through the core.
import { withTransaction } from "@axis/audit";
import type { BackupStore } from "../src/bindings/backup-store.js";
import { createDiscardRelease, journalTx } from "../src/discard/release.js";
import { createDiscardRemoval, createRemovalRecovery } from "../src/discard/removal.js";
import { createRunningRegistry } from "../src/discard/running.js";
import { createDiscardSettlement } from "../src/discard/settle.js";
import { coreRig, type CoreRig } from "./discard-core-rig.js";

export async function removalRig(dir?: string, o: { workspace?: string; wrapStore?: (s: BackupStore) => BackupStore } = {}) {
  const r: CoreRig = await coreRig(dir, o.workspace === undefined ? {} : { workspace: o.workspace });
  const store = o.wrapStore?.(r.store) ?? r.store;
  const release = createDiscardRelease({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, tx: journalTx(r.db), store });
  const settlement = createDiscardSettlement({ journal: r.journal, store: r.store, core: r.raw, release, observe: async () => null });
  await settlement.start();
  const running = createRunningRegistry();
  const removal = createDiscardRemoval({ journal: r.journal, settlement, release, running });
  const recovery = createRemovalRecovery({ journal: r.journal, settlement, release, running });
  /** A settled discard of one file holding `text` (empty: an operation with no bytes). */
  const discard = async (text: string, path = "a.txt"): Promise<string> => {
    const begun = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path, before: Buffer.from(text), afterDigest: `sha256:${"0".repeat(64)}` }] });
    for (const f of begun.fileIds) r.core.mark(begun.operationId, f, "replacing");
    for (const f of begun.fileIds) r.core.mark(begun.operationId, f, "written");
    r.core.finish(begun.operationId);
    return begun.operationId;
  };
  const removing = (): void => void r.journal.transitionWorkspace(r.workspace, "REMOVING");
  const rows = (action: string): Array<Record<string, unknown>> =>
    (r.db.prepare("SELECT payload FROM audit_events WHERE action = ? ORDER BY seq").all(action) as Array<{ payload: string }>).map((x) => JSON.parse(x.payload) as Record<string, unknown>);
  return { ...r, release, settlement, running, removal, recovery, discard, removing, rows, transact: <T>(fn: () => T): T => withTransaction(r.db, fn) };
}
export type RemovalRig = Awaited<ReturnType<typeof removalRig>>;
