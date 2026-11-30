// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A data directory with a file journal, its audit log, a READY workspace and the backup store, for the discard core tests
// (DC-4c). Linux only, like the store.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, openDatabase, withTransaction, type AuditEventInput, type DatabaseSync } from "@axis/audit";
import { Journal } from "@axis/journal";
import { contentDigest, openBackupStore, type BackupStore } from "../src/bindings/backup-store.js";
import { createDiscardCore, type DiscardCoreDeps } from "../src/discard/core.js";
import { lockFor } from "./backup-store-lock.js";

export const T = "2026-11-29T00:00:00.000Z";
export const D = (s: string): string => contentDigest(Buffer.from(s));
export interface CoreRig {
  readonly dir: string;
  readonly db: DatabaseSync;
  readonly journal: Journal;
  readonly log: AuditLog;
  readonly store: BackupStore;
  readonly workspace: string;
  readonly core: ReturnType<typeof createDiscardCore>;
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
  const core = createDiscardCore({ journal, audit, transact: (fn) => withTransaction(db, fn), store });
  const rows = (): { action: string; outcome: string; payload: Record<string, unknown> }[] =>
    (db.prepare("SELECT action, outcome, payload FROM audit_events WHERE action LIKE 'worktree.%_backup' OR action = 'worktree.discard_hunks' ORDER BY seq").all() as { action: string; outcome: string; payload: string }[]).map((r) => ({ action: r.action, outcome: r.outcome, payload: JSON.parse(r.payload) as Record<string, unknown> }));
  return { dir, db, journal, log, store, workspace, core, rows };
}
