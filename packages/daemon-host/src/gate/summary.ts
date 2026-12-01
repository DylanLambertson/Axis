// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { shortenSummary } from "./pending-registry.js";

/** What the native dialog may show: no control, format (bidi, zero-width), surrogate or line-separator characters. */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
export const NATIVE_SUMMARY_MAX = 192;
const DETAIL_MAX = 80;

/**
 * The one line the native dialog shows (APR-2): which action, then what it is applied to. The action is the policy
 * table's key for the method (`axis.worktrees/1.remove`), so the dialog says what is being confirmed whatever the
 * renderer showed. The detail is a short display text a content hook produced from a display name (a workspace's, which the
 * user chose, or a project's, which is the repository folder's name) when it gave one, else the challenge's own target summary.
 * A name comes after the action, which it can never displace. The detail must never carry free text an agent or a repository
 * wrote (a plan or finding summary could say "read only, safe to confirm"), and it is never built
 * from the raw payload. A detail with an unsafe character is replaced by the target summary; runs of spaces collapse to
 * one; it is cut at 80 code units (`detailMax`; a caller whose detail is built only from values the daemon derived may
 * give it the rest of the line), and the whole line at 192, with the action always kept whole.
 */
export function nativeSummary(action: string, targetSummary: string, detail?: string, detailMax = DETAIL_MAX): string {
  const clean = detail === undefined ? "" : detail.replace(/\p{Z}+/gu, " ").trim();
  const safe = clean.length > 0 && !UNSAFE.test(clean) ? shortenSummary(clean, detailMax) : targetSummary;
  const prefix = `${action}: `;
  if (prefix.length >= NATIVE_SUMMARY_MAX - 8) return shortenSummary(action, NATIVE_SUMMARY_MAX);
  return prefix + shortenSummary(safe, NATIVE_SUMMARY_MAX - prefix.length);
}

/**
 * Methods whose native line is built only from values the daemon derived (counts and a workspace's display name), and so
 * may take the rest of the summary (DC-4f): `remove`, whose first words are the discard backups' count, so a cut takes the
 * branch part at the end and never the count.
 */
const WIDE_LINE: ReadonlySet<string> = new Set(["axis.worktrees/1.remove"]);
export const detailWidth = (action: string): number | undefined => (WIDE_LINE.has(action) ? NATIVE_SUMMARY_MAX : undefined);
