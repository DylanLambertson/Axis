// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for a workspace removal's erase of its discard backups (DC-4f, third part): the release's removal path,
// the removal token, the erase and its recovery, `remove` in the worktrees service, its content hook and dialog line.
//
//   npm run build && node scripts/mutation/dc-4f-removal.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const F = {
  r: `${D}/src/discard/release.js`,
  t: `${D}/src/discard/removal-token.js`,
  m: `${D}/src/discard/removal.js`,
  v: `${D}/src/discard/removal-recovery.js`,
  s: `${D}/src/worktrees/service.js`,
  k: `${D}/src/worktrees/hooks.js`,
  w: `${D}/src/gate/worktrees-confirm.js`,
  y: `${D}/src/gate/summary.js`,
  q: `${D}/src/worktrees/removal-proof.js`,
};
const REMOVAL = ["discard-removal", "discard-removal-crash"].map((n) => `${D}/test/${n}.test.js`);
const REMOVE = ["worktrees-remove-discard", "worktrees-remove", "worktrees-unit"].map((n) => `${D}/test/${n}.test.js`);
const T = { q: [`${D}/test/worktrees-remove-discard.test.js`], r: REMOVAL, t: REMOVAL, m: REMOVAL, v: REMOVAL, s: REMOVE, k: REMOVE, w: REMOVE, y: [`${D}/test/worktrees-unit.test.js`, `${D}/test/worktrees-remove-discard.test.js`] };
const M = [
  // The release's removal path.
  ["r", "any authority accepted", "if (actor === undefined)\n                    throw discardError(\"not_allowed\");", ""],
  ["r", "the workspace not re-read as REMOVING in the intent", "if (journal.getWorkspace(workspaceId)?.state !== \"REMOVING\")\n                        throw discardError(\"workspace_not_ready\");", ""],
  ["r", "a released operation released again", "if (now === \"done\")\n                        return \"skipped\";\n                    if (now === \"pending\")", "if (now === \"pending\")"],
  ["r", "a recorded intent recorded again", "if (now === \"pending\")\n                        return \"completed\";", ""],
  ["r", "a start row for an operation without bytes", "if (holds)\n                        row(workspaceId, op, \"start\", actor);", "row(workspaceId, op, \"start\", actor);"],
  ["r", "a done row for an operation without bytes", "if (rows)\n                row(", "row("],
  ["r", "the deletion skipped", "if (recorded !== \"skipped\")\n                    await complete(op, actor, holds);", ""],
  // The token.
  ["t", "a token for another workspace accepted", "return authority.workspaceId === workspaceId ? \"user\" : undefined;", "return \"user\";"],
  ["t", "an ended or forged token accepted", " || !live.has(authority))", ")"],
  ["t", "recovery's authority refused", "if (authority === RECOVERY)\n        return \"daemon\";", ""],
  // The erase.
  ["m", "no live settlement first", "await deps.settlement.settleWorkspace(workspaceId, () => deps.running.has(workspaceId));", ""],
  ["m", "the release loop's budget ignored", "if (signal.aborted || now() >= ends)\n                return out(false, released, pruned);\n            const r = ", "const r = "],
  ["m", "the prune loop skipped", "const unit = journal.discardReads.pruneOldestUnit(workspaceId);", "const unit = undefined;"],
  ["m", "an unpruned history answered done", "if (journal.discardReads.list(workspaceId, { limit: 1 }).items.length > 0)", "if (false)"],
  ["m", "the token left live after the erase", "endRemovalToken(token);", ""],
  ["m", "a skipped operation counted as released", "if (r !== \"skipped\")\n                released++;", "released++;"],
  // Recovery.
  ["v", "an unfinished erase recorded REMOVED", "if (!erased.done) {", "if (false) {"],
  // remove.
  ["s", "a running discard not refusing the removal", "if (deps.discardRemoval?.busy(ws.id) === true)", "if (false)", "equivalent: remove's content hook makes the same check under the same project mutex right before the handler runs (the gate spends in between, under that lock), so it always refuses first; this second check is defence in depth"],
  ["s", "a stopped removal answered as cleaned", "if (!erased.done)", "if (false)"],
  ["s", "a REMOVING workspace not resumable", "if (ws.state !== \"FINALISED\" && ws.state !== \"REMOVING\")", "if (ws.state !== \"FINALISED\")"],
  ["s", "changed counts not refused at REMOVING", "if (now.operations !== confirmed.operations || now.bytes !== confirmed.bytes)", "if (false)"],
  // The hook and the dialog.
  ["k", "the counts left out of the digest", "removeDigest(ws.id, ws.state, scan.fingerprint, kept.operations, kept.bytes)", "removeDigest(ws.id, ws.state, scan.fingerprint, 0, 0)"],
  ["k", "a REMOVING workspace refused by the hook", "if (needs === \"FINALISED\" && ws.state === \"REMOVING\")", "if (false)"],
  ["k", "the counts not handed to remove", "deps.confirmCounts?.(ws.id, kept);", ""],
  ["k", "a long branch part not cut", "return `${count} ${kept}\u2026`;", "return `${count} ${clean}`;"],
  ["w", "remove's token bound to the digest, not the scan", "input.method === \"remove\" ? (notes.fingerprint(content) ?? content.contentDigest) : content.contentDigest", "content.contentDigest"],
  ["y", "remove's line cut at 80", "(WIDE_LINE.has(action) ? NATIVE_SUMMARY_MAX : undefined)", "undefined"],
  ["k", "a running discard refused only after the spend", "if (needs === \"FINALISED\" && deps.discardBusy?.(ws.id) === true)", "if (false)"],
  ["q", "a path that exists taken as removed", "if (!absent)\n        return false;", ""],
  ["q", "a worktree git still lists taken as removed", "return !listed.some((w) => path.resolve(w.path) === target);", "return true;"],
  ["v", "recovery erasing without the proof", "if (!(await deps.gitRemovalDone(now))) {", "if (false) {"],
  ["v", "one failing workspace stopping recovery", "failed.push(ws.id);", "throw new Error(\"recovery stopped\");"],
  ["v", "recovery not re-reading the state under the mutex", "if (now?.state !== \"REMOVING\")\n                    return;", ""],
  ["s", "a resume skipping git's removal without the proof", "if (await gitRemovalDone({ journal, manager }, ws))\n                        return undefined;", "return undefined;"],
  ["s", "a failure after the erase started sent back to FINALISED", "const intact = !erasing && (await", "const intact = (await"],
  ["k", "the hook taking a missing worktree as removed", "if (await gitRemovalDone(deps, ws))\n                        return undefined;", "return undefined;"],
  ["k", "the state left out of the digest", "removeDigest(ws.id, ws.state, scan.fingerprint", "removeDigest(ws.id, \"FINALISED\", scan.fingerprint"],
  ["k", "an unsafe branch part kept", "|| UNSAFE_REST.test(clean))", ")"],
  ["m", "an unprunable history answered as busy", "throw worktreeFailure(\"E_CONFLICT\", \"history_stuck\");", "throw worktreeFailure(\"E_CONFLICT\", \"operation_busy\");"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
