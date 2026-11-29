// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
/**
 * The text main puts in a native dialog from anything another process sent (OS-3.2b, own-shell-main-seam.md §5). The daemon
 * already sends display-safe text of at most 192 characters; main sanitises again whatever the daemon claims (defence in depth):
 *
 * - every whitespace character (C0 whitespace, the space separators, the line and paragraph separators) and the visible blank
 *   U+2800 becomes one space;
 * - every other control, format (bidirectional controls, zero-width characters, the byte order mark, soft hyphens), surrogate,
 *   private-use, unassigned and default-ignorable code point (invisible fillers such as U+3164, U+115F, U+FFA0, U+034F, the
 *   variation selectors) is removed;
 * - a run of combining marks keeps at most `DIALOG_MAX_MARKS` after its base (a letter cannot carry a tower of them);
 * - runs of spaces collapse to one, the ends are trimmed, and the text is cut to `DIALOG_TEXT_MAX` code points (never inside a
 *   surrogate pair), then trimmed again;
 * - an empty result is `DIALOG_TEXT_EMPTY`.
 *
 * Pure and idempotent: `sanitizeDialogText(sanitizeDialogText(x)) === sanitizeDialogText(x)`.
 */
export const DIALOG_TEXT_MAX = 192;
export const DIALOG_TEXT_EMPTY = "(no details)";
export const DIALOG_MAX_MARKS = 3;

const SPACE = /[\t\n\v\f\r\p{Zs}\p{Zl}\p{Zp}\u0085\u2800]/gu;
const REMOVE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}]/gu;
const MARK_RUN = new RegExp(`([\\p{Mn}\\p{Me}]{${DIALOG_MAX_MARKS}})[\\p{Mn}\\p{Me}]+`, "gu");

export function sanitizeDialogText(input: unknown): string {
  if (typeof input !== "string") return DIALOG_TEXT_EMPTY;
  // Lone surrogates first: with the u flag a lone surrogate is one code point of category Cs, so REMOVE takes it.
  const cleaned = input.replace(SPACE, " ").replace(REMOVE, "").replace(MARK_RUN, "$1").replace(/ {2,}/g, " ").trim();
  const cut = Array.from(cleaned).slice(0, DIALOG_TEXT_MAX).join("").trim();
  return cut === "" ? DIALOG_TEXT_EMPTY : cut;
}
