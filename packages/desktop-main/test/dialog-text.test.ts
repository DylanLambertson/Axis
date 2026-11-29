// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The native dialog's text (OS-3.2b). Mutants: X1 a bidirectional control or zero-width character kept; X2 a control kept, or a
// newline kept as a line break; X3 the length bound dropped, or a cut that splits a surrogate pair; X4 runs of space kept or the
// ends untrimmed; X5 an empty result shown empty; X6 a lone surrogate, private-use or line separator kept; X7 not idempotent;
// X8 a default-ignorable filler kept; X9 the braille blank kept; X10 an unbounded combining-mark run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DIALOG_MAX_MARKS, DIALOG_TEXT_EMPTY, DIALOG_TEXT_MAX, sanitizeDialogText } from "../src/index.js";

test("a table of hostile summaries", () => {
  const cases: Array<[unknown, string, string]> = [
    ["Delete the worktree axis/x", "Delete the worktree axis/x", "plain text is unchanged"],
    ["Push \u{202e}gnp.exe\u{202c} to origin", "Push gnp.exe to origin", "X1: RLO and PDF"],
    ["a\u{2066}b\u{2069}c\u{200e}d\u{200f}e\u{61c}f", "abcdef", "X1: isolates, marks, ALM"],
    ["zero\u{200b}width\u{200c}\u{200d}\u{feff}join\u{ad}ers", "zerowidthjoiners", "X1: zero-width, BOM, soft hyphen"],
    ["line1\nline2\r\nline3\tx", "line1 line2 line3 x", "X2: newlines and tabs become spaces"],
    ["bell\u0007esc\u001B[31mred\u009Bc1", "bellesc[31mredc1", "X2: C0 and C1 controls"],
    ["a\u{2028}b\u{2029}c\u0085d", "a b c d", "X6: line and paragraph separators"],
    ["lone \uD800 high, \uDC00 low", "lone high, low", "X6: lone surrogates"],
    ["private \u{e000} use", "private use", "X6: private use"],
    ["   lots    of\u{a0}\u{3000}space   ", "lots of space", "X4"],
    ["a\u{3164}b\u{115f}c\u{1160}d\u{ffa0}e\u{34f}f\u{fe0f}g\u{e0100}h", "abcdefgh", "X8: invisible fillers and variation selectors (review S2)"],
    ["x\u{2800}y\u{2800}", "x y", "X9: the braille blank is a space"],
    ["e" + "\u{301}".repeat(191), "e" + "\u{301}".repeat(DIALOG_MAX_MARKS), "X10: a tower of combining marks is cut to three"],
    ["e\u{301}\u{301}\u{34f}\u{301}\u{301}", "e\u{301}\u{301}\u{301}", "X10: also when a removed character split the run"],
    ["", DIALOG_TEXT_EMPTY, "X5"],
    [" \n\t\u{200b} ", DIALOG_TEXT_EMPTY, "X5: only invisible"],
    [undefined, DIALOG_TEXT_EMPTY, "not a string"],
    [42, DIALOG_TEXT_EMPTY, "not a string"],
  ];
  for (const [input, want, why] of cases) assert.equal(sanitizeDialogText(input), want, why);
  assert.equal(sanitizeDialogText("x".repeat(500)), "x".repeat(DIALOG_TEXT_MAX), "X3");
  const astral = "a".repeat(DIALOG_TEXT_MAX - 1) + "\u{1F600}\u{1F600}";
  const cut = sanitizeDialogText(astral);
  assert.equal(Array.from(cut).length, DIALOG_TEXT_MAX, "X3: counted in code points");
  assert.ok(cut.endsWith("\u{1F600}"), "X3: the last code point is the whole pair");
  assert.equal(/\p{Cs}/u.test(cut), false, "X3: no half of a pair");
  assert.equal(sanitizeDialogText("a".repeat(DIALOG_TEXT_MAX - 1) + " b"), "a".repeat(DIALOG_TEXT_MAX - 1), "X4: trimmed after the cut");
});

// A small seeded generator, so a failure reproduces.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 2 ** 32);
}

const POOL: string[] = [
  ..."abcXYZ019 .,/-_",
  ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)),
  ...Array.from({ length: 33 }, (_, i) => String.fromCharCode(0x7f + i)),
  "\u{ad}", "\u{61c}", "\u{180e}", "\u{200b}", "\u{200c}", "\u{200d}", "\u{200e}", "\u{200f}", "\u{202a}", "\u{202b}", "\u{202c}", "\u{202d}", "\u{202e}",
  "\u{2060}", "\u{2066}", "\u{2067}", "\u{2068}", "\u{2069}", "\u{feff}", "\u{fff9}", "\u{E0001}", "\u{E0041}", "\u{2028}", "\u{2029}", "\u{a0}", "\u{3000}",
  "\uD800", "\uDBFF", "\uDC00", "\uDFFF", "\u{e000}", "\u{F0000}", "\u{1F600}", "\u{e9}", "\u{4e2d}", "\u{301}", "\u{ffff}", "\u{378}",
  "\u{3164}", "\u{115f}", "\u{1160}", "\u{ffa0}", "\u{34f}", "\u{fe0f}", "\u{e0100}", "\u{2800}", "\u{301}", "\u{301}", "\u{20dd}", "\u{489}",
];

test("property: no control, format, surrogate, private-use or separator survives; bounded; idempotent", () => {
  const next = rng(0x5eed);
  const bad = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}]/u;
  const tower = new RegExp(`[\\p{Mn}\\p{Me}]{${DIALOG_MAX_MARKS + 1}}`, "u");
  for (let n = 0; n < 4000; n++) {
    const len = Math.floor(next() * 400);
    let input = "";
    for (let i = 0; i < len; i++) input += POOL[Math.floor(next() * POOL.length)];
    const out = sanitizeDialogText(input);
    assert.equal(bad.test(out), false, `X1/X2/X6/X8/X9: ${JSON.stringify(input)}`);
    assert.equal(tower.test(out), false, `X10: ${JSON.stringify(input)}`);
    assert.ok(Array.from(out).length <= DIALOG_TEXT_MAX, "X3");
    assert.equal(/ {2}|^ | $/.test(out), false, "X4");
    assert.ok(out.length > 0, "X5");
    assert.equal(sanitizeDialogText(out), out, `X7: ${JSON.stringify(input)}`);
  }
});
