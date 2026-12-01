// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the project actions in the renderer (OS-9): the client and its strict answer reader (shell-core), the one
// bridge, the open-then-act order, the row buttons, the daemon data reload, and the R1 bridge pin, over the compiled files.
//
//   npm run build && node scripts/mutation/os-9.mjs "$PWD"
//
// Each mutant edits ONE file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs). Not part of
// the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const C = `${root}/packages/shell-core/dist`;
const A = `${root}/apps/desktop/dist/tsc`;
const F = {
  c: `${C}/src/projects/axisOwnProjectActions.js`,
  b: `${A}/renderer/data/bridge.js`,
  p: `${A}/renderer/data/handoff.js`,
  u: `${A}/renderer/projects/useProjectActions.js`,
  s: `${A}/renderer/frame/Screens.js`,
  h: `${A}/renderer/home/HomeScreen.js`,
  d: `${A}/renderer/data/useDaemon.js`,
  r: `${root}/scripts/lint/renderer-rules.mjs`,
  a: `${root}/apps/desktop/renderer/App.tsx`,
};
const T = {
  c: [`${C}/test/projects/axisOwnProjectActions.test.js`],
  b: [`${A}/test/project-actions.test.js`],
  p: [`${A}/test/project-actions.test.js`],
  u: [`${A}/test/project-actions.test.js`],
  s: [`${A}/test/project-actions.test.js`],
  h: [`${A}/test/project-actions.test.js`],
  d: [`${A}/test/daemon-data.test.js`],
  r: ["test/packages/renderer-boundary.test.mjs", "test/packages/renderer-boundary-evasions.test.mjs"],
  a: ["test/packages/renderer-boundary.test.mjs"],
};
const M = [
  ["c", "C1 a second action sent while one waits", "        if (this.pending !== undefined) {", "        if (false) {"],
  ["c", "C2 open with an id not in the snapshot", " || known === undefined || !known.has(projectId))", ")"],
  ["c", "C3 an answer for another nonce settles", " && read.nonce === this.pending.nonce)", ")"],
  ["c", "C4 a late answer settles a newer request", "                if (this.pending?.nonce !== request.nonce) {", "                if (false) {", "a request's settle is reached only from its own timer (cleared when it settles) and from onAnswer, which already matches the pending nonce, so a settle for an older request never meets a newer one; the guard is a second line"],
  ["c", "C5 extra keys accepted", "        if (keys.length > 3 || keys.some(k => typeof k !== 'string' || !['nonce', 'outcome', 'projectId'].includes(k))) {", "        if (false) {"],
  ["c", "C6 a project id on any outcome", "            if (!WITH_PROJECT.includes(o) || ", "            if ("],
  ["c", "C7 an accessor's value read", "    return d !== undefined && 'value' in d ? d.value : undefined;", "    return value[key];"],
  ["c", "C8 a short nonce", "this.randomBytes(16)", "this.randomBytes(8)"],
  ["p", "B1 a connect answer taken as a project answer", "        if (name === PROJECT_RESULT_CHANNEL)", "            if (name === PROJECT_RESULT_CHANNEL || name === CONNECT_RESULT_CHANNEL)"],
  ["b", "B2 a window that cannot connect asks main", "    if (routes === undefined || projectAction === undefined) {", "    if (false) {"],
  ["b", "B4 a window that cannot connect answers other than unavailable", 'outcome: "unavailable" });', 'outcome: "opened" });'],
  ["p", "B3 any channel passes", "        if (name === PROJECT_RESULT_CHANNEL)", "        if (true)"],
  ["u", "U1 trust sent whatever open answered", '    if (opened.outcome !== "opened")', "    if (false)"],
  ["h", "H1 the row button live while busy or stale", "disabled: actions.busy || stale,", "disabled: false,"],
  ["h", "H2 the row button's ask inverted", 'project.trusted ? "Stop trusting" : "Trust to run…"', 'project.trusted ? "Trust to run…" : "Stop trusting"'],
  ["d", "D1 a throwing load stops the polling", "        catch {\n            snapshot = undefined;\n        }", "        catch (e) {\n            throw e;\n        }"],
  ["d", "D3 a reload after dispose loads", "        if (!live)\n            return;\n        if (loading) {", "        if (loading) {"],
  ["d", "D2 a reload during a load is dropped", "            again = true;\n", ""],
  ["c", "C9 a run after dispose is sent", "        if (this.disposed) {", "        if (false) {"],
  ["c", "C10 one bound for every action", "this.timeoutMs[action]", "this.timeoutMs.status"],
  ["c", "C11 a timeout claims nothing changed", "settle(Object.freeze({ outcome: 'no_answer' }))", "settle(Object.freeze({ outcome: 'unavailable' }))"],
  ["c", "C12 add's bound shorter than main's worst case", "    add: 14 * 60_000,", "    add: 12 * 60_000,"],
  ["c", "C13 main's not_available answer ignored", "own(value, 'error') === 'not_available' ? Object.freeze({ nonce, answer: Object.freeze({ outcome: 'unavailable' }) }) : undefined", "undefined"],
  ["u", "U2 open may name any id", "knownProjects(this.snapshot())", "{ has: () => true }"],
  ["u", "U3 no reload after an outcome", "        this.reload();", ""],
  ["u", "U4 a second click while one runs", "        if (this.running)\n", "        if (false)\n"],
  ["u", "U5 a failure leaves it stuck", '            outcome = "unavailable";', "            throw new Error(\"stuck\");"],
  ["u", "U6 the start keeps the last message", "        this.running = true;\n        this.text = undefined;", "        this.running = true;"],
  ["u", "U7 a route change keeps the message", "        if (this.route !== undefined && this.route !== route)\n            this.text = undefined;", ""],
  ["u", "U8 the title spoken again at each start", "    if (actions?.busy === true)\n", "    if (false)\n"],
  ["h", "H3 the row button sends the opposite action", 'const ask = project.trusted ? "untrust" : "trust";', 'const ask = project.trusted ? "trust" : "untrust";'],
  ["h", "H4 focus stays on the row button", "        focusAway();\n", ""],
  ["s", "S1 Add project live while busy", "    if (actions.busy)", "    if (false)"],
  ["r", "R2 a computed key on document allowed", 'flag(n, "a computed key on document, navigator, location or ownerDocument");', "void 0;"],
  ["a", "A1 another file imports the bridge", 'import { announcementOf, useProjectActions } from "./projects/useProjectActions.js";', 'import { announcementOf, useProjectActions } from "./projects/useProjectActions.js";\nimport "./data/bridge.js";'],
  ["r", "R1 a third port file", 'export const PORT_MODULES = Object.freeze(["apps/desktop/renderer/data/bridge.ts", "apps/desktop/renderer/data/handoff.ts"]);', 'export const PORT_MODULES = Object.freeze(["apps/desktop/renderer/data/bridge.ts", "apps/desktop/renderer/data/handoff.ts", "apps/desktop/renderer/App.tsx"]);'],
];
runMutants({ root, files: F, tests: T, mutants: M });
