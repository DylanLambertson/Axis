// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The frame smoke test's reflow verdict (smoke/reflow-check.mjs) on measurements shaped like CI's: fractional viewports
// and box edges at 400% zoom pass by rounding only, a real overflow still fails, and every problem is reported at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EDGE_SLACK, reflowProblems } from "../smoke/reflow-check.mjs";

/** A clean 320-nominal measurement at a given fractional viewport, with the frame filling it exactly. */
const at = (viewport, over = {}) => ({ width: Math.floor(viewport), viewport, page: Math.floor(viewport), main: 0, rail: 0, far: viewport, farWhat: "axis-top", commands: viewport - 10, activity: viewport - 40, tag: -1, zoom: 4, railWidth: 72, fontSize: 11, letterSpacing: "normal", ...over });
const wide = (over = {}) => at(1279.75, { zoom: 1, ...over });

/** Every scenario the probe reports, clean. */
function clean() {
  return {
    home: at(319.75),
    longNameReadOnly: at(319.75, { tag: 300.5 }),
    gallery: at(319.75),
    gallerySpaced: at(319.75, { letterSpacing: "1.32px" }),
    homeSpaced: at(319.75, { letterSpacing: "1.32px" }),
    galleryLarge: at(319.75, { fontSize: 22, railWidth: 95.94 }),
    homeLarge: at(319.75, { fontSize: 22, railWidth: 95.94 }),
    wideLarge: wide({ fontSize: 22, railWidth: 144 }),
    wideSpacedLarge: wide({ fontSize: 22, railWidth: 144, letterSpacing: "2.64px" }),
  };
}

test("CI's case: innerWidth 319, a 319.75 viewport and the top bar ending at 319.75 is no problem", () => {
  assert.deepEqual(reflowProblems("t", clean()), []);
});

test("fractional viewports: a box may end up to EDGE_SLACK past the larger of innerWidth and the visual viewport, not further", () => {
  for (const v of [318.5, 319, 319.75, 320, 320.25]) {
    assert.deepEqual(reflowProblems("t", { home: at(v, { far: v + EDGE_SLACK }) }), [], `viewport ${v}`);
    const [p] = reflowProblems("t", { home: at(v, { far: v + EDGE_SLACK + 0.01 }) });
    assert.match(p, new RegExp(`visual viewport ${v}, bound ${v + EDGE_SLACK},.*axis-top ends at ${v + EDGE_SLACK + 0.01}, past ${v + EDGE_SLACK}`));
  }
  // A long page: the visual viewport leaves out the vertical scrollbar, innerWidth does not; the frame ends at the content edge.
  assert.deepEqual(reflowProblems("t", { gallery: at(316.25, { width: 320, far: 316.25 }) }), []);
  assert.match(reflowProblems("t", { gallery: at(316.25, { width: 320, far: 321.01 }) })[0], /innerWidth 320, visual viewport 316\.25, bound 321,.*ends at 321\.01, past 321/);
  assert.match(reflowProblems("t", { home: at(319.75, { commands: 321 }) })[0], /commands ends at 321, outside 0\.\.320\.75/);
  assert.match(reflowProblems("t", { home: at(319.75, { activity: -1 }) })[0], /activity ends at -1/);
  assert.match(reflowProblems("t", { home: at(319.75, { page: 321 }) })[0], /the page is 321 wide, past 320\.75/);
});

test("an overflow of the main region or the rail may be one rounded pixel, never more", () => {
  assert.deepEqual(reflowProblems("t", { home: at(319.75, { main: 1, rail: 1 }) }), []);
  const p = reflowProblems("t", { home: at(319.75, { main: 2, rail: 26 }) });
  assert.deepEqual(p.map((s) => s.replace(/^.*\): /, "")), ["the main region scrolls sideways by 2px", "the rail scrolls sideways by 26px"]);
});

test("innerWidth must be within 2 CSS px of its nominal width; without a fractional value innerWidth alone bounds the edges", () => {
  assert.deepEqual(reflowProblems("t", { home: at(318) }), []);
  assert.match(reflowProblems("t", { home: at(317.9, { far: 317.9 }) })[0], /innerWidth 317, visual viewport 317\.9, bound 318\.9, nominal 320, zoom 4\): innerWidth is not within 318\.\.322/);
  assert.match(reflowProblems("t", { wideLarge: wide({ width: 1276, viewport: 1276, fontSize: 22, railWidth: 144 }) })[0], /nominal 1280.*not within 1278\.\.1282/);
  const { viewport, ...noFraction } = at(319.75, { far: 320 });
  assert.equal(viewport, 319.75);
  assert.deepEqual(reflowProblems("t", { home: noFraction }), [], "innerWidth 319 + 1");
  assert.equal(reflowProblems("t", { home: { ...noFraction, far: 320.01 } }).length, 1);
});

test("spacing, text size and the rail's width are compared as numbers, with their measured values in the message", () => {
  const r = clean();
  r.gallerySpaced.letterSpacing = "1.3200001px";
  r.wideLarge.fontSize = 22.004;
  r.gallery.railWidth = 72.98;
  assert.deepEqual(reflowProblems("t", r), []);
  r.homeSpaced.letterSpacing = "normal";
  r.galleryLarge.fontSize = 11;
  r.gallery.railWidth = 74;
  r.wideLarge.railWidth = 73;
  assert.deepEqual(reflowProblems("t", r).map((s) => s.replace(/ \(innerWidth.*$/, "")), [
    "t homeSpaced: letter spacing normal, expected 1.32px: the spacing did not apply",
    "t galleryLarge: rail text 11px, expected 22px: the text was not doubled",
    "t gallery: the rail is 74px at normal text, expected 72±1",
    "t wideLarge: the rail is 73px at 200% text, expected more than 73 and at most 161: it should widen rather than break its labels",
  ]);
  r.wideLarge.railWidth = 161.5;
  assert.match(reflowProblems("t", r).at(-1), /the rail is 161\.5px at 200% text/);
});

test("every problem of a run is reported, not only the first", () => {
  const r = clean();
  r.home.far = 330;
  r.gallery.main = 26;
  r.longNameReadOnly.tag = 0;
  assert.equal(reflowProblems("t", r).length, 3);
});
