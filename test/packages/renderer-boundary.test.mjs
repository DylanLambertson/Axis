// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-20 part 1: the own shell's renderer boundary pins (scripts/lint/daemon-call-rule.mjs, scripts/lint/renderer-rules.mjs)
// on the real renderer-side tree, plus a mutant of each evasion applied in memory to a real file, so every pin is shown to
// fail. The Code OSS overlay keeps its own run of the daemon-call rule (test/code-oss/renderer-daemon-client.test.mjs) until
// OS-22 retires it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOWED, scanDaemonCalls } from "../../scripts/lint/daemon-call-rule.mjs";
import { PORT_MODULES, READER_TEXT_FIELDS, readerTextFields, scanPortReach, scanSinks } from "../../scripts/lint/renderer-rules.mjs";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
/** Every renderer-side source root of the own shell (the preload and main are pinned by apps/desktop's own tests). */
const ROOTS = ["packages/shell-core/src", "packages/ui/src", "packages/shell-sdk/src", "packages/ui-editor/src", "apps/desktop/renderer"];
const CORE = "packages/shell-core/src/daemon/axisDaemonReconnect.ts";
const DAEMON_LAYER = "packages/shell-core/src/daemon/";
/** The tree had 59 renderer-side files when this pin was written; fewer than this means a root moved or the walk broke. */
const MIN_FILES = 50;
const MUST_SCAN = ["packages/shell-core/src/daemon/axisDaemonApi.ts", CORE, "packages/shell-core/src/daemon/axisDaemonReplies.ts", "apps/desktop/renderer/App.tsx", "apps/desktop/renderer/components/StateScreen.tsx", "packages/ui/src/palette.ts"];

/** The .ts and .tsx files under `roots` (relative to `base`); throws when a root is missing or the walk finds fewer than `min`. */
function collect(base, roots, min) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) out.push(relative(base, p).split(sep).join("/"));
    }
  };
  for (const r of roots) walk(join(base, r));
  if (out.length < min) throw new Error(`renderer boundary: scanned ${out.length} files under ${roots.join(", ")}, expected at least ${min}`);
  return out.sort();
}

const FILES = collect(REPO, ROOTS, MIN_FILES);
const read = (f) => readFileSync(join(REPO, f), "utf8");

/** The daemon-call verdict over `texts` (a map of file to source). */
function daemonCalls(texts) {
  const all = { violations: [], pairs: new Set(), passThroughs: [], outside: [] };
  for (const [f, text] of texts) {
    const r = scanDaemonCalls(f, text, CORE);
    all.violations.push(...r.violations);
    r.pairs.forEach((p) => all.pairs.add(p));
    all.passThroughs.push(...r.passThroughs.map((x) => `${f}: ${x}`));
    if (r.pairs.length > 0 && !f.startsWith(DAEMON_LAYER)) all.outside.push(`${f}: ${r.pairs.join(", ")}`);
  }
  return { ...all, pairs: [...all.pairs].sort() };
}
const tree = (over = {}) => new Map(FILES.map((f) => [f, over[f] ?? read(f)]));
const portReach = (texts) => [...texts].filter(([f]) => !PORT_MODULES.includes(f)).flatMap(([f, t]) => scanPortReach(f, t));
const sinks = (texts) => [...texts].flatMap(([f, t]) => scanSinks(f, t));
const readerFields = (texts) => [...new Set([...texts].filter(([f]) => f.startsWith(DAEMON_LAYER)).flatMap(([f, t]) => readerTextFields(f, t)))].sort();

/** A real file's source with `from` replaced once by `to` (or `to` appended when `from` is ""); refuses a no-op. */
function mutate(file, from, to) {
  const text = read(file);
  if (from === "") return { [file]: `${text}\n${to}\n` };
  assert.ok(text.includes(from), `${file} no longer contains ${from}: update the mutant`);
  return { [file]: text.replace(from, to) };
}

