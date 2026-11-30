// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard core's errors (DC-4c; docs/design/discard-hunks.md section 10.4): every error leaving the core is an AxisError
// with a fixed message and, where one applies, a closed reason. No SQL text, path, blob or digest ever leaves.
import { AxisError } from "@axis/audit";

/** SQLITE_CONSTRAINT: a CHECK, a UNIQUE index, a foreign key or a trigger's RAISE(ABORT). */
const SQLITE_CONSTRAINT = 19;

/** The closed reasons the core answers with (the protocol's enum arrives with DC-4d). */
export type DiscardReason =
  | "operation_busy" | "operation_not_found" | "file_not_found" | "backup_quota" | "backup_missing" | "backup_released"
  | "release_pending" | "already_restored" | "not_applied" | "uncertain_needs_decision" | "changed" | "not_allowed"
  | "workspace_not_ready" | "journal_refused" | "untrusted";

export const CODES: Readonly<Record<DiscardReason, "E_CONFLICT" | "E_NOT_FOUND">> = Object.freeze({
  operation_busy: "E_CONFLICT", operation_not_found: "E_NOT_FOUND", file_not_found: "E_NOT_FOUND", backup_quota: "E_CONFLICT",
  backup_missing: "E_CONFLICT", backup_released: "E_CONFLICT", release_pending: "E_CONFLICT", already_restored: "E_CONFLICT",
  not_applied: "E_CONFLICT", uncertain_needs_decision: "E_CONFLICT", changed: "E_CONFLICT", not_allowed: "E_CONFLICT",
  workspace_not_ready: "E_CONFLICT", journal_refused: "E_CONFLICT", untrusted: "E_CONFLICT",
});

export function discardError(reason: DiscardReason): AxisError {
  return new AxisError(CODES[reason], "The discard was refused", { reason });
}
export const unavailable = (): AxisError => new AxisError("E_UNAVAILABLE", "The discard is unavailable now");
export const internal = (): AxisError => new AxisError("E_INTERNAL", "The discard could not be recorded");

/** SQLITE_BUSY: the database is held by another writer (a timed-out wait). */
const SQLITE_BUSY = 5;

/**
 * Any error from the journal, the audit writer or the store, as a closed answer. It never throws and never reads more of
 * `e` than its own fields (a hostile getter or proxy answers the bare internal error):
 * - a journal refusal with a known closed reason keeps that reason (its message is replaced by the fixed one);
 * - a refusal by the schema itself (a constraint or trigger: SQLite's 19, wrapped or raw) is `journal_refused`;
 * - a busy database (wrapped, it is already `E_UNAVAILABLE`; raw, SQLite's 5), a sealed audit writer, or a store refusal
 *   is a bare `E_UNAVAILABLE`;
 * - an invalid argument reaching the journal after the core's own checks is a core defect: a bare `E_INTERNAL`;
 * - anything else is a bare `E_INTERNAL`, never its text.
 */
export function closed(e: unknown): AxisError {
  try {
    if (e instanceof AxisError) {
      const reason = e.detail["reason"];
      if (typeof reason === "string" && Object.prototype.hasOwnProperty.call(CODES, reason)) return discardError(reason as DiscardReason);
      const sqlite = e.detail["sqlite"];
      if (e.code === "E_INTERNAL" && typeof sqlite === "number" && (sqlite & 0xff) === SQLITE_CONSTRAINT) return discardError("journal_refused");
      if (e.code === "E_NOT_FOUND") return discardError("workspace_not_ready"); // the journal's bare workspace check
      if (e.code === "E_UNAVAILABLE") return unavailable();
      if (e.code === "E_CANCELLED") return new AxisError("E_CANCELLED", "The discard was cancelled");
      return internal();
    }
    if (e instanceof Error && e.name === "StoreRefusal") return unavailable();
    const raw = e as { code?: unknown; errcode?: unknown } | null;
    if (e instanceof Error && raw?.code === "ERR_SQLITE_ERROR" && typeof raw.errcode === "number") {
      if ((raw.errcode & 0xff) === SQLITE_CONSTRAINT) return discardError("journal_refused");
      if ((raw.errcode & 0xff) === SQLITE_BUSY) return unavailable();
    }
    return internal();
  } catch {
    return internal();
  }
}
