// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-20 part 1: every evasion the renderer boundary rules know, applied in memory to a real file of the tree, must be
// refused with its own message; every negative must pass. There is one case for each part of each rule; what a
// rule does not catch is listed in its header instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scanDaemonCalls } from "../../scripts/lint/daemon-call-rule.mjs";
import { scanPortReach, scanReaderFields, scanSinks } from "../../scripts/lint/renderer-rules.mjs";
import { CORE, mutate } from "./renderer-boundary-tree.mjs";

const APP = "apps/desktop/renderer/App.tsx";
const CLIENT = "packages/shell-core/src/daemon/axisDaemonClient.ts";
const SCREEN = "apps/desktop/renderer/components/StateScreen.tsx";
const API = "packages/shell-core/src/daemon/axisDaemonApi.ts";
const REPLIES = "packages/shell-core/src/daemon/axisDaemonReplies.ts";

/** Each [line, pattern]: `line` appended to `file` must give a violation matching `pattern`. */
function refused(scan, file, cases) {
  for (const [line, pattern] of cases) {
    const found = scan(file, mutate(file, "", line));
    assert.ok(found.some((v) => pattern.test(v)), `${line}\n  -> ${found.join("; ") || "nothing"}`);
  }
}
/** Each line appended to `file` must give no violation. */
function allowed(scan, file, lines) {
  for (const line of lines) assert.deepEqual(scan(file, mutate(file, "", line)), [], line);
}

