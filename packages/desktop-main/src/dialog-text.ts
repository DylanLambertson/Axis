// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
/**
 * The text main puts in a native dialog from anything another process sent (OS-3.2b, own-shell-main-seam.md §5). The daemon
 * already sends display-safe text of at most 192 characters; main sanitises again whatever the daemon claims (defence in depth):
 *
 * - every whitespace character (C0 whitespace, the space separators, the line and paragraph separators) becomes one space;
 * - every other control, format (bidirectional controls, zero-width characters, the byte order mark, soft hyphens), surrogate,
 *   private-use and unassigned code point is removed;
 * - runs of spaces collapse to one, the ends are trimmed, and the text is cut to `DIALOG_TEXT_MAX` code points (never inside a
 *   surrogate pair), then trimmed again;
 * - an empty result is `DIALOG_TEXT_EMPTY`.
 *
 * Pure and idempotent: `sanitizeDialogText(sanitizeDialogText(x)) === sanitizeDialogText(x)`.
 */
export const DIALOG_TEXT_MAX = 192;
export const DIALOG_TEXT_EMPTY = "(no details)";

const SPACE = /[\t\n\v\f\r\p{Zs}\p{Zl}\p{Zp}\u0085]/gu;
const REMOVE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/gu;

export function sanitizeDialogText(input: unknown): string {
  if (typeof input !== "string") return DIALOG_TEXT_EMPTY;
  // Lone surrogates first: with the u flag a lone surrogate is one code point of category Cs, so REMOVE takes it.
  const cleaned = input.replace(SPACE, " ").replace(REMOVE, "").replace(/ {2,}/g, " ").trim();
  const cut = Array.from(cleaned).slice(0, DIALOG_TEXT_MAX).join("").trim();
  return cut === "" ? DIALOG_TEXT_EMPTY : cut;
}
