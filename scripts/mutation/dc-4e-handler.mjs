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
const F = { h: `${D}/src/discard/discard-handler.js`, m: `${D}/src/discard/handler-common.js`, c: `${D}/src/discard/core.js`, r: `${D}/src/discard/reads.js`, s: `${D}/src/discard/settle.js` };
const HANDLER = ["discard-handler", "discard-handler-refusals", "discard-handler-guards", "discard-handler-crash", "discard-handler-replay"].map((n) => `${D}/test/${n}.test.js`);
const T = {
  h: HANDLER,
  m: HANDLER,
  c: [`${D}/test/discard-core-trust.test.js`, `${D}/test/discard-core.test.js`, `${D}/test/discard-handler-guards.test.js`],
  r: [`${D}/test/discard-reads.test.js`],
  s: [`${D}/test/discard-settle.test.js`, `${D}/test/discard-handler-guards.test.js`],
};
const M = [
  ["h", "a non-user served", "if (context.identity.actor !== \"user\")\n            throw notAvailable();\n        const req", "const req"],
  ["h", "an invalid request resolved", "if (!req.success)\n            throw new DaemonError(\"E_INVALID_ARGUMENT\", \"The request is not valid\");", ""],
  ["h", "a workspace not READY discarded", "if (ws === undefined || ws.state !== \"READY\")", "if (ws === undefined)"],
  ["h", "no live settlement first", "await deps.settlement.settleWorkspace(workspaceId, () => deps.running.has(workspaceId));", ""],
  ["h", "a run of the workspace ignored", "if (deps.runs.hasActiveRun(workspaceId))", "if (false)"],
  ["h", "the operation's 16 MiB not checked before reading", "if (total > OPERATION_BYTES)\n                        throw discardError(\"backup_quota\");", ""],
  ["h", "the admission refusal ignored", "if (admitted === undefined)\n                        throw new AxisError(\"E_UNAVAILABLE\", \"refused\");", ""],
  ["h", "the admission never given back on a refusal", "admitted?.(); // every exit before the intent's commit gives the admission back", ""],
  ["h", "a conversion written", "if (rawBlobOid(bytes, p.newOid.length) !== p.newOid)", "if (false)"],
  ["h", "a scanner failure ignored", "throw new AxisError(\"E_CONFLICT\", \"refused\", { reason: \"backup_refused\" });", "findings += 0;"],
  ["h", "a finding not counted", "findings += Number.isSafeInteger(n) && n > 0 ? n : 0;", "findings += 0;"],
  ["h", "the registry never entered", "const leave = deps.running.enter(workspaceId);", "const leave = () => undefined;"],
  ["h", "the gate's refusal passed on as a policy error", "if (e instanceof AxisError && e.code === \"E_POLICY_DENIED\")\n                            throw discardError(\"untrusted\");", ""],
  ["h", "the key freed after the intent committed", "context.effectPossible?.();", ""],
  ["h", "the core not told the call's signal", "ticket, stillTrusted, workspaceId, signal: context.signal,", "ticket, stillTrusted, workspaceId,"],
  ["h", "no stop check between files", "if (context.signal.aborted || !stillTrusted()) {", "if (false) {"],
  ["h", "a cancel between files not checked", "if (context.signal.aborted || !stillTrusted()) {", "if (!stillTrusted()) {"],
  ["h", "the files not begun left pending", "deps.core.mark(op, begun.fileIds[k], \"not_applied\");", ""],
  ["h", "a revoke before any write answered changed", "discardError(stopped === \"untrusted\" ? \"untrusted\" : \"changed\")", "discardError(\"changed\")"],
  ["h", "a lost change not reported", "if (out.lostChange)\n                    lost.add(i);", ""],
  ["h", "possibly written recorded as written", "deps.core.mark(op, fileId, \"possibly_written\", out.lostChange);", "deps.core.mark(op, fileId, \"written\", out.lostChange);"],
  ["h", "a workspace call's refusal a defect", "throw e.reason === \"not_found\" ? discardError(\"workspace_not_ready\") : new AxisError(\"E_UNAVAILABLE\", \"refused\");", "throw e;"],
  ["h", "an abort answered as unavailable", " && e.code !== \"E_UNAVAILABLE\"", ""],
  ["m", "T1 dropped from the trust reader", "now !== undefined && now.trusted === true &&", "now !== undefined &&"],
  ["m", "the repository not compared", "now.path === admitted.path && now.commonDir === admitted.commonDir && now.gitDirId === admitted.gitDirId &&", ""],
  ["m", "the host window not checked", "windows.every((w) => !revoked.isRevoked({ windowId: w, workspaceId }))", "!revoked.isRevoked({ windowId: identity.windowId, workspaceId })"],
  ["m", "the call's own leftovers never swept", "const work = deps.sweepTemps(workspaceId, paths, ac.signal, { graceMs: 0, report: (n) => void (left = n) });", "const work = Promise.resolve(0);"],
  ["m", "the call's sweep with the 60 s grace", "{ graceMs: 0, report: (n) => void (left = n) }", "{ report: (n) => void (left = n) }"],
  ["m", "a failed sweep recorded as nothing removed", "        sweep = \"failed\";\n        refused = e instanceof", "        sweep = { removed: 0 };\n        refused = e instanceof"],
  ["m", "the inline settle saying after whatever it saw", "got === f.afterDigest ? \"after\" : got === f.beforeDigest ? \"before\" : \"neither\"", "\"after\""],
  ["m", "an observation without a deadline", "Math.min(OBSERVE_FILE_MS, left)", "3600000"],
  ["m", "the closing row the daemon's", "sweep, \"user\");", "sweep);"],
  ["c", "the ticket not spent", "consumeTicket(ticket, { projectId: projectId ?? \"\", ...(typeof ws === \"string\" ? { workspaceId: ws } : {}) }, deps.now);", ""],
  ["c", "a trust check that is not a function accepted", "if (typeof stillTrusted !== \"function\")\n            throw discardError(\"untrusted\");", "", "equivalent: the synchronous trust read before the puts calls it, and a value that is not a function throws there and answers untrusted with nothing put"],
  ["c", "a truthy trust answer accepted", "if (ok !== true)", "if (!ok)"],
  ["c", "trust not read before the puts", "trusted(); // a revoke already recorded refuses before any put, not after them", ""],
  ["c", "trust not re-read inside the intent", "trusted(); // T1 and T4 again, inside the intent: a revoke", "// T1 and T4 again, inside the intent: a revoke"],
  ["c", "no cancellation point after the usage read", "if (aborted())\n                    throw new AxisError(\"E_CANCELLED\", \"The discard was cancelled\");", ""],
  ["r", "another workspace's operation read", "if (d === undefined || d.operation.workspaceId !== req.data.id)", "if (d === undefined)"],
  ["r", "an unknown workspace read", "if (journal.getWorkspace(workspaceId) === undefined)", "if (false)"],
  ["r", "a non-user reading", "if (context.identity.actor !== \"user\")", "if (false)"],
  ["r", "the secret flag dropped from a summary", "secretInBackup: s.secretInBackup,", "secretInBackup: false,"],
  ["r", "an observation dropped from a detail", "...(f.consistentWith === null ? {} : { consistentWith: f.consistentWith, observedAt: f.observedAt })", "...{}"],
  ["s", "a non-count sweep answer recorded", "swept = typeof n === \"number\" && Number.isSafeInteger(n) && n >= 0 ? { removed: n } : \"failed\";", "swept = { removed: n };", "equivalent: the core's closing row keeps sweptCount only for a non-negative integer and records sweepFailed otherwise, so a non-count answer is recorded as failed either way"],
  ["s", "a hung sweep never cut off", "const timer = setTimeout(() => ac.abort(), Math.max(1, Math.min(timeout, ends - performance.now())));", "const timer = setTimeout(() => undefined, 1);"],
  ["m", "a sweep left behind never retried", "if ((sweep === \"failed\" && !refused) || left > 0)\n        deps.settlement?.retrySweep?.(workspaceId, paths);", ""],
  ["m", "a cut-off sweep not awaited", "await bounded(() => work.then(() => undefined, () => undefined), OBSERVE_FILE_MS, undefined);", ""],
  ["m", "a cut-off sweep not aborted", "            ac.abort();\n            await bounded(", "            await bounded("],
  ["c", "what the sweep left not recorded", "...(count(s.left) && s.left > 0 ? { sweepLeft: s.left } : {})", ""],
  ["s", "the retry never run", "await retryOnce(workspaceId);", ""],
  ["s", "a retry that removed everything kept", "if (got === \"done\" && left === 0)\n            retries.delete(workspaceId);", ""],
  ["s", "the retried sweep unbounded", "const got = await within(timeout);", "const got = await work;"],
  ["s", "the cut-off retry awaited without a bound", "ac.abort();\n            await within(timeout);", "ac.abort();\n            await work;"],
  ["s", "a workspace no longer READY kept at its retry", "if (!live(workspaceId)) {", "if (false) {"],
  ["s", "entries of dead workspaces kept at the cap", "if (!live(id))\n                        retries.delete(id);", ""],
  ["s", "a new entry refused at the cap", "if (retries.size >= 64)\n                    retries.delete(retries.keys().next().value);", "if (retries.size >= 64)\n                    return;"],
  ["m", "a refused sweep queued for a retry", "refused = e instanceof DiscardFsRefusal;", "refused = false;"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
