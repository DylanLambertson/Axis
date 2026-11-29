// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { AxisError, withTransaction, type DatabaseSync } from "@axis/audit";
import type { ConsistentWith, FileState, OperationState, ReleaseState } from "./discard-states.js";
import { OPERATION_ID } from "./discard-store.js";

/**
 * The discard journal's reads and history pruning (schema v22, ticket DC-4c; docs/design/discard-hunks.md sections 9.4
 * and 10). Summaries and details carry ids, states and counts only: never a path, a digest or a byte. The journal-private
 * paths and digests are read back by `privateFiles` alone, for the daemon's own restore and release. Every list is bounded
 * and cursor-based; a cursor names its workspace and a sequence, and anything else is `bad_cursor`.
 */

export const DISCARD_PAGE_MAX = 50;

export interface OperationSummary {
  readonly operationId: string;
  readonly kind: "discard" | "restore";
  readonly sourceOperationId: string | null;
  readonly seq: number;
  readonly state: OperationState;
  readonly release: ReleaseState;
  readonly secretInBackup: boolean;
  readonly fileCount: number;
  readonly hunkCount: number;
  readonly lostChangeCount: number;
  readonly createdAt: string;
}
export interface FileDetail {
  readonly fileId: string;
  readonly state: FileState;
  readonly consistentWith: ConsistentWith | null;
  readonly observedAt: number | null;
}
/** Journal-private: for the daemon's restore and release only, never a reply, an audit row or a log. */
export interface PrivateFile {
  readonly fileId: string;
  readonly path: string;
  readonly beforeDigest: string;
  readonly afterDigest: string;
  readonly bytes: number;
  readonly state: FileState;
}

const SUMMARY = "SELECT id, kind, source_operation_id, seq, state, release, secret_in_backup, file_count, hunk_count, lost_change_count, created_at FROM discard_operations";
const badCursor = (): AxisError => new AxisError("E_INVALID_ARGUMENT", "The cursor is not valid", { reason: "bad_cursor" });
const checkId = (v: unknown): string => {
  if (typeof v !== "string" || !OPERATION_ID.test(v)) throw new AxisError("E_INVALID_ARGUMENT", "The discard journal refused the arguments");
  return v;
};
const summary = (r: Record<string, unknown>): OperationSummary => ({
  operationId: String(r["id"]),
  kind: r["kind"] as "discard" | "restore",
  sourceOperationId: r["source_operation_id"] === null ? null : String(r["source_operation_id"]),
  seq: Number(r["seq"]),
  state: r["state"] as OperationState,
  release: r["release"] as ReleaseState,
  secretInBackup: r["secret_in_backup"] === 1,
  fileCount: Number(r["file_count"]),
  hunkCount: Number(r["hunk_count"]),
  lostChangeCount: Number(r["lost_change_count"]),
  createdAt: String(r["created_at"]),
});

export function encodeCursor(workspaceId: string, seq: number): string {
  return Buffer.from(JSON.stringify({ w: workspaceId, s: seq }), "utf8").toString("base64url");
}
/** The sequence a cursor names, refusing `bad_cursor` for anything but this workspace's well-formed cursor. */
export function decodeCursor(workspaceId: string, cursor: unknown): number {
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw badCursor();
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw badCursor();
  }
  if (v === null || typeof v !== "object" || Array.isArray(v) || Object.keys(v).sort().join(",") !== "s,w") throw badCursor();
  const { w, s } = v as { w: unknown; s: unknown };
  if (w !== workspaceId || typeof s !== "number" || !Number.isSafeInteger(s) || s < 1) throw badCursor();
  if (encodeCursor(workspaceId, s) !== cursor) throw badCursor(); // one spelling per position
  return s;
}

