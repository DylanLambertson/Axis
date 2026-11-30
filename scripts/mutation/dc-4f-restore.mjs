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
const RESTORE = ["discard-restore", "discard-restore-cases", "discard-restore-crash"].map((n) => `${D}/test/${n}.test.js`);
const T = { h: RESTORE, c: [...RESTORE, `${D}/test/discard-core-trust.test.js`, `${D}/test/discard-core-restore.test.js`] };
const M = [
  ["h", "a non-user served", "if (context.identity.actor !== \"user\")\n            throw notAvailable();\n        const req", "const req"],
  ["h", "a workspace not READY restored into", "if (ws === undefined || ws.state !== \"READY\")", "if (ws === undefined)"],
  ["h", "no live settlement first", "await deps.settlement.settleWorkspace(workspaceId, () => deps.running.has(workspaceId));", ""],
  ["h", "another workspace's discard restored", "|| source.operation.workspaceId !== workspaceId)", ")"],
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
  ["h", "the restore's 16 MiB not checked", "if (total > OPERATION_BYTES || blobs > OPERATION_BYTES)", "if (blobs > OPERATION_BYTES)"],
  ["h", "the admission refusal ignored", "if (admitted === undefined)\n                        throw new AxisError(\"E_UNAVAILABLE\", \"refused\");", ""],
  ["h", "a workspace call's refusal a defect", "throw e.reason === \"not_found\" ? discardError(\"workspace_not_ready\") : new AxisError(\"E_UNAVAILABLE\", \"refused\");", "throw e;"],
  ["h", "the compare-and-swap skipped under acceptUncertain", "if (f.digest !== picked[i].afterDigest)", "if (!acceptUncertain && f.digest !== picked[i].afterDigest)"],
  ["h", "every file written with the first backup", "const out = await call.replace(files[i], blobs[i]);", "const out = await call.replace(files[i], blobs[0]);"],
  ["h", "every backup read for the first file", "for (const p of picked)\n                blobs.push(await deps.core.readBlob(workspaceId, op, p.fileId));", "for (const p of picked)\n                blobs.push(await deps.core.readBlob(workspaceId, op, picked[0].fileId));"],
  ["h", "no project mutex", "return await deps.mutex.exclusive(projectId, () => underMutex(context, workspaceId, projectId, operationId, fileIds, acceptUncertain === true), context.signal);", "return await underMutex(context, workspaceId, projectId, operationId, fileIds, acceptUncertain === true);"],
  ["h", "the backups held not admitted", "admitted = deps.admission.acquire(total + blobs);", "admitted = deps.admission.acquire(total);"],
  ["h", "the backups past 16 MiB not refused", " || blobs > OPERATION_BYTES)", ")"],
  ["h", "the admission given back at the commit", "context.effectPossible?.();\n                    return await writeAll(", "context.effectPossible?.();\n                    admitted?.();\n                    admitted = undefined;\n                    return await writeAll("],
  ["h", "a file over the bound answered backup_quota", "if (e instanceof DiscardFsRefusal && e.reason === \"too_large\")", "if (false)"],
  ["h", "any refusal while cancelled answered E_CANCELLED", "if (context.signal.aborted && !(e instanceof AxisError && e.code !== \"E_CANCELLED\" && e.code !== \"E_UNAVAILABLE\"))", "if (context.signal.aborted)"],
  ["h", "no cancellation point after the gate", "if (context.signal.aborted)\n                        throw cancelled(); // the last point at which nothing has been recorded", ""],
  ["h", "the reply's shape not checked first", "if (!restoreBackupResponseSchema.safeParse(sample).success)\n            throw new AxisError(\"E_INTERNAL\", \"the reply would not fit\");", "", "equivalent: the request's file ids are bounded and shaped as the reply's are, so a parsed request always fits the reply"],
  ["h", "settlement's readiness not checked by the handler", "if (!deps.settlement.ready())\n            throw new AxisError(\"E_UNAVAILABLE\", \"refused\");", "", "equivalent: settleWorkspace, called next, refuses an unready settlement with the same E_UNAVAILABLE before anything else"],
  ["c", "the restore's ticket never spent", "consumeTicket(ticket, { projectId: projectId ?? \"\", ...(typeof ws === \"string\" ? { workspaceId: ws } : {}) }, deps.now);", ""],
  ["c", "the restore's reservation outside its transaction", "journal.discards.reserve(operationId, picked.map((f) => f.fileId));\n                    auditRow(operationId, \"start\", \"user\");\n                });", "auditRow(operationId, \"start\", \"user\");\n                });\n                journal.discards.reserve(operationId, picked.map((f) => f.fileId));"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
