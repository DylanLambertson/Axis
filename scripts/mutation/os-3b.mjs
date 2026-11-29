// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3b part A, the host side of the own shell's project actions: the `.git` identity (`gitDirId`) at register
// and trust, `projects.describe`, and the trust pre-check of trust-gated tier-4 calls before any approval is issued.
//
//   npm run build && node scripts/mutation/os-3b.mjs "$PWD"
//
// Each mutant edits ONE compiled file under dist, runs the tests that must catch it, and restores the file (run.mjs).
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const F = {
  pc: `${D}/src/gate/trust-precheck.js`,
  cp: `${D}/src/compose.js`,
  ctl: `${D}/src/projects/control.js`,
  msg: `${D}/src/control/messages.js`,
  sup: `${D}/src/supervisor.js`,
};
const PRE = [`${D}/test/trust-precheck.test.js`, `${D}/test/trust-precheck-host.test.js`];
const HOST = [`${D}/test/trust-precheck-host.test.js`];
const T = {
  pc: PRE,
  cp: HOST,
  ctl: [`${D}/test/projects-control.test.js`],
  msg: [`${D}/test/messages.test.js`, `${D}/test/projects-control.test.js`],
  sup: [`${D}/test/supervisor.test.js`],
};
const GRANT_CHECK = `if (b.binding.commonDir !== m.commonDir || b.binding.gitDirId !== m.gitDirId)
            return fail("projects.result", m.requestId, { code: "E_INVALID_ARGUMENT", reason: "binding_changed" });
        journal.setProjectTrust`;
const M = [
  // The pre-check.
  ["pc", "P1 an untrusted project passes", "if (row.trusted !== true)", "if (false)"],
  ["pc", "P2 a revoked window or workspace passes", "return !deps.trust.isRevoked(", "return true || !deps.trust.isRevoked("],
  ["pc", "P2 the push is checked without its workspace", "{ projectId: ws.projectId, workspaceId: ws.id }", "{ projectId: ws.projectId }"],
  ["pc", "P6 the task start is checked without the worker's home", "journal.agents.get(worker)?.homeWorkspaceId", "undefined"],
  ["pc", "P3 the hook runs without the pre-check", "precheck(deps, key, ctx.identity, payload);", ""],
  ["pc", "P4 a gated method without a hook is accepted", "if (hook === undefined)", "if (false)"],
  ["pc", "P5 every method is wrapped", "if (!gated.has(key))", "if (false)"],
  ["pc", "P5 only tier 5 counts as gated", `r.tier >= 4 && r.trust !== "none"`, `r.tier >= 5 && r.trust !== "none"`],
  ["cp", "the composed host has no pre-check", "precheckingRegistrar(createHandlerRegistrar(daemon, services.anchors), {", "((r) => r)(createHandlerRegistrar(daemon, services.anchors), {"],
  ["pc", "the refusal is E_POLICY_DENIED (the pipeline's code)", `new DaemonError("E_CONFLICT", "Not trusted", { reason })`, `new DaemonError("E_POLICY_DENIED", "Not trusted", { reason })`],
  ["pc", "a task start refuses with the push's reason", `reason: "untrusted_project"`, `reason: "untrusted"`],
  ["pc", "the refusal carries no reason", `new DaemonError("E_CONFLICT", "Not trusted", { reason })`, `new DaemonError("E_CONFLICT", "Not trusted")`],
  ["pc", "R3 a store that throws is ignored (the pre-check passes)", "ok = false; // a store that cannot answer", "ok = true; // a store that cannot answer"],
  ["pc", "M2 no pre-check inside the lock", "(precheck(deps, key, ctx.identity, payload), fn(digest))", "fn(digest)"],
  ["pc", "N1 a missing project row refuses", "if (row === undefined)\n        return true;", "if (row === undefined)\n        return false;"],
  // The .git identity.
  ["ctl", "G1 register ignores gitDirId", "same path, new inode) is refused.\n        if (b.binding.commonDir !== m.commonDir || b.binding.gitDirId !== m.gitDirId)", "same path, new inode) is refused.\n        if (b.binding.commonDir !== m.commonDir)"],
  ["ctl", "G2 a trust grant ignores gitDirId", GRANT_CHECK, GRANT_CHECK.replace(" || b.binding.gitDirId !== m.gitDirId", "")],
  ["ctl", "G4 a grant without gitDirId is accepted by the handler", "if (m.commonDir === undefined || m.gitDirId === undefined)", "if (m.commonDir === undefined)", "an undefined gitDirId never equals the bound one, so the binding comparison refuses it with the same E_INVALID_ARGUMENT"],
  ["ctl", "inspect does not send gitDirId", "gitDirId: b.binding.gitDirId,\n", ""],
  ["msg", "register's gitDirId is optional", "    commonDir: absolutePathSchema,\n    gitDirId: gitDirIdSchema,\n    trusted", "    commonDir: absolutePathSchema,\n    gitDirId: gitDirIdSchema.optional(),\n    trusted"],
  ["msg", "the trust refine ignores gitDirId", " && m.trusted === (m.gitDirId !== undefined)", ""],
  ["msg", "any gitDirId text is accepted", "z.string().regex(/^[0-9]{1,30}:[0-9]{1,30}$/)", "z.string()"],
  ["msg", "N2 the wire allows more digits than the journal", "z.string().regex(/^[0-9]{1,30}:[0-9]{1,30}$/)", "z.string().regex(/^[0-9]{1,40}:[0-9]{1,40}$/)"],
  // describe.
  ["ctl", "D1 describe echoes the id", "ok: true, name: row.displayName, path: row.path, trusted: row.trusted };", "ok: true, name: row.displayName, path: row.path, trusted: row.trusted, projectId: m.projectId };"],
  ["ctl", "D2 an unknown id answers unavailable", "ok: false, code: \"E_NOT_FOUND\" });\n        const answer", "ok: false, code: \"E_UNAVAILABLE\" });\n        const answer"],
  ["ctl", "D3 describe reports a wrong trust", "path: row.path, trusted: row.trusted };", "path: row.path, trusted: true };"],
  ["ctl", "N3 an out-of-bounds described answer is sent (and dropped)", "if (!outboundMessageSchema.safeParse(answer).success)", "if (false)"],
  ["sup", "describe never reaches the host", `"projects.trust", "projects.describe"]`, `"projects.trust"]`],
];
runMutants({ root, files: F, tests: T, mutants: M });
