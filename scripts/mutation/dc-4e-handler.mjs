// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the discard handler, the recovery reads, the ticket and trust checks of the core, and the settle's
// sweep count (DC-4e, third part).
//
//   npm run build && node scripts/mutation/dc-4e-handler.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
// Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const F = { h: `${D}/src/discard/discard-handler.js`, c: `${D}/src/discard/core.js`, r: `${D}/src/discard/reads.js`, s: `${D}/src/discard/settle.js` };
const HANDLER = ["discard-handler", "discard-handler-refusals", "discard-handler-crash", "discard-handler-replay"].map((n) => `${D}/test/${n}.test.js`);
const T = {
  h: HANDLER,
  c: [`${D}/test/discard-core-trust.test.js`, `${D}/test/discard-core.test.js`],
  r: [`${D}/test/discard-reads.test.js`],
  s: [`${D}/test/discard-settle.test.js`],
};
const M = [
  ["h", "a non-user served", "if (context.identity.actor !== \"user\")\n            throw notAvailable();\n        const req", "const req"],
  ["h", "an invalid request resolved", "if (!req.success)\n            throw new DaemonError(\"E_INVALID_ARGUMENT\", \"The request is not valid\");", ""],
  ["h", "a workspace not READY discarded", "if (ws === undefined || ws.state !== \"READY\")", "if (ws === undefined)"],
  ["h", "no live settlement first", "await deps.settlement.settleWorkspace(workspaceId, () => deps.running.has(workspaceId));", ""],
  ["h", "a run of the workspace ignored", "if (deps.runs.hasActiveRun(workspaceId))", "if (false)"],
  ["h", "a conversion written", "if (rawBlobOid(f.bytes, p.newOid.length) !== p.newOid)", "if (false)"],
  ["h", "a scanner failure ignored", "throw new AxisError(\"E_CONFLICT\", \"refused\", { reason: \"backup_refused\" });", "findings += 0;"],
  ["h", "a finding not counted", "findings += Number.isSafeInteger(n) && n > 0 ? n : 0;", "findings += 0;"],
  ["h", "the registry never entered", "const leave = deps.running.enter(workspaceId);", "const leave = () => undefined;"],
  ["h", "the registry never left", "            finally {\n                leave();\n            }", "            finally {\n            }"],
  ["h", "the gate's refusal passed on as a policy error", "if (e instanceof AxisError && e.code === \"E_POLICY_DENIED\")\n                        throw discardError(\"untrusted\");", ""],
  ["h", "no cancellation before the intent", "if (context.signal.aborted)\n                    throw cancelled(); // the last point", "if (false)\n                    throw cancelled(); // the last point"],
  ["h", "the backup admission ignored", "if (admitted === undefined)\n                    throw new AxisError(\"E_UNAVAILABLE\", \"refused\");", ""],
  ["h", "no trust check between files", "if (!stillTrusted()) {", "if (false) {"],
  ["h", "the files not begun left pending", "deps.core.mark(op, begun.fileIds[k], \"not_applied\");", ""],
  ["h", "a lost change not reported", "if (out.lostChange)\n                    lost.add(i);", ""],
  ["h", "nothing written answered as success", "if (placed.size === 0)\n            throw discardError(\"changed\");", ""],
  ["h", "a file left replacing never settled", "if (unsettled) {", "if (false) {"],
  ["c", "the ticket not spent", "consumeTicket(ticket, { projectId: projectId ?? \"\", ...(typeof ws === \"string\" ? { workspaceId: ws } : {}) }, deps.now);", ""],
  ["c", "a trust check that is not a function accepted", "if (typeof stillTrusted !== \"function\")\n                throw discardError(\"untrusted\");", ""],
  ["c", "a truthy trust answer accepted", "if (ok !== true)", "if (!ok)"],
  ["c", "trust not re-read inside the intent", "trusted(); // T1 and T4 again", "// T1 and T4 again"],
  ["r", "another workspace's operation read", "if (d === undefined || d.operation.workspaceId !== req.data.id)", "if (d === undefined)"],
  ["r", "an unknown workspace read", "if (journal.getWorkspace(workspaceId) === undefined)", "if (false)"],
  ["r", "a non-user reading", "if (context.identity.actor !== \"user\")", "if (false)"],
  ["s", "a non-count sweep answer recorded", "swept = typeof n === \"number\" && Number.isSafeInteger(n) && n >= 0 ? n : 0;", "swept = n;"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