test("R1: the preload global in every spelling", () => {
  refused(scanPortReach, APP, [
    ["window.axis.connect('n');", /the preload's axis global$/],
    ["(window as any).axis.connect('n');", /the preload's axis global$/],
    ["(window).axis.connect('n');", /the preload's axis global$/],
    ["(window!).axis.connect('n');", /the preload's axis global$/],
    ["(window satisfies object as any).axis;", /the preload's axis global$/],
    ["(globalThis.window as any).axis.connect('n');", /the preload's axis global$/],
    ["(document.defaultView as any).axis.connect('n');", /the preload's axis global$/],
    ["globalThis['axis'].connect('n');", /the preload's axis global$/],
    ["(window as any)['ax' + 'is'];", /a computed key on the global object/],
    ["const k = 'axis'; (window as any)[k];", /a computed key on the global object/],
    ["((document as any)['default' + 'View'] as any).axis.projectAction('A'.repeat(22), 'untrust');", /a computed key on document, navigator, location or ownerDocument/],
    ["const k = 'defaultView'; (document as any)[k];", /a computed key on document, navigator, location or ownerDocument/],
    ["(navigator as any)['service' + 'Worker'];", /a computed key on document, navigator, location or ownerDocument/],
    ["(location as any)[String('href')];", /a computed key on document, navigator, location or ownerDocument/],
    ["declare const el: HTMLElement; (el.ownerDocument as any)['default' + 'View'];", /a computed key on document, navigator, location or ownerDocument/],
    ["Reflect.get(window, 'axis');", /Reflect\.get on the global object/],
    ["Reflect.ownKeys(globalThis);", /Reflect\.ownKeys on the global object/],
    ["Object.getOwnPropertyDescriptor(window, 'axis');", /Object\.getOwnPropertyDescriptor on the global object/],
    ["Object.keys(self);", /Object\.keys on the global object/],
    ["const { axis: bridge } = window as any;", /the global object destructured/],
    ["const w = window; (w as any).axis;", /the global object aliased/],
    ["let g: any; g = globalThis;", /the global object aliased/],
    ["axis.connect('n');", /the preload's axis global, bare/],
    ["function chart() { const axis = 1; return axis; }\naxis.connect('n');", /the preload's axis global, bare/],
    ["top.axis; parent.axis; frames.axis;", /the preload's axis global$/],
  ]);
  refused(scanPortReach, "apps/desktop/renderer/frame/keyboard.ts", [["export const k = (win: any) => win.axis;", /the preload's axis global$/]]);
});

test("R1: message ports, workers and electron in every spelling", () => {
  refused(scanPortReach, APP, [
    ["window.addEventListener('message', () => {});", /a "message" listener/],
    ["addEventListener('message', (e: any) => e.ports);", /a "message" listener/],
    ["self.addEventListener('messageerror', () => {});", /a "messageerror" listener/],
    ["window['addEventListener']('message', () => {});", /a "message" listener/],
    ["window.addEventListener.call(window, 'message', () => {});", /addEventListener through call/],
    ["window.addEventListener.apply(window, ['message', () => {}]);", /addEventListener through apply/],
    ["const add = window.addEventListener.bind(window);", /addEventListener through bind/],
    ["const add = window.addEventListener;", /addEventListener taken as a value/],
    ["const { addEventListener: add } = window;", /addEventListener, destructured/],
    ["const ev = 'mess' + 'age'; window.addEventListener(ev, () => {});", /computed event name/],
    ["window.onmessage = null;", /onmessage/],
    ["onmessage = (e: any) => e;", /onmessage, bare/],
    ["(window as any)['onmessage'] = null;", /onmessage/],
    ["window.parent.postMessage('x', '*');", /postMessage/],
    ["window['postMessage']('x', '*');", /postMessage/],
    ["postMessage('x', '*');", /postMessage, bare/],
    ["const { postMessage: pm } = window;", /postMessage, destructured/],
    ["const c = new MessageChannel();", /new MessageChannel/],
    ["const b = new BroadcastChannel('x');", /new BroadcastChannel/],
    ["new Worker('./w.js');", /new Worker/],
    ["new SharedWorker('./w.js');", /new SharedWorker/],
    ["new window.Worker('./w.js');", /new Worker/],
    ["navigator.serviceWorker.register('./s.js');", /navigator\.serviceWorker/],
    ["import { ipcRenderer } from 'electron';", /imports electron/],
    ["export { shell } from 'electron';", /imports electron/],
    ["import e = require('electron');", /import = require/],
    ["const e = await import('electron');", /imports electron/],
    ["const m = (globalThis as any).module.require('fs');", /require\(\)/],
  ]);
  refused(scanPortReach, CLIENT, [["const fs = require('node:fs');", /require\(\)/], ["self.axis.terminalPort('n', 't');", /the preload's axis global$/]]);
});

test("R1: @axis/protocol is imported for types only", () => {
  refused(scanPortReach, APP, [
    ["import { GIT_COMMIT_REASONS } from '@axis/protocol';", /a runtime import of @axis\/protocol/],
    ["import '@axis/protocol';", /a runtime import of @axis\/protocol/],
    ["import { type A, B } from '@axis/protocol';", /a runtime import of @axis\/protocol/],
    ["export { B } from '@axis/protocol';", /a runtime import of @axis\/protocol/],
    ["const p = await import('@axis/protocol');", /a runtime import of @axis\/protocol/],
  ]);
  allowed(scanPortReach, APP, ["import type { A } from '@axis/protocol';", "import { type A, type B } from '@axis/protocol';", "export type { A } from '@axis/protocol';"]);
});

test("R4: no network, no navigation, no frames from the renderer", () => {
  refused(scanPortReach, APP, [
    ["fetch('https://x');", /fetch/],
    ["window.fetch('https://x');", /fetch/],
    ["new XMLHttpRequest();", /XMLHttpRequest/],
    ["new WebSocket('ws://x');", /WebSocket/],
    ["new EventSource('/e');", /EventSource/],
    ["new (globalThis as any).WebTransport('https://x');", /WebTransport/],
    ["new RTCPeerConnection();", /RTCPeerConnection/],
    ["navigator.sendBeacon('/b', '');", /sendBeacon/],
    ["importScripts('x');", /importScripts/],
    ["window.open('https://x');", /open\(\)/],
    ["open('https://x');", /open\(\)/],
    ["location.href = 'https://x';", /a navigation/],
    ["(window as any).location = 'https://x';", /a navigation/],
    ["document.location.href = 'https://x';", /a navigation/],
    ["location.assign('https://x');", /location\.assign\(\)/],
    ["location.replace('https://x');", /location\.replace\(\)/],
    ["import x from 'https://cdn.example/x.js';", /an import with a URL scheme/],
    ["const m = await import('https://x');", /a dynamic import/],
    ["const k = './x.js'; const m = await import(k);", /a dynamic import/],
    ["export const F = () => <iframe />;", /a <iframe> element/],
    ["export const F = () => <webview />;", /a <webview> element/],
    ["export const F = () => <object />;", /a <object> element/],
    ["export const F = () => <embed />;", /a <embed> element/],
    ["export const F = () => <script />;", /a <script> element/],
    ["export const F = () => <link rel=\"stylesheet\" href=\"./x.css\" />;", /a <link> element/],
    ["export const F = () => <svg:script />;", /a <svg:script> element/],
    ["document.createElement('iframe');", /createElement\("iframe"\)/],
    ["const t = 'iframe'; document.createElement(t);", /document\.createElement with a computed tag/],
  ]);
  allowed(scanPortReach, APP, [
    "location.hash = '#/home';",
    "const m = await import('./x.js'); const u = await import('@axis/ui');",
    "export const n = (axis: number) => axis + 1; export const o = { axis: 1 }.axis;",
    "window.addEventListener('keydown', () => {});",
    "const open = (x: number) => x; open(1); const fetch = () => 1; fetch();",
    "export const F = () => <Frame />;",
    "import { createElement } from 'react'; createElement(Frame, null);",
    "export const r = Object.prototype.hasOwnProperty.call({}, 'k');",
  ]);
});

test("daemon calls: each evasion refused, a benign .call allowed", () => {
  const calls = (f, t) => {
    const r = scanDaemonCalls(f, t, CORE);
    return [...r.violations, ...(f.startsWith("packages/shell-core/src/daemon/") ? [] : r.pairs.map((p) => `outside the daemon layer: ${p}`))];
  };
  refused(calls, API, [
    ["export const b = (c: any) => c['request']('axis.projects', 'list', {});", /bracket access/],
    ["export const alias = (c: any) => { const r = c.request; return r('axis.projects', 'list', {}); };", /used without being called directly/],
    ["export const d = ({ request }: any) => request('axis.projects', 'list', {});", /destructured/],
    ["export const p = (c: any) => c.request('axis.cli-runs', 'start', {});", /axis\.cli-runs start is not on the allow-list/],
    ["export const m = (c: any) => c.request('axis.cli-runs', `li${'st'}`, {});", /non-literal/],
    ["export const a = (c: any) => c.call('axis.audit', 'status', {});", /axis\.audit outside/],
    ["export const t = (c: any, k: string) => c.call(`axis.${k}`, 'start', {});", /contract built from an axis\. literal/],
    ["export const s = (c: any, k: string) => c.call('axis.' + k, 'start', {});", /contract built from an axis\. literal/],
    ["export const x = (c: any) => c.request('axis.projects', 'list', {}", /does not parse/],
  ]);
  refused(calls, APP, [["export const leak = (c: any) => c.request('axis.projects', 'list', {});", /outside the daemon layer: axis\.projects list/]]);
  allowed(calls, API, ["export const own = (x: object) => Object.prototype.hasOwnProperty.call(x, 'k');"]);
});

test("R2: HTML sinks and code from strings in every spelling", () => {
  refused(scanSinks, SCREEN, [
    ["export const A = (p: any) => <p dangerouslySetInnerHTML={{ __html: p.x }} />;", /dangerouslySetInnerHTML/],
    ["export const A2 = (p: any) => ({ dangerouslySetInnerHTML: p.x });", /an object key dangerouslySetInnerHTML/],
    ["export const F = (el: any, h: string) => { el.innerHTML = h; };", /writes innerHTML/],
    ["export const G = (el: any, h: string) => { el['outerHTML'] += h; };", /writes outerHTML/],
    ["export const G2 = (el: any, h: string) => { (el as any).srcdoc = h; };", /writes srcdoc/],
    ["export const O = (el: any, h: string) => Object.assign(el, { innerHTML: h });", /an object key innerHTML/],
    ["export const H = (el: any, h: string) => el.insertAdjacentHTML('beforeend', h);", /insertAdjacentHTML/],
    ["export const H2 = (el: any, h: string) => el.setHTMLUnsafe(h);", /setHTMLUnsafe/],
    ["export const H3 = (h: string) => (Document as any).parseHTMLUnsafe(h);", /parseHTMLUnsafe/],
    ["export const H4 = (h: string) => document.execCommand('insertHTML', false, h);", /execCommand/],
    ["export const H5 = (h: string) => new DOMParser().parseFromString(h, 'text/html');", /parseFromString/],
    ["export const N = (r: any, h: string) => r.createContextualFragment(h);", /createContextualFragment/],
    ["export const I = (h: string) => document.write(h);", /document\.write\(\)/],
    ["export const I2 = (h: string) => document.writeln(h);", /document\.writeln\(\)/],
    ["export const J = (h: string) => eval(h);", /eval used as a value/],
    ["export const J2 = (h: string) => (0, eval)(h);", /eval used as a value/],
    ["export const J3 = (h: string) => (window as any).eval(h);", /eval read from the global object/],
    ["export const K = (h: string) => new Function(h);", /Function used as a value/],
    ["export const K2 = (h: string) => Function(h);", /Function used as a value/],
    ["export const K3 = () => Function`alert(1)`;", /Function used as a value/],
    ["export const K4 = (h: string) => Function.call(null, h);", /Function used as a value/],
    ["export const K5 = (h: string) => (() => 0).constructor(h);", /a \.constructor\(\) call/],
    ["export const L = () => setTimeout('alert(1)', 0);", /setTimeout with code as a string/],
    ["export const L2 = (s: string) => setInterval(`${s}`, 0);", /setInterval with code as a string/],
  ]);
});

test("R2: URL and handler attributes and props in every spelling", () => {
  refused(scanSinks, SCREEN, [
    ["export const B = (p: any) => <a href={p.url}>x</a>;", /href is not a plain string literal/],
    ["export const C = (p: any) => <img src={`${p.s}`} />;", /src is not a plain string literal/],
    ["export const C2 = (p: any) => <img srcSet={p.s} />;", /srcSet is not a plain string literal/],
    ["export const D = (p: any) => <form action={p.a} />;", /action is not a plain string literal/],
    ["export const D2 = (p: any) => <button formAction={p.a} />;", /formAction is not a plain string literal/],
    ["export const E = (p: any) => <iframe srcDoc={p.d} />;", /srcDoc is not a plain string literal/],
    ["export const E2 = (p: any) => <video poster={p.d} />;", /poster is not a plain string literal/],
    ["export const E3 = (p: any) => <object data={p.d} />;", /data is not a plain string literal/],
    ["export const E4 = (p: any) => <use xlinkHref={p.d} />;", /xlinkHref is not a plain string literal/],
    ["export const E5 = (p: any) => <use xlink:href={p.d} />;", /xlink:href is not a plain string literal/],
    ["export const E6 = (p: any) => <svg:a href={p.u} />;", /href is not a plain string literal/],
    ["export const E7 = (x: any, p: any) => <x.a href={p.u} />;", /href is not a plain string literal/],
    ["export const S = (p: any) => <a {...p}>x</a>;", /props spread on <a>/],
    ["export const P = (u: string) => createElement('a', { href: u });", /href on <a> is not a plain string literal/],
    ["export const P2 = (u: string) => React.createElement('img', { src: u });", /src on <img> is not a plain string literal/],
    ["export const P3 = (p: any) => createElement('a', { ...p });", /props spread on <a>/],
    ["export const P4 = (p: any) => createElement('a', p);", /props for <a> that are not an object literal/],
    ["export const P5 = () => createElement('a', { onClick: 'x()' });", /onClick on <a> is a string/],
    ["export const Q = () => <button onClick=\"x()\" />;", /onClick is a string/],
    ["export const R = (el: any, u: string) => el.setAttribute('href', u);", /setAttribute\("href"\)/],
    ["export const R2 = (el: any, u: string) => el.setAttribute('onclick', u);", /setAttribute\("onclick"\)/],
    ["export const R3 = (el: any, k: string, u: string) => el.setAttribute(k, u);", /setAttribute with a computed name/],
    ["export const R4 = (el: any, u: string) => el.setAttributeNS(null, 'xlink:href', u);", /setAttributeNS\("xlink:href"\)/],
    ["export const T = (el: any, u: string) => { el.src = u; };", /writes src from a value that is not a string literal/],
    ["export const T2 = (el: any, u: string) => { el['href'] = u; };", /writes href from a value/],
    ["export const M = () => <a href=\"javascript:void 0\">x</a>;", /a javascript: URL/],
    ["export const M2 = () => <a href=\"&#106;avascript:void 0\">x</a>;", /a javascript: URL/],
    ["export const M3 = () => <a href=\"java&Tab;script:void 0\">x</a>;", /a javascript: URL/],
    ["export const M4 = () => <a href=\"&#x4A;AVASCRIPT:void 0\">x</a>;", /a javascript: URL/],
    ["export const M5 = (el: any) => { el.href = 'java\\tscript:x'; };", /a javascript: URL/],
    ["export const M6 = () => ' \\u0001vbscript:x';", /a javascript: URL/],
    ["export const M7 = () => <p>javascript:x</p>;", /a javascript: URL/],
    ["export const M8 = (s: string) => `javascript:${s}`;", /a javascript: URL/],
  ]);
  allowed(scanSinks, SCREEN, [
    "export const Ok = (p: any) => <><a href=\"./x\">x</a><EmptyState title=\"t\" body=\"b\" action={p.a} /></>;",
    "export const Ok2 = () => setTimeout(() => {}, 0);",
    "export const Ok3 = (el: any) => el.setAttribute('aria-label', 'x');",
    "export const Ok4 = (p: any) => createElement(EmptyState, { action: p.a, ...p });",
    "export const Ok5 = (el: any) => { el.src = './x.png'; };",
    "export const Ok6 = (p: any) => <EmptyState {...p} />;",
    "export const Ok7 = () => <button onClick={() => {}}>x</button>;",
  ]);
});

test("R3: a raw daemon value in a reader field is refused, free text is counted, closed and checked values pass", () => {
  const fields = (f, t) => {
    const r = scanReaderFields(f, t);
    return [...r.violations, ...r.text.map((x) => `text ${x}`), ...r.checked.map((x) => `checked ${x}`)];
  };
  const at = (from, to) => scanReaderFields(REPLIES, mutate(REPLIES, from, to));
  const P = "trusted: bool(p.trusted) };";
  assert.match(at(P, "trusted: bool(p.trusted), message: p.message as string };").violations.join("\n"), /reader field message passes a raw value on/);
  assert.match(at(P, "trusted: bool(p.trusted), message: String(p.message) };").violations.join("\n"), /reader field message passes a raw value on/);
  assert.match(at(P, "trusted: bool(p.trusted), message: `${p.message}` };").violations.join("\n"), /reader field message passes a raw value on/);
  assert.match(at(P, "trusted: bool(p.trusted), [p.k as string]: 1 };").violations.join("\n"), /computed name/);
  assert.match(at(P, "trusted: bool(p.trusted), get message() { return 1; } };").violations.join("\n"), /method or accessor/);
  assert.ok(at(P, "trusted: bool(p.trusted), message: text(p.message, 200) };").text.includes("message"), "a new free-text field is counted");
  assert.ok(at(P, "trusted: bool(p.trusted), detail: nullable(p.detail, v => cleanDisplayText(text(v, 9), 9)) };").text.includes("detail"), "through nullable and an arrow too");
  assert.ok(at(P, "trusted: bool(p.trusted), extra: typeof p.x === 'string' ? p.x : invalid() };").checked.includes("extra"), "a new checked field is counted");
  const nested = at(P, "trusted: bool(p.trusted), items: array(p.items, 9).map((i: any) => ({ label: text(i, 9) })) };");
  assert.ok(nested.text.includes("label") && !nested.text.includes("items"), `a nested object's text field counts alone, not its container: ${nested.text}`);
  const clean = at(P, "trusted: bool(p.trusted), kind: oneOf(p.k, ['a'] as const), n: count(p.n), other: id(p.o), flag: true };");
  assert.deepEqual(clean.violations, []);
  assert.ok(!clean.text.includes("kind") && !clean.checked.includes("kind"), "a closed reader is neither text nor checked");
  assert.deepEqual(fields(REPLIES, mutate(REPLIES, "", "export function readX(v: unknown) { const r = v as any; return { x: r.x }; }")).filter((s) => /readX|reader field x/.test(s)).length, 1);
});
