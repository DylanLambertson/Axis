// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the deferred tier-4 spend and the release handler (DC-4f, second part): the challenge manager's
// prepare and spend (and every generation bump), the gate's executeDeferred, the pipeline's in-handler path, the spec
// check, and the release handler.
//
//   npm run build && node scripts/mutation/dc-4f-release.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
// Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const P = `${root}/packages`;
const F = {
  s: `${P}/challenge/dist/src/spend.js`,
  m: `${P}/challenge/dist/src/manager.js`,
  g: `${P}/daemon-host/dist/src/gate/approvals-deferred.js`,
  a: `${P}/daemon/dist/src/approval.js`,
  e: `${P}/daemon/dist/src/execute.js`,
  p: `${P}/protocol/dist/src/contracts.js`,
  h: `${P}/daemon-host/dist/src/discard/release-handler.js`,
};
const CHALLENGE = ["hardening", "lifecycle", "manager", "plugin-requester", "prepare"].map((n) => `${P}/challenge/dist/test/${n}.test.js`);
const DEFERRED = `${P}/daemon-host/dist/test/approvals-deferred.test.js`;
const RELEASE = `${P}/daemon-host/dist/test/discard-release-handler.test.js`;
const PIPELINE = [DEFERRED, ...["approval", "approval2", "deferred", "effect-possible", "shutdown"].map((n) => `${P}/daemon/dist/test/${n}.test.js`)];
const T = {
  s: [...CHALLENGE, DEFERRED, RELEASE],
  m: CHALLENGE,
  g: [DEFERRED, RELEASE],
  a: PIPELINE,
  e: PIPELINE,
  p: [`${P}/protocol/dist/test/contracts-worktrees.test.js`],
  h: [RELEASE],
};
const UNREACHABLE = "equivalent: no path returns a record to CONFIRMED after this state, and prepare refuses every state but CONFIRMED, so a prepared handle can never see this bump";
const M = [
  // The handle.
  ["s", "a second spend allowed", "if (used || closed)", "if (false)"],
  ["s", "a spend after close allowed", "if (used || closed)", "if (used)"],
  ["s", "a record no longer stored spent", "const same = site.live() && rec.generation", "const same = rec.generation"],
  ["s", "a changed generation spent", "rec.generation === bound.generation &&", ""],
  ["s", "another requester spent", "rec.requester === bound.actor && ", ""],
  ["s", "another connection spent", "rec.connectionId === bound.connectionId &&", ""],
  ["s", "another request spent", "rec.requestDigest === bound.requestDigest && ", ""],
  ["s", "other content spent", " && safeEqual(rec.digest, bound.digest)", ""],
  ["s", "an expired token spent", "if (site.mono() >= rec.tokenExpiresAt) {", "if (false) {"],
  ["s", "the spend's own bump", ["rec.generation++;\n            rec.state = \"CONSUMED\";"], ["rec.state = \"CONSUMED\";"]],
  ["s", "spent reported for a handle that did not spend", "return mine;", "return used;"],
  ["s", "a second completion recorded", "if (completed)", "if (false)"],
  ["s", "close ignored", "closed = true;", ""],
  // The manager: prepare and every bump.
  ["m", "a challenge below tier 4 prepared", "if (deferred && !rec.native) {", "if (false) {"],
  ["m", "the bump of AWAITING_NATIVE", "rec.state = \"AWAITING_NATIVE\";\n            rec.generation++;", "rec.state = \"AWAITING_NATIVE\";", UNREACHABLE],
  ["m", "the bump of a withdraw", "rec.generation++;\n        this.#byRef.delete(rec.ref);", "this.#byRef.delete(rec.ref);", "equivalent: a withdrawn record is no longer stored, which spend's live() check refuses first"],
  ["m", "the bump of a confirmation", "#confirm(rec) {\n        rec.generation++;", "#confirm(rec) {", UNREACHABLE],
  ["m", "the bump of every ending (expiry, burn, denial)", "#finish(rec, state) {\n        rec.generation++;", "#finish(rec, state) {"],
  ["m", "the bump of the sweep's drop", "r.generation++;\n                this.#byRef.delete(ref);", "this.#byRef.delete(ref);", "equivalent: the sweep drops only a record already ended (its ending bumped), and a dropped record fails live() first"],
  // The gate.
  ["g", "a tier below 4 deferred", "if (input.tier !== 4)\n        throw new ApprovalError(\"E_INVALID_ARGUMENT\");", ""],
  ["g", "a refused spend passed on raw", "return handle.spend();\n                }\n                catch (e) {\n                    throw parts.toGateError(e);", "return handle.spend();\n                }\n                catch (e) {\n                    throw e;"],
  ["g", "an unspent failure recorded as spent", "if (!handle.spent)\n            throw error;", "if (false)\n            throw error;"],
  ["g", "a spent failure's completion not recorded", "handle.failed(error);", ""],
  ["g", "a success's completion not recorded", "handle.succeeded();", ""],
  ["g", "an unspent success recorded as spent", "if (!handle.spent)\n        return result;", "if (false)\n        return result;"],
  ["g", "the handle left open", "catch (error) {\n        handle.close();", "catch (error) {"],
  // The pipeline.
  ["a", "the flag ignored", "const deferred = p.spec.approvalSpend === \"in-handler\";", "const deferred = false;"],
  ["a", "the flag honoured below tier 4", "if (deferred && (tier !== 4 || typeof gate.executeDeferred !== \"function\")) {", "if (deferred && typeof gate.executeDeferred !== \"function\") {"],
  ["a", "spent before the handler spends", "if (spend === undefined)\n            state.spent = true;", "state.spent = true;"],
  ["a", "a success without a spend answered", "if (deferred && outcome.ok && !spendCalled) {", "if (false) {"],
  ["a", "the spend not marked", "spendCalled = true;\n            state.spent = true;", "spendCalled = true;", "equivalent: state.spent only stops a withdraw of the approval, and once spent the manager answers a withdraw `spent` and changes nothing (the gate has already forgotten it)"],
  ["e", "a deferred replay free", "if (spend !== undefined)\n            spend();", ""],
  ["e", "the handler given no spend", "...(spend !== undefined ? { spendApproval: () => readOnly(spend()) } : {}),", ""],
  ["e", "a deferred call refused as unapproved", "if (tier >= 3 && confirmed === undefined && spend === undefined) {", "if (tier >= 3 && confirmed === undefined) {"],
  // The spec check.
  ["p", "the flag allowed below tier 4", "spend.value !== \"in-handler\" || t !== 4))", "spend.value !== \"in-handler\"))"],
  ["p", "any flag value allowed", "spend.value !== \"in-handler\" || ", ""],
  ["p", "an accessor flag allowed", "!(\"value\" in spend) || ", "false || ", "equivalent: an accessor property's descriptor has no value, so the value check that follows refuses it with the same problem"],
  // The release handler.
  ["h", "a non-user served", "if (context.identity.actor !== \"user\")\n            throw notAvailable();", ""],
  ["h", "no live settlement first", "await deps.settlement.settleWorkspace(workspaceId, () => deps.running.has(workspaceId));", ""],
  ["h", "another workspace's operation released", " || d.operation.workspaceId !== workspaceId)", ")"],
  ["h", "the hook spending for another operation", "if (op !== operationId || typeof spend !== \"function\")", "if (typeof spend !== \"function\")", "equivalent: the release calls its hook with the id it was given, which is this call's own operation"],
  ["h", "the key freed after the spend", "context.effectPossible?.();", ""],
  ["h", "a refused spend answered as a defect", "if (refusedSpend)\n                throw approvalGone();", ""],
  ["h", "the registry never entered", "const leave = deps.running.enter(workspaceId);", "const leave = () => undefined;"],
  ["a", "a refused spend counted as spent", "const covered = spend();\n            spendCalled = true;", "spendCalled = true;\n            const covered = spend();"],
  ["g", "a refused spend's closing row not written (failure)", "handle.recordRefusal(); // a refused spend's row went down with the handler's transaction", ""],
  ["g", "a refused spend's closing row not written (success)", "handle.close();\n    handle.recordRefusal();", "handle.close();"],
  ["s", "an expired spend not remembered as refused", "refused = \"token_expired\";", ""],
  ["s", "a changed record's spend not remembered as refused", "refused = \"not_live\";", ""],
  ["s", "a completion for a handle that did not spend", "if (!mine)\n                throw new ChallengeError(\"E_INTERNAL\", \"No completion for an approval this handle did not spend\");\n            once();\n            try {", "once();\n            try {"],
  ["p", "a copied spec losing its flag", "copy[\"approvalSpend\"] = \"in-handler\";", ""],
  ["p", "an accessor flag copied", "if (!(\"value\" in flag) || flag.value !== \"in-handler\")\n            return undefined;", "", "equivalent: specProblem, called just before in the same lookup, already refuses an accessor flag and any value but in-handler, so the copy never sees one"],
  ["h", "a spend covering another method accepted", "if (covered.method !== \"releaseBackup\")\n                        return false;", ""],
  ["g", "the challenge kept after a successful spend", "    spentNow();\n    try {\n        handle.succeeded();", "    try {\n        handle.succeeded();"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
