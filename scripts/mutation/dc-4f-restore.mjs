// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the restore handler and the restore's trust in the core (DC-4f, first part).
//
//   npm run build && node scripts/mutation/dc-4f-restore.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
// Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const F = { h: `${D}/src/discard/restore-handler.js`, c: `${D}/src/discard/core.js` };
const RESTORE = ["discard-restore", "discard-restore-crash"].map((n) => `${D}/test/${n}.test.js`);
const T = { h: RESTORE, c: [...RESTORE, `${D}/test/discard-core-trust.test.js`, `${D}/test/discard-core-restore.test.js`] };
const M = [
  ["h", "a non-user served", "if (context.identity.actor !== \"user\")\n            throw notAvailable();\n        const req", "const req"],
  ["h", "a workspace not READY restored into", "if (ws === undefined || ws.state !== \"READY\")", "if (ws === undefined)"],
  ["h", "no live settlement first", "await deps.settlement.settleWorkspace(workspaceId, () => deps.running.has(workspaceId));", ""],
  ["h", "another workspace's discard restored", "|| source.operation.workspaceId !== workspaceId)", ")", "equivalent: beginRestore refuses a source of another workspace with the same operation_not_found inside its checks, before any write"],
  ["h", "a restore restored", "if (source === undefined || source.operation.kind !== \"discard\"", "if (source === undefined", "equivalent: beginRestore refuses a source that is not a discard with the same operation_not_found, before any write"],
  ["h", "a restored file answered changed", "if (state === \"restored\")\n                throw discardError(\"already_restored\");", ""],
  ["h", "a never-applied file answered changed", "if (state === \"not_applied\")\n                throw discardError(\"not_applied\");", ""],
  ["h", "an uncertain file without the decision answered changed", "&& !acceptUncertain)", "&& false)"],
  ["h", "a run of the workspace ignored", "if (deps.runs.hasActiveRun(workspaceId))", "if (false)"],
  ["h", "a changed file overwritten", "if (f.digest !== picked[i].afterDigest)", "if (false)"],
  ["h", "the registry never entered", "const leave = deps.running.enter(workspaceId);", "const leave = () => undefined;"],
  ["h", "the gate's refusal passed on as a policy error", "if (e instanceof AxisError && e.code === \"E_POLICY_DENIED\")\n                            throw discardError(\"untrusted\");", ""],
  ["h", "a missing backup leaving the restore open", "await finishOrSettle(deps, op, workspaceId, false, paths);\n            throw e;", "throw e;"],
  ["h", "no stop check between files", "if (context.signal.aborted || !stillTrusted()) {", "if (false) {"],
  ["h", "the files not begun left pending", "deps.core.mark(op, picked[k].fileId, \"not_applied\");", ""],
  ["h", "nothing restored answered as success", "if (placed.size === 0)\n            throw stopped", "if (false)\n            throw stopped"],
  ["c", "the restore's ticket not spent", "const { ws: workspaceId, trusted } = spendTicket(req);", "const { workspaceId } = req; const trusted = () => undefined;"],
  ["c", "trust not re-read inside the restore", "trusted(); // T1 and T4 again, inside the restore's intent", "// T1 and T4 again, inside the restore's intent"],
  ["h", "a cancel between files not checked", "if (context.signal.aborted || !stillTrusted()) {", "if (!stillTrusted()) {"],
  ["h", "the key freed after the restore's intent committed", "context.effectPossible?.();", ""],
  ["h", "a revoke before any write answered changed", "discardError(stopped === \"untrusted\" ? \"untrusted\" : \"changed\")", "discardError(\"changed\")"],
  ["h", "the admission never given back", "admitted?.(); // every exit gives the admission back", ""],
  ["h", "the restore's 16 MiB not checked", "if (total > OPERATION_BYTES)\n                        throw discardError(\"backup_quota\");", ""],
  ["h", "the admission refusal ignored", "if (admitted === undefined)\n                        throw new AxisError(\"E_UNAVAILABLE\", \"refused\");", ""],
  ["h", "a workspace call's refusal a defect", "throw e.reason === \"not_found\" ? discardError(\"workspace_not_ready\") : new AxisError(\"E_UNAVAILABLE\", \"refused\");", "throw e;"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
