// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard core's closed reasons at the wire (DC-4d; docs/design/discard-hunks.md section 10.4). Every core reason (and
// the journal's `bad_cursor`) maps to exactly one wire answer:
// - a reason the protocol names keeps its name and code;
// - `release_pending` answers `backup_released`: gone or going is one answer, with no pending/done oracle;
// - `journal_refused` and `not_allowed` are defects past the schemas and the core's own checks: a bare `E_INTERNAL`,
//   counted through `onDefect` (a closed name, no text) so they show in the daemon's diagnostics;
// - a handler's own reason that the protocol names (head_moved, truncated_hunk, ...) passes with its code;
// - `E_UNAVAILABLE`, `E_BACKPRESSURE` (the shared files call limit full, before any effect) and `E_CANCELLED` stay bare;
//   anything else is a bare `E_INTERNAL`.
// Messages are fixed per code; the only detail is the closed reason (no core text, path, digest or id).
import { AxisError } from "@axis/audit";
import { DaemonError } from "@axis/daemon";
import { DISCARD_HUNKS_REASONS, DISCARD_OPERATION_REASONS, DISCARD_OPERATIONS_REASONS, RELEASE_BACKUP_REASONS, RESTORE_BACKUP_REASONS } from "@axis/protocol";
import { CODES, type DiscardReason } from "./errors.js";

type WireCode = "E_CONFLICT" | "E_NOT_FOUND" | "E_INVALID_ARGUMENT" | "E_UNAVAILABLE" | "E_BACKPRESSURE" | "E_CANCELLED" | "E_INTERNAL";
export type WireAnswer = { readonly code: WireCode; readonly reason?: string };

/** The one wire answer of each core reason. */
export const CORE_TO_WIRE: Readonly<Record<DiscardReason | "bad_cursor", WireAnswer>> = Object.freeze({
  operation_busy: { code: "E_CONFLICT", reason: "operation_busy" },
  operation_not_found: { code: "E_NOT_FOUND", reason: "operation_not_found" },
  file_not_found: { code: "E_NOT_FOUND", reason: "file_not_found" },
  backup_quota: { code: "E_CONFLICT", reason: "backup_quota" },
  backup_missing: { code: "E_CONFLICT", reason: "backup_missing" },
  backup_released: { code: "E_CONFLICT", reason: "backup_released" },
  release_pending: { code: "E_CONFLICT", reason: "backup_released" },
  already_restored: { code: "E_CONFLICT", reason: "already_restored" },
  not_applied: { code: "E_CONFLICT", reason: "not_applied" },
  uncertain_needs_decision: { code: "E_CONFLICT", reason: "uncertain_needs_decision" },
  changed: { code: "E_CONFLICT", reason: "changed" },
  workspace_not_ready: { code: "E_CONFLICT", reason: "workspace_not_ready" },
  bad_cursor: { code: "E_INVALID_ARGUMENT", reason: "bad_cursor" },
  not_allowed: { code: "E_INTERNAL" },
  journal_refused: { code: "E_INTERNAL" },
  untrusted: { code: "E_CONFLICT", reason: "untrusted" },
});

const MESSAGES: Readonly<Record<WireCode, string>> = Object.freeze({
  E_CONFLICT: "The discard was refused",
  E_NOT_FOUND: "Not found",
  E_INVALID_ARGUMENT: "The request is not valid",
  E_UNAVAILABLE: "The discard is unavailable now",
  E_BACKPRESSURE: "Too many file calls are running on this project. Try again shortly.",
  E_CANCELLED: "The discard was cancelled",
  E_INTERNAL: "The discard could not be completed",
});
const CODES_ON_WIRE: ReadonlySet<string> = new Set(Object.keys(MESSAGES));
const DEFECTS: ReadonlySet<string> = new Set(["not_allowed", "journal_refused"]);
export type DiscardMethod = "discardHunks" | "restoreBackup" | "releaseBackup" | "discardOperations" | "discardOperation";
const TABLES: Readonly<Record<DiscardMethod, Readonly<Record<string, readonly string[]>>>> = Object.freeze({
  discardHunks: DISCARD_HUNKS_REASONS,
  restoreBackup: RESTORE_BACKUP_REASONS,
  releaseBackup: RELEASE_BACKUP_REASONS,
  discardOperations: DISCARD_OPERATIONS_REASONS,
  discardOperation: DISCARD_OPERATION_REASONS,
});
/** Each method's own reasons by code: a reason another method answers is not this one's. */
const BY_METHOD: Readonly<Record<DiscardMethod, ReadonlyMap<string, WireCode>>> = Object.freeze(
  Object.fromEntries(
    Object.entries(TABLES).map(([m, t]) => [m, new Map(Object.entries(t).flatMap(([code, rs]) => rs.map((r) => [r, code as WireCode] as const)))]),
  ) as unknown as Record<DiscardMethod, ReadonlyMap<string, WireCode>>,
);

/**
 * The wire error of one method for a core or handler error, as the daemon's pipeline takes it: a `DaemonError` with a
 * fixed message and, where one applies, ONLY its closed reason (the daemon allows nothing else). The error's code and
 * reason are read once; a reason that is not this method's, or a code outside the closed list, is a defect.
 * `onDefect` is told the closed name of a defect, never text, once; a counter that throws is ignored.
 */
export function toWire(method: DiscardMethod, e: unknown, onDefect: (kind: "not_allowed" | "journal_refused" | "internal") => void = () => undefined): DaemonError {
  const defect = (k: "not_allowed" | "journal_refused" | "internal"): void => {
    try {
      onDefect(k);
    } catch {
      // the counter's own failure never changes the answer
    }
  };
  const table = BY_METHOD[method];
  let answer: DaemonError | undefined;
  try {
    if (e instanceof AxisError && table !== undefined) {
      const code: unknown = e.code;
      const reason: unknown = e.detail["reason"];
      if (code === "E_UNAVAILABLE" || code === "E_BACKPRESSURE" || code === "E_CANCELLED") {
        // bare, whatever reason or detail the error carried: the code decides before any reason is looked up
        answer = new DaemonError(code, MESSAGES[code]);
      } else if (typeof code === "string" && CODES_ON_WIRE.has(code)) {
        if (typeof reason === "string" && Object.prototype.hasOwnProperty.call(CORE_TO_WIRE, reason)) {
          const w = CORE_TO_WIRE[reason as keyof typeof CORE_TO_WIRE];
          if (DEFECTS.has(reason)) defect(reason as "not_allowed" | "journal_refused");
          else if (w.reason !== undefined && table.get(w.reason) === w.code) answer = new DaemonError(w.code, MESSAGES[w.code], { reason: w.reason });
          if (w.code === "E_INTERNAL") answer = new DaemonError("E_INTERNAL", MESSAGES.E_INTERNAL);
        } else if (typeof reason === "string" && table.get(reason) === code) {
          answer = new DaemonError(code as WireCode, MESSAGES[code as WireCode], { reason });
        }
      }
    }
  } catch {
    answer = undefined; // a hostile error: the bare internal answer below
  }
  if (answer !== undefined) return answer;
  defect("internal");
  return new DaemonError("E_INTERNAL", MESSAGES.E_INTERNAL);
}

/** Every core reason, for the mapping-table test. */
export const CORE_REASONS: readonly (DiscardReason | "bad_cursor")[] = Object.freeze([...(Object.keys(CODES) as DiscardReason[]), "bad_cursor"]);
