// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-20 part 1 review 2: the evasions that review found (ambient declarations, the global object carried as a value,
// sloppy `this`, raw replies through readers, replies that skip the readers) refused on real files of the tree, and its
// benign cases allowed. Round-1 evasions are in renderer-boundary-evasions.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scanDaemonCalls } from "../../scripts/lint/daemon-call-rule.mjs";
import { scanPortReach, scanReaderFields, scanSinks } from "../../scripts/lint/renderer-rules.mjs";
import { CORE, mutate, read } from "./renderer-boundary-tree.mjs";

const APP = "apps/desktop/renderer/App.tsx";
const REPLIES = "packages/shell-core/src/daemon/axisDaemonReplies.ts";
const API = "packages/shell-core/src/daemon/axisDaemonApi.ts";
const either = (f, t) => [...scanPortReach(f, t), ...scanSinks(f, t)];

function refused(scan, file, cases) {
  for (const [line, pattern] of cases) {
    const found = scan(file, mutate(file, "", line));
    assert.ok(found.some((v) => pattern.test(v)), `${line}\n  -> ${found.join("; ") || "nothing"}`);
  }
}

test("M3: an ambient declaration shadows nothing, and one of a page name is refused", () => {
  refused(either, APP, [
    ["declare const axis: { connect(n: string): void }; export const n1 = () => axis.connect('n');", /the preload's axis global, bare/],
    ["declare const axis: { connect(n: string): void }; export const n1b = () => 0;", /an ambient declaration of axis/],
    ["declare global { var axis: { connect(n: string): void } } export const n2 = () => axis.connect('n');", /the preload's axis global, bare/],
    ["declare global { interface Window { axis: { connect(n: string): void } } }", /a type for the preload's axis global/],
    ["declare const fetch: any; export const n3 = () => fetch('https://e.example');", /fetch/],
    ["declare function eval(s: string): any; export const n4 = (s: string) => eval(s);", /eval used as a value/],
    ["declare const window: any; export const n4b = () => 0;", /an ambient declaration of window/],
    ["declare let location: any;", /an ambient declaration of location/],
    ["declare global { interface Window { ['axis']: any } } export const z4 = 1;", /a type for the preload's axis global/],
  ]);
});

test("review 3 M5: a type-only import binds nothing, in every spelling", () => {
  refused(either, APP, [
    ["import type { AxisProjectInfo as axis } from '@axis/shell-core'; export const t1 = () => (axis as any).connect('n');", /the preload's axis global, bare/],
    ["import { type AxisProjectInfo as axis } from '@axis/shell-core'; export const t2 = () => (axis as any).connect('n');", /the preload's axis global, bare/],
    ["import type axis from './x.js'; export const t3 = () => (axis as any).connect('n');", /the preload's axis global, bare/],
    ["import type * as axis from './x.js'; export const t4 = () => (axis as any).connect('n');", /the preload's axis global, bare/],
    ["import type { X as fetch } from './x.js'; export const t5 = (u: string) => (fetch as any)(u);", /fetch/],
    ["import type { X as window } from './x.js'; export const t6 = () => (window as any).axis;", /the preload's axis global$/],
    ["import type { X as parent } from './x.js'; export const t7 = (k: string) => (parent as any)[k];", /a computed key on the global object/],
  ]);
  // A runtime import binding is a real local: it shadows the page name.
  for (const line of ["import { identity as axis } from './identity.js'; export const ok1 = () => axis.connect('n');", "import { walk as parent } from './walk.js'; export const ok2 = (k: string) => parent[k];"]) assert.deepEqual(either(APP, mutate(APP, "", line)), [], line);
});

test("review 3 M6: a reply goes first into a reader R3 scans: declared here or imported by its own name from the daemon layer", () => {
  const calls = (f, t) => scanDaemonCalls(f, t, CORE, { requireReaders: true }).violations;
  refused(calls, API, [
    ["import { identity as readRaw } from '../view/identity.js'; export const m1 = async (c: any) => readRaw(await c.request('axis.projects', 'list', {}));", /does not go straight into a read\* reader/],
    ["let readLate: (x: any) => any; readLate = (x) => x; export const m2 = async (c: any) => readLate(await c.request('axis.projects', 'list', {}));", /does not go straight into a read\* reader/],
    ["export const m3 = async (c: any, readP = (x: any) => x) => readP(await c.request('axis.projects', 'list', {}));", /does not go straight into a read\* reader/],
    ["export const m4 = async (c: any) => readWorktrees({}, await c.request('axis.projects', 'list', {}) as any);", /does not go straight into a read\* reader/],
    ["import { readProjects as readRenamed } from './axisDaemonReplies.js'; export const m5 = async (c: any) => readRenamed(await c.request('axis.projects', 'list', {}));", /does not go straight into a read\* reader/],
    ["import { readThing } from '../view/things.js'; export const m6 = async (c: any) => readThing(await c.request('axis.projects', 'list', {}));", /does not go straight into a read\* reader/],
    ["export const m7 = async (c: any) => { function readInner(x: any) { return { x: id(x) }; } return readInner(await c.request('axis.projects', 'list', {})); };", /does not go straight into a read\* reader/],
  ]);
  for (const line of [
    "export const ok1 = async (c: any) => readProjects(await c.request('axis.projects', 'list', {}));",
    "export const ok2 = async (c: any) => readProjects?.(await c.request('axis.projects', 'list', {}));",
    "function readHere(x: unknown) { return { x: id(x) }; } export const ok3 = async (c: any) => readHere(await c.request('axis.projects', 'list', {}));",
    "const readArrow = (x: unknown) => ({ x: id(x) }); export const ok4 = async (c: any) => readArrow(await c.request('axis.projects', 'list', {}));",
  ]) assert.deepEqual(calls(API, mutate(API, "", line)), [], line);
});

test("S5: the global object used as anything but a member's object is refused, in every carrier", () => {
  refused(scanPortReach, APP, [
    ["export const n5 = () => (0, window as any).axis.connect('n');", /the global object used as a value/],
    ["export const n6 = (c: boolean) => ((c ? window : window) as any).axis.connect('n');", /the global object used as a value/],
    ["export const n7 = () => ((window || {}) as any).axis.connect('n');", /the global object used as a value/],
    ["export const n8 = () => ([window][0] as any).axis.connect('n');", /the global object used as a value/],
    ["export function n9(w: any = window) { return w.axis.connect('n'); }", /the global object used as a value/],
    ["export const n10 = () => { const { w = window as any } = {} as any; return w.axis.connect('n'); };", /the global object used as a value/],
    ["export const n11 = () => { const [w] = [window as any]; return w.axis.connect('n'); };", /the global object used as a value/],
    ["export const n12 = () => { const o = { w: window as any }; return o.w.axis.connect('n'); };", /the global object used as a value/],
    ["let w13: any; export const n13 = () => { w13 ||= window; return w13.axis.connect('n'); };", /the global object aliased/],
    ["let w13b: any; export const n13b = () => { w13b ??= globalThis; };", /the global object aliased/],
    ["const idf = <T,>(x: T): any => x; export const n15 = () => idf(window).axis.connect('n');", /the global object used as a value/],
    ["export const n26 = (d: Document) => (d.defaultView as any).axis.connect('n');", /the preload's axis global$/],
    ["export const n26b = (d: Document) => { const v = d.defaultView; return v; };", /the global object aliased/],
    ["export const n26c = (f: HTMLIFrameElement) => (f.contentWindow as any).axis;", /the preload's axis global$/],
    ["export const n27 = (e: UIEvent) => (e.view as any).axis.connect('n');", /the preload's axis global$/],
    ["export const n16 = () => (window as any)?.axis?.connect('n');", /the preload's axis global$/],
    ["export class N17 { static { axis.connect('n'); } }", /bare/],
    ["export const n18 = () => { { const axis = 1; void axis; } return axis.connect('n'); };", /bare/],
    ["function n19a() { if (Math.random()) { var axis = 1; } return axis; } export const n19 = () => axis.connect('n');", /bare/],
    ["export const n20 = () => { axis: for (;;) { break axis; } return axis.connect('n'); };", /bare/],
  ]);
  // The renderer's entry may hand window to installKeyboard and nothing else; no other file may pass it at all (review 3 N10).
  const MAIN = "apps/desktop/renderer/main.tsx";
  assert.match(read(MAIN), /installKeyboard\(window,/, "the entry hands window to the keyboard driver");
  assert.deepEqual(scanPortReach(MAIN, read(MAIN)), []);
  refused(scanPortReach, MAIN, [["export const k = (f: (w: Window) => void) => f(window);", /the global object used as a value/]]);
  refused(scanPortReach, "packages/ui/src/palette.ts", [["export const k = (f: (w: unknown) => void) => installKeyboard(window as any, f as any);", /the global object used as a value/]]);
  refused(scanPortReach, APP, [["export const k = (f: (w: Window) => void) => f(window);", /the global object used as a value/]]);
});

test("S6: this outside a method is refused (and the bundle is strict: apps/desktop/test/bundle.test.mjs)", () => {
  refused(scanPortReach, APP, [
    ["export const n14 = () => (function (this: any) { return this; })().axis.connect('n');", /this outside a method or class/],
    ["export function n14b(this: any) { return this; }", /this outside a method or class/],
    ["export const n14c = this;", /this outside a method or class/],
  ]);
  assert.deepEqual(scanPortReach(APP, mutate(APP, "", "export class C { x = this; m() { return this; } get g() { return this; } constructor() { const f = () => this; f(); } static { void this; } }")), []);
});

test("nits: destructured sendBeacon, Object.assign(location), meta refresh and new Audio are refused", () => {
  refused(either, APP, [
    ["export const n21 = (u: string) => { const { sendBeacon: sb } = navigator; return sb.call(navigator, u); };", /sendBeacon, destructured from a page object/],
    ["export const n21b = () => { const { href } = location; return href; };", /href, destructured from a page object/],
    ["export const n22 = (u: string) => Object.assign(location, { href: u });", /Object\.assign on the global object/],
    ["export const n23 = () => <meta httpEquiv=\"refresh\" content=\"0;url=https://e.example\" />;", /an http-equiv attribute/],
    ["export const n23b = () => <meta name=\"x\" />;", /a <meta> element/],
    ["export const n25 = (u: string) => new Audio(u);", /Audio/],
    ["export const n28 = (code: string) => setTimeout(code as any, 0);", /setTimeout with code as a string/],
  ]);
});

test("S7: review 2's benign cases are clean (scope-aware globals, typed data receivers)", () => {
  for (const line of [
    "export function walk(node: any, parent: any, k: string) { return parent[k]; }",
    "export const f = (frames: number[], i: number) => frames[i];",
    "export const h = (r: DOMRect) => { const top = r.top; return top; };",
    "export const s = (state: { action: string }, a: string) => { state.action = a; };",
    "type Cfg = { src: string }; export const t = (cfg: Cfg, p: string) => { cfg.src = p; };",
    "export const t2 = (p: string) => { const cfg = { src: '' }; cfg.src = p; return cfg; };",
    "export const v = () => { const [open, setOpen] = [false, (x: boolean) => x]; return setOpen(!open); };",
    "export const w = () => { window.location.hash = '#/projects'; };",
    "export const x = (e: KeyboardEvent) => { window.addEventListener('keydown', () => e); };",
    "export const z = (axis: 'x' | 'y') => axis;",
    "const labels = { message: 'axis.review' }; export const zz = labels.message;",
    "export const q = (msg: { postMessage: string }) => msg;",
    "export type Q = { onmessage: string; axis: number };",
    "export const r = (m: Map<string, number>, k: string) => m.get(k);",
    "export const ty = typeof window !== 'undefined' && window === window.top;",
    "export const vw = (p: { view: string }) => p.view;",
  ]) assert.deepEqual(either(APP, mutate(APP, "", line)), [], line);
  // `win` stays the global even as a parameter: the shell's name for a received window.
  refused(scanPortReach, "apps/desktop/renderer/frame/keyboard.ts", [["export const g = (win: Record<string, number>, k: string) => win[k];", /a computed key on the global object/]]);
  // Conservative, as the header says: an element or an untyped receiver is treated as an element.
  refused(scanSinks, APP, [
    ["export const u = (a: HTMLAnchorElement, b: Blob) => { a.href = URL.createObjectURL(b); };", /writes href from a value/],
    ["export const s2 = (state: any, a: string) => { state.action = a; };", /writes action from a value/],
    ["export const s3 = (el: { firstChild: any }, u: string) => { el.firstChild.src = u; };", /writes src from a value/],
  ]);
});

test("M4: a reader hands on only what it built, and every reply goes through a reader", () => {
  const at = (from, to) => scanReaderFields(REPLIES, mutate(REPLIES, from, to)).violations.join("\n");
  const P = "trusted: bool(p.trusted) };";
  assert.match(at(P, "trusted: bool(p.trusted), ...p };"), /a reader spreads a value it did not build/);
  assert.match(at(P, "trusted: bool(p.trusted), ...(p as object) };"), /a reader spreads a value it did not build/);
  const add = (fn) => scanReaderFields(REPLIES, mutate(REPLIES, "", fn)).violations.join("\n");
  assert.match(add("export function readW(reply: unknown) { const p = reply as any; if (!p) return invalid(); return p; }"), /a reader returns a value it did not build/);
  assert.match(add("export function readU(reply: any) { return [reply.message]; }"), /a reader returns a value it did not build/);
  assert.match(add("export function readV(reply: unknown) { const p = reply as any; const o: any = {}; o.message = p.message; return o; }"), /a reader writes a member/);
  assert.match(add("export const readY = (reply: unknown) => (reply as any).message;"), /a reader returns a value it did not build/);
  assert.equal(add("export function readOk(reply: unknown) { const r = record(reply, ['a'], ['a']); return r.a === 1 ? { a: true } : invalid(); }"), "", "a built conditional");
  // Replies: every .request reply straight into a read* reader, every core .call result into readReply.
  const calls = (f, t) => scanDaemonCalls(f, t, CORE, { requireReaders: true }).violations;
  refused(calls, API, [
    ["export const parseZ = (r: any) => r; export const z = async (c: any) => parseZ(await c.request('axis.projects', 'list', {}));", /does not go straight into a read\* reader/],
    ["export const z2 = async (c: any) => { const r = await c.request('axis.projects', 'list', {}); return readProjects(r); };", /does not go straight into a read\* reader/],
  ]);
  const core = (from, to) => calls(CORE, mutate(CORE, from, to)).join("\n");
  assert.match(core("whenSettled(call, onAnswer, onError);", "whenSettled(call, onError, onError);"), /a \.call reply that does not reach readReply/);
  assert.match(core("const reply = readReply(r);\n\t\t\t\tfinish(", "const reply = r as any;\n\t\t\t\tfinish("), /a \.call reply that does not reach readReply/);
  assert.match(core("const reply = readReply(r);\n\t\t\tsettle(", "const reply = r as any;\n\t\t\tsettle("), /a \.call reply that does not reach readReply/);
  assert.deepEqual(calls(CORE, mutate(CORE, "", "")), [], "the core as it is");
});
