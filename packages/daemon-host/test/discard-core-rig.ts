// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A data directory with a file journal, its audit log, a READY workspace and the backup store, for the discard core tests
// (DC-4c). Linux only, like the store.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, openDatabase, withTransaction, type AuditEventInput, type DatabaseSync } from "@axis/audit";
import { Journal } from "@axis/journal";
import { contentDigest, openBackupStore, type BackupStore } from "../src/bindings/backup-store.js";
import { createDiscardCore, type DiscardCoreDeps, type DiscardIntent, type RestoreIntent } from "../src/discard/core.js";
import { lockFor } from "./backup-store-lock.js";
import { mintTicket } from "../src/gate/project-ticket.js";

export const T = "2026-11-29T00:00:00.000Z";
export const D = (s: string): string => contentDigest(Buffer.from(s));
type Core = ReturnType<typeof createDiscardCore>;
/** An intent without the trust fields: the rig adds a genuine ticket and a holding trust check unless the test passes its own. */
export type RigIntent = Omit<DiscardIntent, "ticket" | "stillTrusted"> & Partial<Pick<DiscardIntent, "ticket" | "stillTrusted">>;
export type RigRestore = Omit<RestoreIntent, "ticket" | "stillTrusted"> & Partial<Pick<RestoreIntent, "ticket" | "stillTrusted">>;
export type RigCore = Omit<Core, "beginDiscard" | "beginRestore"> & {
  beginDiscard(req: RigIntent): ReturnType<Core["beginDiscard"]>;
  beginRestore(req: RigRestore): ReturnType<Core["beginRestore"]>;
};
export interface CoreRig {
  readonly dir: string;
  readonly db: DatabaseSync;
  readonly journal: Journal;
  readonly log: AuditLog;
  readonly store: BackupStore;
  readonly workspace: string;
  readonly core: RigCore;
  /** The core itself, with no ticket added. */
  readonly raw: ReturnType<typeof createDiscardCore>;
  /** The audit rows of the discard actions, as stored. */
  readonly rows: () => { action: string; outcome: string; payload: Record<string, unknown> }[];
}
const dirs: string[] = [];
export const cleanup = (): void => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));

export function newDir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "axis-discard-core-")));
  dirs.push(d);
  return d;
}
/** Opens (or reopens) the data directory `dir`; `audit` replaces the writer the core gets (sealed, failing). */
export async function coreRig(dir = newDir(), o: { audit?: (log: AuditLog) => DiscardCoreDeps["audit"]; store?: BackupStore; workspace?: string } = {}): Promise<CoreRig> {
  const db = openDatabase(join(dir, "axis.db"));
  const log = new AuditLog(db);
  const journal = Journal.open(db, { audit: log, now: () => new Date(T) });
  let workspace = o.workspace;
  if (workspace === undefined) {
    if (journal.listProjects().every((p) => p.id !== "p1")) db.prepare("INSERT INTO projects (id, path, display_name, trusted, created_at, updated_at) VALUES ('p1', '/r1', 'One', 0, ?, ?)").run(T, T);
    workspace = journal.createWorkspace({ projectId: "p1", branch: `axis/c${Math.random().toString(36).slice(2, 8)}`, baseRef: "HEAD", baseSha: "c".repeat(40), createdBy: "user" }).value.id;
    journal.transitionWorkspace(workspace, "READY");
  }
  let store = o.store;
  if (store === undefined) {
    // As at startup: the store's sweep first, so the core (which refuses before it) can run.
    store = await openBackupStore(dir, { lock: lockFor(dir), uid: process.getuid?.(), platform: "linux" });
    await store.sweep((op) => journal.discardReads.isLive(op));
  }
  const audit = o.audit?.(log) ?? { append: (e: AuditEventInput) => log.append(e) };
  const raw = createDiscardCore({ journal, audit, transact: (fn) => withTransaction(db, fn), store, now: () => 0 });
  // Every discard of the core tests carries a genuine ticket of its workspace's project and a trust check that holds, unless
  // the test passes its own (discard-core-trust.test.ts).
  const core = ticketed(raw, journal);
  const rows = (): { action: string; outcome: string; payload: Record<string, unknown> }[] =>
    (db.prepare("SELECT action, outcome, payload FROM audit_events WHERE action LIKE 'worktree.%_backup' OR action = 'worktree.discard_hunks' ORDER BY seq").all() as { action: string; outcome: string; payload: string }[]).map((r) => ({ action: r.action, outcome: r.outcome, payload: JSON.parse(r.payload) as Record<string, unknown> }));
  return { dir, db, journal, log, store, workspace, core, raw, rows };
}

/**
 * A core whose discards carry a genuine ticket of their workspace's project (minted at 0 on a core clock of 0) and a trust
 * check that holds, unless the request brings its own. Only the trust tests call the core without it.
 */
export function ticketed(raw: Core, journal: Pick<Journal, "getWorkspace">): RigCore {
  /** The request as the core sees it: the trust fields filled in when absent, every other read passed through untouched. */
  const withTrust = <T extends object>(req: T): T => {
    const fields = req as Partial<DiscardIntent>;
    const hasTicket = Object.prototype.hasOwnProperty.call(fields, "ticket");
    const hasCheck = Object.prototype.hasOwnProperty.call(fields, "stillTrusted");
    if (hasTicket && hasCheck) return req;
    return new Proxy(req, {
      get(t, k, rcv) {
        if (k === "ticket" && !hasTicket) return mintTicket(journal.getWorkspace(Reflect.get(t, "workspaceId") as string)?.projectId ?? "", Reflect.get(t, "workspaceId") as string, 0);
        if (k === "stillTrusted" && !hasCheck) return () => true;
        return Reflect.get(t, k, rcv);
      },
    });
  };
  return {
    ...raw,
    beginDiscard: (req) => raw.beginDiscard(withTrust(req) as DiscardIntent),
    beginRestore: (req) => raw.beginRestore(withTrust(req) as RestoreIntent),
  };
}
