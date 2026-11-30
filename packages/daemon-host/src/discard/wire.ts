// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard core's closed reasons at the wire (DC-4d; docs/design/discard-hunks.md section 10.4). Every core reason (and
// the journal's `bad_cursor`) maps to exactly one wire answer:
// - a reason the protocol names keeps its name and code;
// - `release_pending` answers `backup_released`: gone or going is one answer, with no pending/done oracle;
// - `journal_refused` and `not_allowed` are defects past the schemas and the core's own checks: a bare `E_INTERNAL`,
//   counted through `onDefect` (a closed name, no text) so they show in the daemon's diagnostics;
// - a handler's own reason that the protocol names (head_moved, truncated_hunk, ...) passes with its code;
// - `E_UNAVAILABLE` and `E_CANCELLED` stay bare; anything else is a bare `E_INTERNAL`.
// Messages are fixed per code; no core text, path, digest or id is in `toWire`'s detail (section 5's failure detail is
// checked by `failureDetail` and attached by the handler).
import { AxisError } from "@axis/audit";
import { discardFailureDetailSchema, type DiscardFailureDetail, DISCARD_HUNKS_REASONS, DISCARD_OPERATION_REASONS, DISCARD_OPERATIONS_REASONS, RELEASE_BACKUP_REASONS, RESTORE_BACKUP_REASONS } from "@axis/protocol";
import { CODES, type DiscardReason } from "./errors.js";

type WireCode = "E_CONFLICT" | "E_NOT_FOUND" | "E_INVALID_ARGUMENT" | "E_UNAVAILABLE" | "E_CANCELLED" | "E_INTERNAL";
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
  E_CANCELLED: "The discard was cancelled",
  E_INTERNAL: "The discard could not be completed",
});
const DEFECTS: ReadonlySet<string> = new Set(["not_allowed", "journal_refused"]);
/** Every reason the protocol names, by its code: a handler's own reason (head_moved, truncated_hunk, ...) passes as is. */
const WIRE_REASONS: ReadonlyMap<string, WireCode> = new Map(
  [DISCARD_HUNKS_REASONS, RESTORE_BACKUP_REASONS, RELEASE_BACKUP_REASONS, DISCARD_OPERATIONS_REASONS, DISCARD_OPERATION_REASONS].flatMap((t) =>
    Object.entries(t).flatMap(([code, reasons]) => (reasons as readonly string[]).map((r) => [r, code as WireCode] as const)),
  ),
);

/**
 * The wire error for a core or handler error. `onDefect` is told the closed name of a defect, never text, once; a hook
 * that throws is ignored.
 */
export function toWire(e: unknown, onDefect: (kind: "not_allowed" | "journal_refused" | "internal") => void = () => undefined): AxisError {
  const defect = (k: "not_allowed" | "journal_refused" | "internal"): void => {
    try {
      onDefect(k);
    } catch {
      // the counter's own failure never changes the answer
    }
  };
  let answer: AxisError | undefined;
  try {
    if (e instanceof AxisError) {
      const reason = e.detail["reason"];
      if (typeof reason === "string" && Object.prototype.hasOwnProperty.call(CORE_TO_WIRE, reason)) {
        const w = CORE_TO_WIRE[reason as keyof typeof CORE_TO_WIRE];
        if (DEFECTS.has(reason)) defect(reason as "not_allowed" | "journal_refused");
        answer = new AxisError(w.code, MESSAGES[w.code], w.reason === undefined ? {} : { reason: w.reason });
      } else if (typeof reason === "string" && WIRE_REASONS.get(reason) === e.code) {
        answer = new AxisError(e.code as WireCode, MESSAGES[e.code as WireCode], { reason });
      } else if (e.code === "E_UNAVAILABLE" || e.code === "E_CANCELLED") {
        answer = new AxisError(e.code, MESSAGES[e.code]);
      }
    }
  } catch {
    answer = undefined; // a hostile error: the bare internal answer below
  }
  if (answer === undefined) {
    defect("internal");
    return new AxisError("E_INTERNAL", MESSAGES.E_INTERNAL);
  }
  return answer;
}

/**
 * Section 5's detail of a discard or restore that failed after its first `replacing` mark, checked against the protocol's
 * schema (the operation and its files by outcome, at most 200 each), or undefined: DC-4e's and DC-4f's handlers attach
 * it to their `E_CONFLICT` reply, the only ids a discard error carries.
 */
export function failureDetail(v: unknown): DiscardFailureDetail | undefined {
  const checked = discardFailureDetailSchema.safeParse(v);
  return checked.success ? checked.data : undefined;
}
/** Every core reason, for the mapping-table test. */
export const CORE_REASONS: readonly (DiscardReason | "bad_cursor")[] = Object.freeze([...(Object.keys(CODES) as DiscardReason[]), "bad_cursor"]);
