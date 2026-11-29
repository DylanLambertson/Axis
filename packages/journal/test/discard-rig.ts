// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A journal with workspaces for the discard journal tests (DC-4c), and builders of valid operations.
import { randomBytes } from "node:crypto";
import { AuditLog, openDatabase, type DatabaseSync } from "@axis/audit";
import { Journal, type NewFile, type NewOperation } from "../src/index.js";

export const T = "2026-11-29T00:00:00.000Z";
export const D = (c: string): string => `sha256:${c.repeat(64)}`;
export const newId = (): string => randomBytes(16).toString("base64url");

export function rig(dbIn?: DatabaseSync): { db: DatabaseSync; journal: Journal; workspace: (n?: number) => string } {
  const db = dbIn ?? openDatabase(":memory:");
  const journal = Journal.open(db, { audit: new AuditLog(db), now: () => new Date(T) });
  let made = 0;
  const workspace = (): string => {
    if (journal.listProjects().every((p) => p.id !== "p1")) db.prepare("INSERT INTO projects (id, path, display_name, trusted, created_at, updated_at) VALUES ('p1', '/r1', 'One', 0, ?, ?)").run(T, T);
    return journal.createWorkspace({ projectId: "p1", branch: `axis/d${made++}`, baseRef: "HEAD", baseSha: "c".repeat(40), createdBy: "user" }).value.id;
  };
  return { db, journal, workspace };
}

export function file(over: Partial<NewFile> = {}): NewFile {
  return { fileId: newId(), path: `src/${newId()}.ts`, beforeDigest: D("a"), afterDigest: D("b"), bytes: 10, ...over };
}
export function op(workspaceId: string, over: Partial<NewOperation> = {}): NewOperation {
  return { id: newId(), workspaceId, kind: "discard", secretInBackup: false, hunkCount: 1, files: [file()], ...over };
}
/** Runs `fn` and answers the AxisError reason (or code) it refused with, or "ok". */
export function reasonOf(fn: () => unknown): string {
  try {
    fn();
    return "ok";
  } catch (e) {
    const d = (e as { detail?: { reason?: unknown }; code?: unknown }) ?? {};
    return String(d.detail?.reason ?? d.code ?? (e as Error).message);
  }
}
