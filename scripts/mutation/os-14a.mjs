// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for modules in the frame (OS-14a PR 1): the core's module call path and the files readers (shell-core), the
// module routes, the module screen and the host's ports (desktop), and the reader-field and daemon-call pins, over the
// compiled files and the lint rules.
//
//   npm run build && node scripts/mutation/os-14a.mjs "$PWD"
//
// Each mutant edits ONE file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs). Not part of
// the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const C = `${root}/packages/shell-core/dist`;
const A = `${root}/apps/desktop/dist/tsc`;
const F = {
  s: `${C}/src/daemon/axisModuleSend.js`,
  q: `${C}/src/daemon/axisRateBudget.js`,
  w: `${C}/src/workspaces/axisSnapshotLoader.js`,
  f: `${C}/src/daemon/axisFilesReplies.js`,
  r: `${A}/renderer/frame/routes.js`,
  m: `${A}/renderer/modules/ModuleScreen.js`,
  u: `${A}/renderer/modules/useModules.js`,
  d: `${root}/scripts/lint/daemon-call-rule.mjs`,
  q: `${A}/renderer/frame/Screens.js`,
  ms: `${root}/apps/desktop/renderer/modules/ModuleScreen.tsx`,
  us: `${root}/apps/desktop/renderer/modules/useModules.ts`,
  as: `${root}/apps/desktop/renderer/App.tsx`,
  x: `${root}/scripts/lint/reader-fields.mjs`,
};
F.sd = `${root}/packages/shell-sdk/dist/src/host.js`;
F.sr = `${root}/packages/shell-sdk/dist/src/reader.js`;
F.si = `${root}/packages/shell-sdk/dist/src/ids.js`;
const SDK = ["bounds", "call-signal", "context", "failure", "intents", "limits", "lifecycle", "reader", "registry"].map((n) => `${root}/packages/shell-sdk/dist/test/${n}.test.js`);
const T = {
  q: [`${C}/test/daemon/axisModuleSend.test.js`],
  w: [`${C}/test/workspaces/axisSnapshotLoader.test.js`],
  sd: SDK, sr: SDK, si: SDK,
  s: [`${C}/test/daemon/axisModuleSend.test.js`, `${A}/test/modules-frame.test.js`],
  f: [`${C}/test/daemon/axisModuleSend.test.js`],
  r: [`${A}/test/modules-frame.test.js`],
  m: [`${A}/test/modules-frame.test.js`],
  u: [`${A}/test/modules-frame.test.js`],
  d: ["test/packages/renderer-boundary.test.mjs"],
  q: [`${A}/test/modules-frame.test.js`],
  ms: [`${A}/test/modules-frame.test.js`],
  us: [`${A}/test/modules-frame.test.js`],
  as: [`${A}/test/modules-frame.test.js`],
  x: ["test/packages/renderer-boundary.test.mjs"],
};
const M = [
  ["s", "S1 a fourth files pair in the table", "'axis.files/1 list', 'axis.files/1 stat', 'axis.files/1 read',", "'axis.files/1 list', 'axis.files/1 stat', 'axis.files/1 read', 'axis.files/1 write',"],
  ["s", "S2 the manifest not intersected", " || !declared.has(pair))", ")"],
  ["s", "S3 the core table not checked", "if (!AXIS_MODULE_PAIRS.includes(pair) || ", "if ("],
  ["s", "S4 non-string pairs accepted", "if (typeof contract !== 'string' || typeof method !== 'string' || ", "if ("],
  ["s", "S6 an unknown error code passed on", "error instanceof AxisDaemonCallError && AXIS_ERROR_CODES.includes(error.code) ? error.code : 'E_INTERNAL'", "error instanceof AxisDaemonCallError ? error.code : String(error.message)"],
  ["f", "F1 the display name not cleaned", "displayName: cleanDisplayText(text(e.displayName, AXIS_FILES_DISPLAY_NAME), AXIS_FILES_DISPLAY_NAME),", "displayName: text(e.displayName, AXIS_FILES_DISPLAY_NAME),"],
  ["f", "F2 any name sent back", "name: nullable(e.name, v => match(v, SEGMENT)),", "name: nullable(e.name, v => text(v, 255)),"],
  ["f", "F3 duplicate names", "    if (new Set(names).size !== names.length) {", "    if (false) {"],
  ["f", "F4 text over the cap or complete without its digest", "if (utf8Bytes(body) > AXIS_FILES_TEXT_BYTES || complete !== (r.contentDigest !== undefined) || ", "if ("],
  ["f", "F5 the protected flag and its labels may disagree", "    if (flag !== rules.length > 0) {", "    if (false) {"],
  ["r", "R1 a module route with the wrong workspace form", "    if (entry.workspace !== (workspaceId !== undefined))", "    if (false)"],
  ["r", "R2 any workspace id", " && !AXIS_ID_PATTERN.test(workspaceId))", " && false)"],
  ["r", "R3 any segment", "    if (!SEGMENT.test(name) || !SEGMENT.test(suffix))", "    if (false)", "the route table's keys come from manifests whose ids and suffixes the registry already holds to the same lower-case form, so a segment outside it is never a key and the lookup refuses it; the check stands before the lookup"],
  ["m", "M1 a workspace not in the snapshot shown", "const workspaceGone = route.workspaceId !== undefined && !workspaces.has(route.workspaceId);", "const workspaceGone = false;"],
  ["m", "M2 a switched-off module shows its view", '    if (state === "disabled")', "    if (false)"],
  ["m", "M3 a non-component view rendered", '    if (typeof view !== "function")', "    if (view === undefined)"],
  ["u", "U1 a module switched off before OS-4", "export const moduleEnabled = (_moduleId) => true;", "export const moduleEnabled = (_moduleId) => false;"],
  ["u", "U2 one module's send used for another", "            const send = sends.get(moduleId);", "            const send = [...sends.values()][0];"],
  ["s", "E3 a mid-flight abort not forwarded", "signal.addEventListener('abort', onAbort, { once: true });", ";"],
  ["s", "E4 the abort listener never removed", "signal.removeEventListener('abort', onAbort);", ";"],
  ["f", "E5 stat: protected flag without its labels", "        protectedPath: readProtectedFlag(r),\n        ...(r.targetInside", "        protectedPath: bool(r.protectedPath),\n        ...(r.targetInside"],
  ["f", "E6 stat: any version", "        version: match(r.version, VERSION),\n        sensitive", "        version: text(r.version, 64),\n        sensitive"],
  ["ms", "E7 no error boundary (source)", "return <Boundary>{createElement(view", "return <>{createElement(view"],
  ["us", "E8 host never disposed (source)", "useEffect(() => () => host.dispose(), [host]);", "useEffect(() => () => {}, [host]);"],
  ["u", "E9 rail title not cleaned", "const titleOf = (title) => cleanDisplayText(title, 48);", "const titleOf = (title) => title;"],
  ["q", "E10 workspace set from project ids", "new Set((snapshot?.entries ?? []).map((e) => e.key))", "new Set((snapshot?.entries ?? []).flatMap((e) => [e.key, e.project.id]))"],
  ["q", "E11 a module route shown while the screen is loading or down", '(screen.kind === "ready" || screen.kind === "empty")', "true"],
  ["as", "E12 the hash listener ignores the module table (source)", "setRoute(routeOf(window.location.hash, modules.routes))", "setRoute(routeOf(window.location.hash))"],
  ["s", "P1 the caller's object is sent, not the checked one", "client.request('axis.files', 'read', { target: target(p.target), path: path(p.path, false) }, token)", "client.request('axis.files', 'read', params, token)"],
  ["s", "P2 absolute and backslash paths pass", " || v.startsWith('/') || v.includes('\\\\') || /^[A-Za-z]:/.test(v)) {", ") {"],
  ["s", "P3 dot segments pass", "s === '' || s === '.' || s === '..' || ", "s === '' || "],
  ["s", "P4 any cursor passes", "typeof p.cursor === 'string' && AXIS_FILES_CURSOR.test(p.cursor) ? p.cursor : refuse()", "p.cursor"],
  ["s", "P5 includeLocal of any type", "typeof p.includeLocal === 'boolean' ? p.includeLocal : refuse()", "p.includeLocal"],
  ["s", "P6 no in-flight cap", "        if (inFlight >= AXIS_MODULE_IN_FLIGHT || ", "        if (false || "],
  ["f", "P7 the read kind taken from the prototype", "    const kind = d !== undefined && 'value' in d ? d.value : undefined;", "    const kind = value?.kind;"],
  ["sr", "P8 a hyphen in a command suffix", '                if (typeof r.id !== "string" || !COMMAND_SUFFIX.test(r.id))', "                if (false)"],
  ["si", "P9 a hyphen in a module id", "export const MODULE_ID = /^axis\\.[a-z][a-z0-9]{0,30}$/;", "export const MODULE_ID = /^axis\\.[a-z][a-z0-9-]{0,30}$/;"],
  ["ms", "P10 the page does not follow the module (source)", "    const watch = host.onChange(follow);", "    const watch = { dispose: () => {} };"],
  ["ms", "P11 the module started for a workspace that is not open (source)", "    if (workspaceGone) return undefined;\n", ""],
  ["sd", "P12 no change signal when a module turns active", "        e.activeGen = gen;\n        this.changed();", "        e.activeGen = gen;"],
  ["d", "D1 a files write pair allowed", '  "axis.files list",\n', '  "axis.files list",\n  "axis.files write",\n'],
  ["x", "X1 any field passes text", 'export const READER_TEXT_FIELDS = Object.freeze(["baseRef", "branch", "createdAt", "displayName", "endedAt", "name", "path", "startedAt", "targetSummary", "text"]);', 'export const READER_TEXT_FIELDS = Object.freeze(["baseRef", "branch", "createdAt", "displayName", "endedAt", "name", "path", "startedAt", "targetSummary", "text", "version"]);'],
  // OS-3.2b PR B: a module's message budget, and its slot freed once on an abort.
  ["s", "S30 no module message budget", "if (inFlight >= AXIS_MODULE_IN_FLIGHT || !budget.has(1) || !shared.has(1)) {", "if (inFlight >= AXIS_MODULE_IN_FLIGHT || !shared.has(1)) {"],
  ["s", "S35 no shared message budget", "if (inFlight >= AXIS_MODULE_IN_FLIGHT || !budget.has(1) || !shared.has(1)) {", "if (inFlight >= AXIS_MODULE_IN_FLIGHT || !budget.has(1)) {"],
  ["s", "S36 a request spends nothing", "        budget.take(1);\n        shared.take(1);\n", ""],
  ["s", "S37 a cancel charges nothing", "                budget.charge(1);\n                shared.charge(1);\n", ""],
  ["s", "S38 a settled call charged a cancel", "            if (held) {\n                // Still waiting", "            if (true) {\n                // Still waiting"],
  ["s", "S34 the budget spent on a call the cap refuses", "        if (inFlight >= AXIS_MODULE_IN_FLIGHT || !budget.has(1) || !shared.has(1)) {\n            return { ok: false, code: 'E_BACKPRESSURE' };\n        }\n        budget.take(1);", "        budget.take(1);\n        if (inFlight >= AXIS_MODULE_IN_FLIGHT || !budget.has(0) || !shared.has(1)) {\n            return { ok: false, code: 'E_BACKPRESSURE' };\n        }"],
  ["s", "S31 the slot held after an abort", "            cancel.cancel();\n            release();\n", "            cancel.cancel();\n"],
  ["s", "S32 the slot freed twice", "            if (held) {\n                held = false;", "            if (true) {\n                held = false;"],
  ["s", "S33 the slot freed before the cancel ran", "            cancel.cancel();\n            release();\n", "            release();\n            cancel.cancel();\n"],
  ["u", "U10 each module its own shared budget", "methods.map((m) => `${c} ${m}`))), { shared }),", "methods.map((m) => `${c} ${m}`))), {}),"],
  ["q", "Q1 a step back credited", "        if (t > this.#last) {", "        if (t !== this.#last) {"],
  ["q", "Q2 a step back freezes the budget", "        this.#last = t; // a step back re-anchors: no credit for it", "        if (t > this.#last) this.#last = t;"],
  ["q", "Q3 a refill past the burst", "this.#tokens = Math.min(this.burst, this.#tokens + ((t - this.#last) * this.perSecond) / 1000);", "this.#tokens = this.#tokens + ((t - this.#last) * this.perSecond) / 1000;"],
  ["q", "Q4 fits with too few tokens", "        return this.#tokens >= n;", "        return this.#tokens >= 0;"],
  ["q", "Q5 a take spends nothing", "        this.#tokens -= n;\n", ""],
  ["q", "Q6 unbounded debt", "this.#tokens = Math.max(-this.burst, this.#tokens - n);", "this.#tokens = this.#tokens - n;"],
  ["q", "Q7 a cancel never charged", "this.#tokens = Math.max(-this.burst, this.#tokens - n);", "void n;"],
  ["w", "W1 the poll not paced", "            if (i > 0 && i % POLL_GROUP === 0) {\n                await this.pace(POLL_PAUSE_MS);\n            }\n            worktrees", "            worktrees"],
  ["u", "U9 no client is the daemon's unavailable", '{ ok: false, code: "unavailable" }) : send(contract, method, params, signal);', '{ ok: false, code: "E_UNAVAILABLE" }) : send(contract, method, params, signal);'],
];
runMutants({ root, files: F, tests: T, mutants: M });