export class DiscardReads {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** A workspace's operations, newest first, at most `limit` (1..50), and the cursor of the next page. */
  list(workspaceId: string, o: { readonly cursor?: string; readonly limit?: number } = {}): { readonly items: OperationSummary[]; readonly next: string | null } {
    if (typeof workspaceId !== "string") throw badCursor();
    const limit = o.limit ?? DISCARD_PAGE_MAX;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DISCARD_PAGE_MAX) throw new AxisError("E_INVALID_ARGUMENT", "The page size is not valid");
    const before = o.cursor === undefined ? Number.MAX_SAFE_INTEGER : decodeCursor(workspaceId, o.cursor);
    const rows = this.#db.prepare(`${SUMMARY} WHERE workspace_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`).all(workspaceId, before, limit + 1) as Record<string, unknown>[];
    const items = rows.slice(0, limit).map(summary);
    const last = items[items.length - 1];
    return { items, next: rows.length > limit && last !== undefined ? encodeCursor(workspaceId, last.seq) : null };
  }

  /** One operation and its files (at most 200 by the schema), or undefined. */
  detail(opId: string): { readonly operation: OperationSummary & { readonly workspaceId: string }; readonly files: FileDetail[] } | undefined {
    const op = checkId(opId);
    const row = this.#db.prepare(`${SUMMARY.replace("SELECT id,", "SELECT id, workspace_id,")} WHERE id = ?`).get(op) as Record<string, unknown> | undefined;
    if (row === undefined) return undefined;
    const files = (this.#db.prepare("SELECT file_id, state, consistent_with, observed_at FROM discard_operation_files WHERE operation_id = ? ORDER BY file_id").all(op) as Record<string, unknown>[]).map((f) => ({
      fileId: String(f["file_id"]),
      state: f["state"] as FileState,
      consistentWith: (f["consistent_with"] ?? null) as ConsistentWith | null,
      observedAt: f["observed_at"] === null ? null : Number(f["observed_at"]),
    }));
    return { operation: { ...summary(row), workspaceId: String(row["workspace_id"]) }, files };
  }

  /** Journal-private paths and digests of one operation, for the daemon's restore and release only. */
  privateFiles(opId: string): PrivateFile[] {
    const op = checkId(opId);
    return (this.#db.prepare("SELECT file_id, path, before_digest, after_digest, bytes, state FROM discard_operation_files WHERE operation_id = ? ORDER BY file_id").all(op) as Record<string, unknown>[]).map((f) => ({
      fileId: String(f["file_id"]),
      path: String(f["path"]),
      beforeDigest: String(f["before_digest"]),
      afterDigest: String(f["after_digest"]),
      bytes: Number(f["bytes"]),
      state: f["state"] as FileState,
    }));
  }

  /**
   * Operations needing settlement (open, or a release pending), oldest first, at most `limit` (1..50) after the sequence
   * `afterSeq`; through the partial index `discard_unresolved_by_seq`, so it does not scan settled history.
   */
  unresolved(o: { readonly afterSeq?: number; readonly limit?: number } = {}): OperationSummary[] {
    const limit = o.limit ?? DISCARD_PAGE_MAX;
    const after = o.afterSeq ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DISCARD_PAGE_MAX || !Number.isSafeInteger(after) || after < 0) throw new AxisError("E_INVALID_ARGUMENT", "The page is not valid");
    return (this.#db.prepare(`${SUMMARY} WHERE (state = 'open' OR release = 'pending') AND seq > ? ORDER BY seq LIMIT ?`).all(after, limit) as Record<string, unknown>[]).map(summary);
  }

  /**
   * The workspace's one unresolved operation (open, or its release pending), or undefined: through the partial unique
   * index. Not necessarily its newest: a release takes no new sequence, so an older operation can be the pending one.
   */
  unresolvedIn(workspaceId: string): OperationSummary | undefined {
    if (typeof workspaceId !== "string") return undefined;
    const row = this.#db.prepare(`${SUMMARY} WHERE workspace_id = ? AND (state = 'open' OR release = 'pending') LIMIT 1`).get(workspaceId) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : summary(row);
  }

  /** The restore that holds `fileId` of the discard `opId` reserved, or null (journal-private, for the daemon's restore). */
  reservedBy(opId: string, fileId: string): string | null {
    if (typeof opId !== "string" || typeof fileId !== "string") return null;
    const row = this.#db.prepare("SELECT reserved_by FROM discard_operation_files WHERE operation_id = ? AND file_id = ? AND state = 'reserved'").get(opId, fileId) as { reserved_by: string } | undefined;
    return row === undefined ? null : row.reserved_by;
  }

  /** For the backup store's sweep: a blob is live while its operation exists and its release is not done. */
  isLive(opId: string): boolean {
    if (typeof opId !== "string" || !OPERATION_ID.test(opId)) return false;
    return this.#db.prepare("SELECT 1 FROM discard_operations WHERE id = ? AND release <> 'done'").get(opId) !== undefined;
  }

  /** A workspace's retained operations with bytes, and those bytes (the journal's side of section 9.3's quota). */
  retained(workspaceId: string): { readonly operations: number; readonly bytes: number } {
    const r = this.#db.prepare("SELECT count(*) AS n, coalesce(sum(bytes), 0) AS b FROM discard_operations WHERE workspace_id = ? AND bytes > 0").get(workspaceId) as { n: number; b: number };
    return { operations: Number(r.n), bytes: Number(r.b) };
  }

  /**
   * History pruning (section 9.4): deletes the workspace's oldest prunable UNIT, a discard together with all its restores,
   * and answers its discard's id with the number of operations deleted. A unit is prunable only when the discard is
   * released (no bytes) and every restore of it is terminal and holds no bytes. Undefined when no unit is prunable.
   */
  pruneOldestUnit(workspaceId: string): { readonly operationId: string; readonly operations: number } | undefined {
    return withTransaction(this.#db, () => {
      const unit = this.#db
        .prepare(
          `SELECT d.id FROM discard_operations d WHERE d.workspace_id = ? AND d.kind = 'discard' AND d.state <> 'open' AND d.release = 'done'
             AND NOT EXISTS (SELECT 1 FROM discard_operations r WHERE r.source_operation_id = d.id
                               AND (r.state = 'open' OR r.release = 'pending' OR (r.bytes > 0 AND r.release <> 'done')))
           ORDER BY d.seq LIMIT 1`,
        )
        .get(workspaceId) as { id: string } | undefined;
      if (unit === undefined) return undefined;
      const restores = (this.#db.prepare("SELECT id FROM discard_operations WHERE source_operation_id = ? ORDER BY seq").all(unit.id) as { id: string }[]).map((r) => r.id);
      for (const id of [...restores, unit.id]) {
        this.#db.prepare("DELETE FROM discard_operation_files WHERE operation_id = ?").run(id);
        this.#db.prepare("DELETE FROM discard_operations WHERE id = ?").run(id);
      }
      return { operationId: unit.id, operations: restores.length + 1 };
    });
  }
}
