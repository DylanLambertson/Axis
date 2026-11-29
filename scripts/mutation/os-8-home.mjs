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
  c: `${D}/src/daemon/axisDaemonReconnect.js`,
  f: `${D}/src/testing/axisFakeDaemon.js`,
};
const T = {
  r: [`${D}/test/daemon/axisHomeReplies.test.js`, `${D}/test/home/axisHomeModel.test.js`],
  m: [`${D}/test/home/axisHomeModel.test.js`],
  l: [`${D}/test/home/axisHomeModel.test.js`, `${D}/test/workspaces/axisSnapshotLoader.test.js`],
  a: ["test/packages/renderer-boundary.test.mjs", "test/packages/renderer-boundary-evasions.test.mjs", "test/code-oss/renderer-daemon-client.test.mjs"],
  c: [`${D}/test/daemon/axisDaemonReconnect.test.js`, `${D}/test/testing/axisFakeDaemon.test.js`, `${D}/test/home/axisHomeModel.test.js`],
  f: [`${D}/test/testing/axisFakeDaemon.test.js`],
};
const M = [
  ["r", "H1 a worker of another project accepted", "        if (id(a.projectId) !== projectId) {\n            invalid();", "        if (false) {\n            invalid();"],
  ["r", "H2 a worker's name not cleaned", "name: cleanDisplayText(name, MAX_WORKER_NAME),", "name,"],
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
  // The fold of the independent review (the reviewer's own mutants and one per fix).
  ["c", "H21 the home contracts not agreed at connect", "'axis.agents', 'axis.runs', 'axis.attention', 'axis.audit'", "'axis.audit'"],
  ["f", "H22 the fake does not check what was agreed", "            if (!this.agreed.has(contract)) {", "            if (false) {"],
  ["l", "H23 a cancelled section counted as unavailable", "        if (error instanceof AxisDaemonCallError && error.code === 'E_CANCELLED') {\n            throw error;\n        }", ""],
  ["m", "H24 a stale snapshot not said", "stale: snapshot.staleError !== undefined,", "stale: false,"],
  ["m", "H25 truncated projects not said", "truncatedProjects: snapshot.truncatedProjects,", "truncatedProjects: false,"],
  ["m", "H26 rows keyed by run id only", "key: `composer:${run.runId}`, runId: run.runId, kind: 'composer', kindText, statusText: localize(", "key: run.runId, runId: run.runId, kind: 'composer', kindText, statusText: localize("],
  ["r", "H27 an invisible worker name accepted", "if (name.length === 0 || name !== name.trim() || NAME_SPACES.test(name)) {", "if (name.length === 0) {"],
  ["r", "H28 a provider id not checked", "nullable(r.providerId, v => match(v, PROVIDER_ID));", ""],
  ["r", "H29 usage not checked", "            count(u.inputTokens);\n", ""],
  ["r", "R1 composer runs: duplicate run ids accepted", "    noDuplicates(runs.map(r => r.runId));\n    return runs;", "    return runs;"],
  ["r", "R2 attention: a listed agent with n = 0 accepted", "if (n < 1 || n > ATTENTION_CAP) {", "if (n > ATTENTION_CAP) {"],
  ["r", "R3 attention: byAgent cap 64 -> 65", "const byAgent = array(waiting.byAgent, MAX_ATTENTION_AGENTS)", "const byAgent = array(waiting.byAgent, MAX_ATTENTION_AGENTS + 1)"],
  ["r", "R4 workers: createdAt not checked", "        readIsoTime(a.createdAt);\n", ""],
  ["r", "R5 composer launch: mode not checked", "        oneOf(c.mode, COMPOSER_MODES);\n", ""],
  ["r", "R6 composer launch: connection not checked", "        match(c.connection, CONNECTION_NAME);\n", ""],
  ["r", "R7 composer runs: never-started rule dropped", " || (startedAt === null && state !== 'QUEUED' && state !== 'CANCELLED') || (awaitingApproval && !live)", " || (awaitingApproval && !live)"],
  ["r", "R8 workers: groupId not checked", "groupId: nullable(a.groupId, id),", "groupId: a.groupId,"],
  ["r", "R9 ISO pattern dropped (round trip only)", "const t = match(value, ISO_TIME);", "const t = typeof value === 'string' ? value : invalid();"],
  ["r", "R10 attention: duplicate agent check dropped", "if (new Set(byAgent.map(e => e.agentId)).size !== byAgent.length || ", "if ("],
  ["r", "R11 attention: 'more' needs no full list", " || (more && byAgent.length !== MAX_ATTENTION_AGENTS)", ""],
  ["r", "R12 workers: duplicates accepted", "    noDuplicates(workers.map(w => w.id));\n", ""],
  ["m", "M1 awaitingApproval not shown", "    if (run.awaitingApproval) {", "    if (false) {"],
  ["m", "M2 a zero count listed", "        if (c.n > 0) {", "        if (c.n >= 0) {"],
  ["m", "M3 plural wrong when capped", "(c.capped || c.n !== 1 ? many : one)", "(c.n !== 1 ? many : one)", "a capped count is always the cap (999, readCount), never 1, so the plural is the same"],
  ["m", "M4 composer runs shown in every workspace", "composer.filter(r => r.workspaceId === entry.key)", "composer"],
  ["l", "L1 a project's home reads one after another", "const [w, a] = await Promise.all([section(() => this.api.listWorkers(project.id)), section(() => this.api.attentionOf(project.id))]);", "const w = await section(() => this.api.listWorkers(project.id)); const a = await section(() => this.api.attentionOf(project.id));", "a scheduling change only: the two reads are independent and each section is isolated"],
  ["l", "L2 the local row not marked the local checkout", "isLocalCheckout: worktree.origin === 'local',", "isLocalCheckout: false,"],
  ["a", "A1 the allow-list matched by prefix", "if (!allowed.includes(pair))", "if (!allowed.some(p => pair.startsWith(p)))"],
  ["a", "A2 the allow-list matched in any case", "if (!allowed.includes(pair))", "if (!allowed.some(p => p.toLowerCase() === pair.toLowerCase()))"],
  ["a", "A3 any allow-list option accepted", "  if (!Array.isArray(allowed) || !Object.isFrozen(allowed)", "  if (false && !Array.isArray(allowed) || !Object.isFrozen(allowed)"],
  ["a", "H14 a fourth home read allowed", '  "axis.runs list",\n', '  "axis.runs list",\n  "axis.runs start",\n'],
  ["a", "H15 a write allowed", '  "axis.worktrees status",\n', '  "axis.worktrees status",\n  "axis.worktrees create",\n'],
];
runMutants({ root, files: F, tests: T, mutants: M });
