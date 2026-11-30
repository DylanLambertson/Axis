// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard core's closed reasons at the wire (DC-4d; docs/design/discard-hunks.md section 10.4). Every core reason (and
// the journal's `bad_cursor`) maps to exactly one wire answer:
// - a reason the protocol names keeps its name and code;
// - `release_pending` answers `backup_released`: gone or going is one answer, with no pending/done oracle;
// - `journal_refused` and `not_allowed` are defects past the schemas and the core's own checks: a bare `E_INTERNAL`,
//   counted through `onDefect` (a closed name, no text) so they show in the daemon's diagnostics;
// - `E_UNAVAILABLE` stays bare; anything else is a bare `E_INTERNAL`.
// Messages are fixed per code; no core text, path, digest or id is in any detail.
import { AxisError } from "@axis/audit";
import { CODES, type DiscardReason } from "./errors.js";

type WireCode = "E_CONFLICT" | "E_NOT_FOUND" | "E_INVALID_ARGUMENT" | "E_UNAVAILABLE" | "E_INTERNAL";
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
});

const MESSAGES: Readonly<Record<WireCode, string>> = Object.freeze({
  E_CONFLICT: "The discard was refused",
  E_NOT_FOUND: "Not found",
  E_INVALID_ARGUMENT: "The request is not valid",
  E_UNAVAILABLE: "The discard is unavailable now",
  E_INTERNAL: "The discard could not be completed",
});
const DEFECTS: ReadonlySet<string> = new Set(["not_allowed", "journal_refused"]);

/** The wire error for a core error. `onDefect` is told the closed name of a defect (never text). */
export function toWire(e: unknown, onDefect: (kind: "not_allowed" | "journal_refused" | "internal") => void = () => undefined): AxisError {
  try {
    if (e instanceof AxisError) {
      const reason = e.detail["reason"];
      if (typeof reason === "string" && Object.prototype.hasOwnProperty.call(CORE_TO_WIRE, reason)) {
        const w = CORE_TO_WIRE[reason as keyof typeof CORE_TO_WIRE];
        if (DEFECTS.has(reason)) onDefect(reason as "not_allowed" | "journal_refused");
        return new AxisError(w.code, MESSAGES[w.code], w.reason === undefined ? {} : { reason: w.reason });
      }
      if (e.code === "E_UNAVAILABLE") return new AxisError("E_UNAVAILABLE", MESSAGES.E_UNAVAILABLE);
    }
  } catch {
    // a hostile error: the bare internal answer below
  }
  onDefect("internal");
  return new AxisError("E_INTERNAL", MESSAGES.E_INTERNAL);
}

/** Every core reason, for the mapping-table test. */
export const CORE_REASONS: readonly (DiscardReason | "bad_cursor")[] = Object.freeze([...(Object.keys(CODES) as DiscardReason[]), "bad_cursor"]);