test("the walk scans the new renderer paths, and an empty or missing root fails loudly instead of passing", () => {
  assert.ok(FILES.length >= MIN_FILES, `${FILES.length} files`);
  for (const f of MUST_SCAN) assert.ok(FILES.includes(f), `${f} is scanned`);
  for (const root of ROOTS) assert.ok(FILES.some((f) => f.startsWith(`${root}/`)) || root === "packages/ui-editor/src" || root === "packages/shell-sdk/src", `${root} has sources`);
  const empty = mkdtempSync(join(tmpdir(), "axis-renderer-boundary-"));
  try {
    assert.throws(() => collect(empty, ["."], MIN_FILES), /scanned 0 files/);
    assert.throws(() => collect(empty, ["missing"], MIN_FILES), /ENOENT/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("daemon calls: literal allowed pairs only, all in use, only in the shell-core daemon layer; axis.audit only through the core's .call", () => {
  assert.deepEqual([...ALLOWED], ["axis.approvals pending", "axis.approvals resolve", "axis.audit status", "axis.cli-runs list", "axis.projects list", "axis.worktrees list", "axis.worktrees status"], "a new pair needs a review and this list");
  const r = daemonCalls(tree());
  assert.deepEqual(r.violations, []);
  assert.deepEqual(r.pairs, [...ALLOWED], "every allowed pair is in use");
  assert.deepEqual(r.outside, [], "no daemon call outside packages/shell-core/src/daemon/");
  assert.deepEqual(r.passThroughs, [`${CORE}: contract, method, params`], "the core's request() pass-through, and nothing else");
  assert.match(read("packages/shell-core/src/daemon/axisDaemonClient.ts"), /export type AxisReadContract = 'axis\.projects' \| 'axis\.worktrees' \| 'axis\.cli-runs' \| 'axis\.approvals';/, "request() cannot name axis.audit");
});

test("daemon-call mutants on real files are each refused", () => {
  const api = "packages/shell-core/src/daemon/axisDaemonApi.ts";
  const app = "apps/desktop/renderer/App.tsx";
  const cases = [
    ["a bracket access", mutate(api, "this.client.request('axis.projects'", "this.client['request']('axis.projects'"), (r) => r.violations.some((v) => /bracket access/.test(v))],
    ["an aliased request", mutate(api, "", "export const alias = (c: any) => { const r = c.request; return r('axis.projects', 'list', {}); };"), (r) => r.violations.some((v) => /used without being called directly/.test(v))],
    ["a destructured request", mutate(api, "", "export const d = ({ request }: any) => request('axis.projects', 'list', {});"), (r) => r.violations.some((v) => /destructured/.test(v))],
    ["a pair not on the list", mutate(api, "'axis.cli-runs', 'list'", "'axis.cli-runs', 'start'"), (r) => r.violations.some((v) => /axis\.cli-runs start is not on the allow-list/.test(v))],
    ["a computed method", mutate(api, "'axis.cli-runs', 'list'", "'axis.cli-runs', `li${'st'}`"), (r) => r.violations.some((v) => /non-literal/.test(v))],
    ["axis.audit outside the core", mutate(api, "", "export const a = (c: any) => c.call('axis.audit', 'status', {});"), (r) => r.violations.some((v) => /axis\.audit outside/.test(v))],
    ["an allowed call from a component", mutate(app, "", "export const leak = (c: any) => c.request('axis.projects', 'list', {});"), (r) => r.outside.length === 1 && /App\.tsx/.test(r.outside[0])],
  ];
  for (const [what, over, refused] of cases) assert.ok(refused(daemonCalls(tree(over))), what);
});

test("only PORT_MODULES reach the preload global or a message port (none yet); no electron, ipcRenderer or require", () => {
  assert.deepEqual([...PORT_MODULES], [], "the connect path adds exactly one module, with review");
  assert.deepEqual(portReach(tree()), []);
});

test("port mutants on real files are each refused: a second module opening the port, every spelling", () => {
  const app = "apps/desktop/renderer/App.tsx";
  const core = "packages/shell-core/src/daemon/axisDaemonClient.ts";
  const cases = [
    [app, "window.axis.connect('n');", /axis global$/],
    [app, "globalThis['axis'].connect('n');", /by bracket/],
    [app, "const { axis: bridge } = window; bridge.connect('n');", /destructured/],
    [app, "axis.connect('n');", /bare/],
    [core, "self.axis.terminalPort('n', 't');", /axis global$/],
    [core, "const c = new MessageChannel();", /new MessageChannel/],
    [app, "window.addEventListener('message', () => {});", /"message" listener/],
    [app, "window.onmessage = null;", /\.onmessage/],
    [app, "window.parent.postMessage('x', '*');", /\.postMessage/],
    [app, "const ev = 'mess' + 'age'; window.addEventListener(ev, () => {});", /computed event name/],
    [app, "import { ipcRenderer } from 'electron';", /imports electron/],
    [app, "const e = await import('electron');", /imports electron/],
    [core, "const fs = require('node:fs');", /require\(\)/],
  ];
  for (const [file, line, pattern] of cases) {
    const found = portReach(tree(mutate(file, "", line)));
    assert.equal(found.length >= 1, true, `${line}: refused`);
    assert.ok(found.some((v) => pattern.test(v)), `${line}: ${found.join("; ")}`);
  }
  // A local binding named axis, a keydown listener and a property named axis are not the preload.
  assert.deepEqual(portReach(tree(mutate(app, "", "export const n = (axis: number) => axis + 1; export const o = { axis: 1 }.axis; window.addEventListener('keydown', () => {});"))), []);
});

test("no HTML sink, no code from strings, and URL attributes on elements are plain literals", () => {
  assert.deepEqual(sinks(tree()), []);
});

test("sink mutants on real files are each refused; a component prop named like a URL attribute is not one", () => {
  const screen = "apps/desktop/renderer/components/StateScreen.tsx";
  const cases = [
    ["export const A = (p: any) => <p dangerouslySetInnerHTML={{ __html: p.x }} />;", /dangerouslySetInnerHTML/],
    ["export const B = (p: any) => <a href={p.url}>x</a>;", /href is not a plain string literal/],
    ["export const C = (p: any) => <img src={`${p.s}`} />;", /src is not a plain string literal/],
    ["export const D = (p: any) => <form action={p.a} />;", /action is not a plain string literal/],
    ["export const E = (p: any) => <iframe srcDoc={p.d} />;", /srcDoc is not a plain string literal/],
    ["export const F = (el: any, h: string) => { el.innerHTML = h; };", /writes innerHTML/],
    ["export const G = (el: any, h: string) => { el['outerHTML'] += h; };", /writes outerHTML/],
    ["export const H = (el: any, h: string) => el.insertAdjacentHTML('beforeend', h);", /insertAdjacentHTML/],
    ["export const I = (h: string) => document.write(h);", /document\.write/],
    ["export const J = (h: string) => eval(h);", /eval\(\)/],
    ["export const K = (h: string) => new Function(h);", /new Function/],
    ["export const L = () => setTimeout('alert(1)', 0);", /setTimeout with code as a string/],
    ["export const M = () => <a href=\"javascript:void 0\">x</a>;", /javascript: URL/],
    ["export const N = (r: any, h: string) => r.createContextualFragment(h);", /createContextualFragment/],
  ];
  for (const [line, pattern] of cases) {
    const found = sinks(tree(mutate(screen, "", line)));
    assert.ok(found.some((v) => pattern.test(v)), `${line}: ${found.join("; ")}`);
  }
  assert.deepEqual(sinks(tree(mutate(screen, "", "export const Ok = (p: any) => <><a href=\"./x\">x</a><EmptyState title=\"t\" body=\"b\" action={p.a} /></>; setTimeout(() => {}, 0);"))), []);
});

test("free text from the daemon: the reader fields read through text(), absolutePath() or cleanDisplayText() are exactly the pinned list", () => {
  assert.deepEqual([...READER_TEXT_FIELDS], ["baseRef", "branch", "createdAt", "endedAt", "name", "path", "startedAt", "targetSummary"], "user data and the approval summary; a new one needs a review");
  assert.deepEqual(readerFields(tree()), [...READER_TEXT_FIELDS]);
  const replies = "packages/shell-core/src/daemon/axisDaemonReplies.ts";
  const grown = readerFields(tree(mutate(replies, "trusted: bool(p.trusted) };", "trusted: bool(p.trusted), message: text(p.message, 200) };")));
  assert.ok(grown.includes("message"), "a new free-text field (a daemon message) is seen");
  const wrapped = readerFields(tree(mutate(replies, "trusted: bool(p.trusted) };", "trusted: bool(p.trusted), detail: nullable(p.detail, v => cleanDisplayText(text(v, 9), 9)) };")));
  assert.ok(wrapped.includes("detail"), "through nullable and an arrow too");
});
