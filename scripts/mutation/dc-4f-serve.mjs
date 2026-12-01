// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the discard methods' composition and serving (DC-4f, fourth part): one of each per host, readiness
// before every answer, the shared files call limit and its E_BACKPRESSURE, remove's readiness, the proof's moved-worktree
// checks, the REMOVING list state, the release's content hook and handler, the line's invisible characters and the policy.
//
//   npm run build && node scripts/mutation/dc-4f-serve.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const F = {
  c: `${D}/src/compose-discard.js`,
  f: `${D}/src/bindings/discard-fs.js`,
  h: `${D}/src/discard/handler-common.js`,
  w: `${D}/src/discard/wire.js`,
  d: `${D}/src/worktrees/discard-ready.js`,
  k: `${D}/src/worktrees/hooks.js`,
  s: `${D}/src/worktrees/service.js`,
  q: `${D}/src/worktrees/removal-proof.js`,
  i: `${D}/src/worktrees/info.js`,
  x: `${D}/src/discard/release-content.js`,
  y: `${D}/src/discard/release-handler.js`,
  p: `${D}/src/policy/rules.js`,
};
const t = (...names) => names.map((n) => `${D}/test/${n}.test.js`);
const COMPOSED = t("compose-discard", "discard-composed-e2e");
const BUSY = t("discard-handler-replay");
const REMOVE = t("worktrees-remove-discard", "worktrees-unit");
const RELEASE = t("discard-release-lock", "discard-release-handler", "compose-discard");
const T = { c: COMPOSED, f: BUSY, h: BUSY, w: BUSY, d: REMOVE, k: REMOVE, s: REMOVE, q: REMOVE, i: REMOVE, x: RELEASE, y: RELEASE, p: t("policy/policy") };
const M = [
  // The composition: readiness before every answer, the gated marks, the one mutex and limit, the start's order.
  ["c", "the five answering once the store is open, before recovery ends", "live === undefined || readiness() !== \"ready\" ?", "live === undefined ?"],
  ["c", "the two writes not marked gated", "GATED_WRITES.has(m) ? projectGated(h) : h", "h"],
  ["c", "every method marked gated", "GATED_WRITES.has(m) ? projectGated(h) : h", "projectGated(h)"],
  ["c", "the release's hook ready regardless", "ready: () => readiness() === \"ready\"", "ready: () => true"],
  ["c", "remove's removal not busy before ready", "busy: (id) => (live === undefined ? true :", "busy: (id) => (live === undefined ? false :"],
  ["c", "served twice", "if (served)", "if (false)"],
  ["c", "ready without the settlement's start", "await settlement.start(stop.signal);", ""],
  ["c", "interrupted removals not recovered at start", "await recoverRemovals({", "false && await recoverRemovals({"],
  ["c", "the removal given to remove on every platform", "linux ? { mutex, discardRemoval: removal, discardReady: readiness } : { mutex }", "{ mutex, discardRemoval: removal, discardReady: readiness }"],
  ["c", "remove not given the readiness", "discardRemoval: removal, discardReady: readiness } :", "discardRemoval: removal } :"],
  ["c", "a files limit of its own", "limit: s.filesLimit,", "limit: new s.filesLimit.constructor(),"],
  // The shared limit full: a bare E_BACKPRESSURE before any effect.
  ["f", "a full limit answered unavailable", "\"budget\" ? \"busy\" : \"unavailable\"", "\"budget\" ? \"unavailable\" : \"unavailable\""],
  ["h", "busy mapped to unavailable", "if (e.reason === \"busy\")", "if (false)"],
  ["w", "E_BACKPRESSURE not passed on bare", "code === \"E_BACKPRESSURE\" || ", ""],
  // remove's readiness.
  ["d", "readiness never refusing", "if (now === \"ready\")", "if (true)"],
  ["d", "a failed start answered as starting", "now === \"failed\" ? \"discard_store_unavailable\" : \"discard_starting\"", "\"discard_starting\""],
  ["k", "the hook not checking readiness", "assertDiscardReady(deps.discardReady);", ""],
  ["s", "remove itself not checking readiness", "assertDiscardReady(deps.discardReady); //", "//"],
  // The proof: a moved worktree is still present.
  ["q", "the admin directories not read", "if (await adminHolds(", "if (false && await adminHolds("],
  ["q", "this workspace's admin id not matched", "if (held === id)", "if (false)"],
  ["q", "a moved worktree's branch not matched", "(w.branch !== null && branchName(w.branch) === ws.branch) ||", "false ||"],
  ["q", "a moved worktree's managed id not matched", " || (w.id !== null && w.id === ws.id)", ""],
  ["q", "paths compared case-sensitively", ".normalize(\"NFC\").toLowerCase()", ".normalize(\"NFC\")"],
  ["i", "REMOVING not sent in the list", " || state === \"REMOVING\")", ")"],
  ["k", "invisible characters kept in the branch part", "\\p{Default_Ignorable_Code_Point}\\p{Noncharacter_Code_Point}", ""],
  // The release's content hook and handler.
  ["x", "the hook answering while not ready", "if (!deps.ready())", "if (false)"],
  ["x", "the digest without the bytes", "JSON.stringify({ workspaceId, operationId, fileCount, bytes })", "JSON.stringify({ workspaceId, operationId, fileCount })"],
  ["x", "the digest without the file count", "JSON.stringify({ workspaceId, operationId, fileCount, bytes })", "JSON.stringify({ workspaceId, operationId, bytes })"],
  ["y", "the covered target not checked", " || covered.target !== `workspace:${workspaceId}`", ""],
  ["y", "the handler taking the exclusive lock under the hook's hold", "deps.mutex.run(ws.projectId, () => underMutex", "deps.mutex.exclusive(ws.projectId, () => underMutex"],
  // The policy: the release is not gated (a decision).
  ["p", "the release gated by project trust", "\"axis.worktrees/1.releaseBackup\": userRule(4)", "\"axis.worktrees/1.releaseBackup\": userRule(4, \"project\")"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
