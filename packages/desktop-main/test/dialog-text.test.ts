// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The native dialog's text (OS-3.2b). Mutants: X1 a bidirectional control or zero-width character kept; X2 a control kept, or a
// newline kept as a line break; X3 the length bound dropped, or a cut that splits a surrogate pair; X4 runs of space kept or the
// ends untrimmed; X5 an empty result shown empty; X6 a lone surrogate, private-use or line separator kept; X7 not idempotent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DIALOG_TEXT_EMPTY, DIALOG_TEXT_MAX, sanitizeDialogText } from "../src/index.js";

test("a table of hostile summaries", () => {
  const cases: Array<[unknown, string, string]> = [
    ["Delete the worktree axis/x", "Delete the worktree axis/x", "plain text is unchanged"],
    ["Push ‮gnp.exe‬ to origin", "Push gnp.exe to origin", "X1: RLO and PDF"],
    ["a⁦b⁩c‎d‏e؜f", "abcdef", "X1: isolates, marks, ALM"],
    ["zero​width‌‍﻿join­ers", "zerowidthjoiners", "X1: zero-width, BOM, soft hyphen"],
    ["line1\nline2\r\nline3\tx", "line1 line2 line3 x", "X2: newlines and tabs become spaces"],
    ["bell\u0007esc\u001B[31mred\u009Bc1", "bellesc[31mredc1", "X2: C0 and C1 controls"],
    ["a b c\u0085d", "a b c d", "X6: line and paragraph separators"],
    ["lone \uD800 high, \uDC00 low", "lone high, low", "X6: lone surrogates"],
    ["private  use", "private use", "X6: private use"],
    ["   lots    of 　space   ", "lots of space", "X4"],
    ["", DIALOG_TEXT_EMPTY, "X5"],
    [" \n\t​ ", DIALOG_TEXT_EMPTY, "X5: only invisible"],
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
  "­", "؜", "᠎", "​", "‌", "‍", "‎", "‏", "‪", "‫", "‬", "‭", "‮",
  "⁠", "⁦", "⁧", "⁨", "⁩", "﻿", "￹", "\u{E0001}", "\u{E0041}", " ", " ", " ", "　",
  "\uD800", "\uDBFF", "\uDC00", "\uDFFF", "", "\u{F0000}", "\u{1F600}", "é", "中", "́", "￿", "͸",
];

test("property: no control, format, surrogate, private-use or separator survives; bounded; idempotent", () => {
  const next = rng(0x5eed);
  const bad = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;
  for (let n = 0; n < 4000; n++) {
    const len = Math.floor(next() * 400);
    let input = "";
    for (let i = 0; i < len; i++) input += POOL[Math.floor(next() * POOL.length)];
    const out = sanitizeDialogText(input);
    assert.equal(bad.test(out), false, `X1/X2/X6: ${JSON.stringify(input)}`);
    assert.ok(Array.from(out).length <= DIALOG_TEXT_MAX, "X3");
    assert.equal(/ {2}|^ | $/.test(out), false, "X4");
    assert.ok(out.length > 0, "X5");
    assert.equal(sanitizeDialogText(out), out, `X7: ${JSON.stringify(input)}`);
  }
});
