// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for home v0's shell-core part (OS-8 PR 1): the readers of the three home reads, the snapshot's isolated
// sections, the home model, and the daemon-call allow-list, over the compiled files of @axis/shell-core and the lint rule.
//
//   npm run build && node scripts/mutation/os-8-home.mjs "$PWD"
//
// Each mutant edits ONE file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs). Not part of
// the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/shell-core/dist`;
const F = {
  r: `${D}/src/daemon/axisDaemonReplies.js`,
  m: `${D}/src/home/axisHomeModel.js`,
  l: `${D}/src/workspaces/axisSnapshotLoader.js`,
  a: `${root}/scripts/lint/daemon-call-rule.mjs`,
};
const T = {
  r: [`${D}/test/daemon/axisHomeReplies.test.js`, `${D}/test/home/axisHomeModel.test.js`],
  m: [`${D}/test/home/axisHomeModel.test.js`],
  l: [`${D}/test/home/axisHomeModel.test.js`],
  a: ["test/packages/renderer-boundary.test.mjs"],
};
const M = [
  ["r", "H1 a worker of another project accepted", "        if (id(a.projectId) !== projectId) {\n            invalid();", "        if (false) {\n            invalid();"],
  ["r", "H2 a worker's name not cleaned", "name: cleanDisplayText(text(a.name, MAX_WORKER_NAME), MAX_WORKER_NAME),", "name: text(a.name, MAX_WORKER_NAME),"],
  ["r", "H3 any launch kind", "const LAUNCH_KINDS = ['composer', 'cli'];", "const LAUNCH_KINDS = ['composer', 'cli', 'plugin'];"],
  ["r", "H4 a composer time not checked as ISO", "createdAt: readIsoTime(r.createdAt),", "createdAt: text(r.createdAt, TIMESTAMP_MAX),"],
  ["r", "H5 an ended run's rules dropped", " || (awaitingApproval && !live)", ""],
  ["r", "H6 a count over the cap accepted", "if (n > ATTENTION_CAP || (capped && n !== ATTENTION_CAP)) {", "if (capped && n !== ATTENTION_CAP) {"],
  ["r", "H7 capped below the cap accepted", "if (n > ATTENTION_CAP || (capped && n !== ATTENTION_CAP)) {", "if (n > ATTENTION_CAP) {"],
  ["r", "H8 a summary of another project accepted", "    if (id(r.projectId) !== projectId) {\n        invalid();\n    }\n    const waiting", "    if (false) {\n        invalid();\n    }\n    const waiting"],
  ["m", "H9 capped shown as the number", "return count.capped ? `${ATTENTION_CAP}+` : String(count.n);", "return String(count.n);"],
  ["m", "H10 the local checkout not first", "[...own.filter(e => e.isLocalCheckout), ...own.filter(e => !e.isLocalCheckout)]", "own"],
  ["m", "H11 an unavailable summary shown as empty", "attention: summary === undefined || summary.state === 'unavailable' ? { state: 'unavailable' } :", "attention: summary === undefined || summary.state === 'unavailable' ? { state: 'ok', value: [] } :"],
  ["m", "H12 composer runs never said unavailable", "composerRunsUnavailable: snapshot.composerRuns.state === 'unavailable',", "composerRunsUnavailable: false,"],
  ["l", "H13 a failed section fails the whole snapshot", "        return UNAVAILABLE;", "        throw new Error('x');"],
  ["r", "H16 an impossible date accepted", "return !Number.isNaN(Date.parse(t)) && new Date(t).toISOString() === t ? t : invalid();", "return t;"],
  ["r", "H17 a composer launch's model not checked", "        match(c.modelId, MODEL_ID);\n", ""],
  ["r", "H18 a CLI launch with extra fields accepted", "match(record(value, ['kind', 'entryId'], ['kind', 'entryId']).entryId, CLI_ENTRY);", "match(record(value, ['kind', 'connection', 'modelId', 'mode', 'entryId'], ['kind', 'entryId']).entryId, CLI_ENTRY);"],
  ["r", "H19 listed agents need not add up", " || !(total.capped || (more ? listed < total.n : listed === total.n))", ""],
  ["l", "H20 a stale snapshot's home sections look current", "                composerRuns: UNAVAILABLE,\n", ""],
  ["a", "H14 a fourth home read allowed", '  "axis.runs list",\n', '  "axis.runs list",\n  "axis.runs start",\n'],
  ["a", "H15 a write allowed", '  "axis.worktrees status",\n', '  "axis.worktrees status",\n  "axis.worktrees create",\n'],
];
runMutants({ root, files: F, tests: T, mutants: M });
