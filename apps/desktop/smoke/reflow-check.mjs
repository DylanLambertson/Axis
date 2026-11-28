// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The frame smoke test's reflow verdict (OS-6 review 2 F2), as a pure function of what frame-probe.cjs measured, so
// every problem in a run is reported at once and the tolerances have their own unit test (test/reflow-check.test.mjs).
//
// At a zoom factor, Chromium's viewport and box edges are fractional (CI: a 1279 px content area at 400% is 319.75 CSS px,
// and innerWidth rounds it to 319). innerWidth must be within WIDTH_SLACK of the nominal width; every box edge is bounded
// by the larger of innerWidth and the fractional visual viewport (which leaves out a vertical scrollbar) plus EDGE_SLACK;
// an overflow (scrollWidth minus clientWidth, both rounded) may be at most EDGE_SLACK. A real overflow is far larger (26 px
// in review 2), so the slack hides only rounding.

/** CSS px of rounding allowed on any edge or overflow. */
export const EDGE_SLACK = 1;
/** How far the zoomed viewport may be from its nominal width (window frame and rounding). */
export const WIDTH_SLACK = 2;
/** The rail's width may round a pixel either way. */
export const RAIL_SLACK = 1;
/** Computed CSS lengths (letter spacing, font size) compared as numbers. */
const LENGTH_SLACK = 0.01;

const RAIL_PX = 72;
const RAIL_MAX_PX = 160;

/** The nominal viewport of a scenario: "wide…" scenarios are at zoom 1 in the 1280 px window, the rest at 320 CSS px. */
export const nominalWidth = (where) => (where.startsWith("wide") ? 1280 : 320);

/** The right-hand bound of a measurement: the larger of innerWidth and the fractional visual viewport, plus EDGE_SLACK. */
const boundOf = (m) => Math.max(m.width, typeof m.viewport === "number" ? m.viewport : 0) + EDGE_SLACK;

/**
 * Every reflow problem of one theme's scenarios, as messages that name the measured numbers; empty when all hold. `r` maps
 * a scenario name to the probe's measurement for it.
 */
export function reflowProblems(theme, r) {
  const out = [];
  for (const [where, m] of Object.entries(r)) {
    const nominal = nominalWidth(where);
    const bound = boundOf(m);
    const what = `${theme} ${where} (innerWidth ${m.width}, visual viewport ${m.viewport}, bound ${bound}, nominal ${nominal}, zoom ${m.zoom})`;
    if (!(Math.abs(m.width - nominal) <= WIDTH_SLACK)) out.push(`${what}: innerWidth is not within ${nominal - WIDTH_SLACK}..${nominal + WIDTH_SLACK} CSS px`);
    if (!(m.page <= bound)) out.push(`${what}: the page is ${m.page} wide, past ${bound}`);
    if (!(m.main <= EDGE_SLACK)) out.push(`${what}: the main region scrolls sideways by ${m.main}px`);
    if (!(m.rail <= EDGE_SLACK)) out.push(`${what}: the rail scrolls sideways by ${m.rail}px`);
    if (!(m.far <= bound)) out.push(`${what}: ${m.farWhat} ends at ${m.far}, past ${bound}`);
    for (const k of ["commands", "activity"]) if (!(m[k] > 0 && m[k] <= bound)) out.push(`${what}: ${k} ends at ${m[k]}, outside 0..${bound}`);
  }
  const tagged = r.longNameReadOnly;
  if (tagged !== undefined && !(tagged.tag > 0 && tagged.tag <= boundOf(tagged))) out.push(`${theme} longNameReadOnly: the read-only tag ends at ${tagged.tag}, bound ${boundOf(tagged)}, zoom ${tagged.zoom}`);
  const near = (actual, expected) => Math.abs(parseFloat(actual) - expected) <= LENGTH_SLACK;
  for (const where of ["gallerySpaced", "homeSpaced", "wideSpacedLarge"]) {
    const expected = 11 * (where.includes("Large") ? 2 : 1) * 0.12;
    if (r[where] !== undefined && !near(r[where].letterSpacing, expected)) out.push(`${theme} ${where}: letter spacing ${r[where].letterSpacing}, expected ${+expected.toFixed(2)}px: the spacing did not apply`);
  }
  for (const where of ["galleryLarge", "homeLarge", "wideLarge"]) {
    if (r[where] !== undefined && !near(r[where].fontSize, 22)) out.push(`${theme} ${where}: rail text ${r[where].fontSize}px, expected 22px: the text was not doubled`);
  }
  if (r.gallery !== undefined) {
    if (!near(r.gallery.fontSize, 11)) out.push(`${theme} gallery: rail text ${r.gallery.fontSize}px, expected 11px`);
    const normal = r.gallery.railWidth;
    if (!(Math.abs(normal - RAIL_PX) <= RAIL_SLACK)) out.push(`${theme} gallery: the rail is ${normal}px at normal text, expected ${RAIL_PX}±${RAIL_SLACK} (innerWidth ${r.gallery.width}, zoom ${r.gallery.zoom})`);
  }
  if (r.wideLarge !== undefined) {
    const large = r.wideLarge.railWidth;
    if (!(large > RAIL_PX + RAIL_SLACK && large <= RAIL_MAX_PX + RAIL_SLACK)) out.push(`${theme} wideLarge: the rail is ${large}px at 200% text, expected more than ${RAIL_PX + RAIL_SLACK} and at most ${RAIL_MAX_PX + RAIL_SLACK}: it should widen rather than break its labels (innerWidth ${r.wideLarge.width}, zoom ${r.wideLarge.zoom})`);
  }
  return out;
}
