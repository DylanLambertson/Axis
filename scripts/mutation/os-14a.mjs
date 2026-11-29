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
  f: `${C}/src/daemon/axisFilesReplies.js`,
  r: `${A}/renderer/frame/routes.js`,
  m: `${A}/renderer/modules/ModuleScreen.js`,
  u: `${A}/renderer/modules/useModules.js`,
  d: `${root}/scripts/lint/daemon-call-rule.mjs`,
  x: `${root}/scripts/lint/reader-fields.mjs`,
};
const T = {
  s: [`${C}/test/daemon/axisModuleSend.test.js`, `${A}/test/modules-frame.test.js`],
  f: [`${C}/test/daemon/axisModuleSend.test.js`],
  r: [`${A}/test/modules-frame.test.js`],
  m: [`${A}/test/modules-frame.test.js`],
  u: [`${A}/test/modules-frame.test.js`],
  d: ["test/packages/renderer-boundary.test.mjs"],
  x: ["test/packages/renderer-boundary.test.mjs"],
};
const M = [
  ["s", "S1 a fourth files pair in the table", "'axis.files/1 list', 'axis.files/1 stat', 'axis.files/1 read',", "'axis.files/1 list', 'axis.files/1 stat', 'axis.files/1 read', 'axis.files/1 write',"],
  ["s", "S2 the manifest not intersected", " || !declared.has(pair))", ")"],
  ["s", "S3 the core table not checked", "if (!AXIS_MODULE_PAIRS.includes(pair) || ", "if ("],
  ["s", "S4 non-string pairs accepted", "if (typeof contract !== 'string' || typeof method !== 'string' || ", "if ("],
  ["s", "S5 reveal accepted on read", "        case 'axis.files/1 read':\n            if (!keysWithin(params, ['target', 'path'])) {", "        case 'axis.files/1 read':\n            if (!keysWithin(params, ['target', 'path', 'reveal'])) {"],
  ["s", "S6 an unknown error code passed on", "error instanceof AxisDaemonCallError && AXIS_ERROR_CODES.includes(error.code) ? error.code : 'E_INTERNAL'", "error instanceof AxisDaemonCallError ? error.code : String(error.message)"],
  ["f", "F1 the display name not cleaned", "displayName: cleanDisplayText(text(e.displayName, AXIS_FILES_DISPLAY_NAME), AXIS_FILES_DISPLAY_NAME),", "displayName: text(e.displayName, AXIS_FILES_DISPLAY_NAME),"],
  ["f", "F2 any name sent back", "name: nullable(e.name, v => match(v, SEGMENT)),", "name: nullable(e.name, v => text(v, 255)),"],
  ["f", "F3 duplicate names", "    if (new Set(names).size !== names.length) {", "    if (false) {"],
  ["f", "F4 text over the cap or complete without its digest", "if (utf8Bytes(body) > AXIS_FILES_TEXT_BYTES || complete !== (r.contentDigest !== undefined) || ", "if ("],
  ["f", "F5 the protected flag and its labels may disagree", "    if (flag !== rules.length > 0) {", "    if (false) {"],
  ["r", "R1 a module route with the wrong workspace form", "    if (entry.workspace !== (workspaceId !== undefined))", "    if (false)"],
  ["r", "R2 any workspace id", " && !AXIS_ID_PATTERN.test(workspaceId))", " && false)"],
  ["r", "R3 any segment", "    if (!SEGMENT.test(name) || !SEGMENT.test(suffix))", "    if (false)", "the route table's keys come from manifests whose ids and suffixes the registry already holds to the same lower-case form, so a segment outside it is never a key and the lookup refuses it; the check stands before the lookup"],
  ["m", "M1 a workspace not in the snapshot shown", "    if (route.workspaceId !== undefined && !workspaces.has(route.workspaceId))", "    if (false)"],
  ["m", "M2 a switched-off module shows its view", '    if (state === "disabled")', "    if (false)"],
  ["m", "M3 a non-component view rendered", '    if (typeof view !== "function")', "    if (view === undefined)"],
  ["u", "U1 a module switched off before OS-4", "export const moduleEnabled = (_moduleId) => true;", "export const moduleEnabled = (_moduleId) => false;"],
  ["u", "U2 one module's send used for another", "            const send = sends.get(moduleId);", "            const send = [...sends.values()][0];"],
  ["d", "D1 a files write pair allowed", '  "axis.files list",\n', '  "axis.files list",\n  "axis.files write",\n'],
  ["x", "X1 any field passes text", 'export const READER_TEXT_FIELDS = Object.freeze(["baseRef", "branch", "createdAt", "displayName", "endedAt", "name", "path", "startedAt", "targetSummary", "text"]);', 'export const READER_TEXT_FIELDS = Object.freeze(["baseRef", "branch", "createdAt", "displayName", "endedAt", "name", "path", "startedAt", "targetSummary", "text", "version"]);'],
];
runMutants({ root, files: F, tests: T, mutants: M });
