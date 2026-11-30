// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// What `axis.review/1.hunks` shows of a file, and where a round's file is by `fileId`: shared by `hunks`, `build` and the
// selection resolver, so a file shown whole can never be selected by hunk ids.
import {
  CONTENT_LEADING_REFUSED,
  CONTENT_REFUSED,
  hunksReplyFits,
  MAX_HUNK_LINE_CHARS,
  MAX_HUNKS_REPLY_CHARS,
  MAX_HUNKS_REPLY_HUNKS,
  MAX_HUNKS_REPLY_LINES,
  reviewHunksResponseSchema,
  type HunkWire,
  type ReviewHunksResponse,
} from "@axis/protocol";
import type { ReviewRound, RoundFile, RoundHunk } from "../ports/review.js";
import { fileIdOf, foldEqualPaths, hasReplacementChar, isProtected, versionIdOf } from "./review-wire.js";

/**
 * The core escapes controls, bidi and zero-width characters; the wire refuses a slightly wider set (every format character,
 * the invisible fillers, a combining mark that would lead the line). What is left of that set is written as `\u{hex}` here,
 * so a valid file never fails the reply schema. The core already wrote a literal backslash as `\\`, so this escape cannot be
 * confused with file text, and it only ever ADDS visible text: nothing is cut, and the cut flags stay the core's (REV-1).
 */
export function wireText(text: string): string {
  let out = "";
  let first = true;
  for (const ch of text) {
    out += CONTENT_REFUSED.test(ch) || (first && CONTENT_LEADING_REFUSED.test(ch)) ? `\\u{${(ch.codePointAt(0) as number).toString(16)}}` : ch;
    first = false;
  }
  return out;
}

const toWire = (h: RoundHunk): HunkWire => ({
  id: h.id,
  header: h.header,
  lines: h.lines.map((l) => ({ kind: l.kind, text: wireText(l.text), eol: l.eol, truncated: l.truncated })),
  truncated: h.truncated,
});

/** The four bounds of the note, checked before the schema so the fallback never depends on a refinement's message. */
function withinBounds(hunks: readonly HunkWire[]): boolean {
  if (hunks.length > MAX_HUNKS_REPLY_HUNKS) return false;
  let lines = 0;
  let chars = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.text.length > MAX_HUNK_LINE_CHARS) return false;
      lines++;
      chars += l.text.length;
    }
  }
  return lines <= MAX_HUNKS_REPLY_LINES && chars <= MAX_HUNKS_REPLY_CHARS;
}

/**
 * The reply `hunks` sends for loaded hunks, or undefined when it would not fit (`over_view_budget`). `build` asks the same
 * question, so a file shown as a whole-file decision can never be selected by hunk ids.
 */
export function hunksView(base: { readonly head: string; readonly fileId: string; readonly versionId: string }, loaded: readonly RoundHunk[]): ReviewHunksResponse | undefined {
  const hunks = loaded.map(toWire);
  const candidate = { ...base, hunks };
  // All or nothing: a reply over any bound, or over the message walk's headroom, is a whole-file decision, never a part.
  if (!withinBounds(hunks) || !hunksReplyFits(candidate)) return undefined;
  return reviewHunksResponseSchema.parse(candidate);
}

export interface Located {
  readonly file: RoundFile;
  readonly fileId: string;
  readonly versionId: string;
  readonly unsafe: boolean;
  readonly filtered: boolean;
}

/** The round's files by `fileId`, equal path strings folded into one unsafe entry as `diff` folds them. */
export function locate(round: ReviewRound): Map<string, Located> {
  const out = new Map<string, Located>();
  for (const f of foldEqualPaths(round.files)) {
    const fileId = fileIdOf(f.path);
    out.set(fileId, { file: f, fileId, versionId: versionIdOf(f, isProtected(f)), unsafe: f.unsafePath || hasReplacementChar(f.path), filtered: f.kind === "filtered" });
  }
  return out;
}
