// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for PV-N2-disc slice 2, PR B2 (docs/design/integrations-disconnect.md §9): axis.integrations/1.disconnect served,
// with its audit order, the request-scoped key mark, the lifecycle lock and invalidation, the bounded hung removal and the moved
// contract and policy rows.
//
//   npm run build && node scripts/mutation/integrations-disconnect.mjs "$PWD"
//
// Each mutant edits ONE compiled file under dist, runs the tests that must catch it, and restores the file (run.mjs). Not part
// of the gate: run it after a change to these files and state the result. That the production composition passes no test bound
// is a source pin (lifecycle.test.ts), not a dist mutant: a mutant of compiled compose-serving.js is not what that pin reads.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const H = `${root}/packages/daemon-host/dist`;
const P = `${root}/packages/protocol/dist`;
const F = {
  d: `${H}/src/integrations/disconnect.js`,
  l: `${H}/src/integrations/lifecycle.js`,
  h: `${H}/src/handlers/integrations.js`,
  r: `${H}/src/policy/rules.js`,
  p: `${P}/src/integrations.js`,
};
const UNIT = `${H}/test/integrations/disconnect.test.js`;
const IDEM = `${H}/test/integrations/disconnect-idempotency.test.js`;
const POLICY = [`${H}/test/policy/integrations-policy.test.js`, `${H}/test/integrations/handlers.test.js`];
const T = { d: [UNIT, IDEM], l: [UNIT, IDEM, `${H}/test/integrations/lifecycle.test.js`], h: [IDEM, ...POLICY], r: POLICY, p: [IDEM, ...POLICY, `${P}/test/contracts-integrations.test.js`] };
const M = [
  // §5 order and audit.
  ["d", "the request row's failure ignored", 'if (!row("success", { phase: "requested" }))\n            return refuse("audit_unavailable");', 'row("success", { phase: "requested" });'],
  ["d", "the result row's failure ignored", 'if (!row("success", { phase: "done", reason: "ok", changed: outcome.changed }))\n            return refuse("audit_unavailable");', 'row("success", { phase: "done", reason: "ok", changed: outcome.changed });'],
  ["d", "changed written for internal", 'row("failure", { phase: "done", reason: "internal" });', 'row("failure", { phase: "done", reason: "internal", changed: false });'],
  ["d", "changed hardcoded", "return { ok: true, changed: removed === true };", "return { ok: true, changed: true };"],
  ["d", "the reconciliation removed (false with the entry left answers available)", "if ((await vault.info(target)) !== undefined)\n                        return { ok: false };", ";"],
  ["d", "another entry removed", "const target = `integration:${connector.id}`;", "const target = `integration:${connector.id}-other`;"],
  // The registry before the lifecycle record.
  ["d", "the lifecycle touched before the registry check", 'const connector = connectorOf(d.registry, integrationId) ?? refuse("not_found");', 'd.lifecycle.invalidate(integrationId);\n        const connector = connectorOf(d.registry, integrationId) ?? refuse("not_found");'],
  // The request-scoped key mark (§2.1).
  ["d", "the key never marked", "marks.effectPossible();", ";"],
  ["h", "the handler lends no mark", "{ effectPossible: () => context.effectPossible?.() }", "{ effectPossible: () => undefined }"],
  // The lifecycle (§3.1) and the hung removal (§5 step 4).
  ["d", "no invalidation", "d.lifecycle.invalidate(connector.id);\n            try {", "try {"],
  ["d", "disconnecting never cleared", "            finally {\n                d.lifecycle.settle(connector.id);\n            }", "            finally {\n            }"],
  ["d", "disconnecting cleared at the bound instead of at settlement", "if (outcome === TIMED_OUT || !outcome.ok) {", "if (outcome === TIMED_OUT || !outcome.ok) {\n            d.lifecycle.settle(connector.id);"],
  ["l", "no lock between disconnects", "const run = r.tail.then(work);", "const run = work();"],
  // Review 1: the bound, the failed reconciliation read, the rejected work, the rows' actor and target, the queued give-up, the
  // boolean `changed`.
  ["d", "the bound above the method's envelope", "export const DISCONNECT_BOUND_MS = 8_000;", "export const DISCONNECT_BOUND_MS = 60_000;"],
  ["d", "a failed reconciliation read taken as removed", "                catch {\n                    return { ok: false };\n                }\n                return { ok: true, changed: removed === true };", "                catch {\n                    return { ok: true, changed: removed === true };\n                }\n                return { ok: true, changed: removed === true };"],
  ["l", "a rejected work wedges the chain", "r.tail = run.then(() => undefined, () => undefined);", "r.tail = run.then(() => undefined);"],
  ["d", "the rows' target changed", 'action: "integration.disconnect", target,', 'action: "integration.disconnect", target: "integration:other",'],
  ["d", "the rows' actor changed", 'd.append({ actor: "user", action: "integration.disconnect"', 'd.append({ actor: "system", action: "integration.disconnect"'],
  ["d", "a queued call that gave up still removes", "if (gaveUp)\n                return { ok: false }; // the answer already went out as `internal`; nothing of this call ever started\n", ""],
  // Serving: idempotency, tier, trust.
  ["p", "idempotency back to none", '"write", 1, "required", 10_000)', '"write", 1, "none", 10_000)'],
  ["r", "the tier lowered to 0", '"axis.integrations/1.disconnect": userRule(1),', '"axis.integrations/1.disconnect": userRule(0),'],
  ["r", "trust widened to the project gate's (an untrusted project could no longer lower privilege)", '"axis.integrations/1.disconnect": userRule(1),', '"axis.integrations/1.disconnect": userRule(1, "project"),'],
  ["r", "served without its policy row", '"axis.integrations/1.disconnect": userRule(1),', ""],
];
runMutants({ root, files: F, tests: T, mutants: M });
