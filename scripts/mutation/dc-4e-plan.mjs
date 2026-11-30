// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the discard plan (DC-4e, first part): `ReviewSession.discardPlan` (packages/review/src/session.ts) and
// the selection resolver `build` and the discard share (packages/daemon-host/src/handlers/review-select.ts).
//
//   npm run build && node scripts/mutation/dc-4e-plan.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
// Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const R = `${root}/packages/review/dist`;
const H = `${root}/packages/daemon-host/dist`;
const F = { v: `${R}/src/session.js`, s: `${H}/src/handlers/review-select.js`, w: `${H}/src/handlers/review-view.js` };
const T = {
  v: [`${R}/test/real-discard-plan.test.js`],
  s: ["review-select", "review-hunks", "review-hunks-cases", "review-hunks-rules"].map((n) => `${H}/test/${n}.test.js`),
  w: ["review-select", "review-hunks", "review-hunks-cases", "review-hunks-rules"].map((n) => `${H}/test/${n}.test.js`),
};
const M = [
  // The plan.
  ["v", "a rename planned", 'if (f.status !== "M" || f.kind !== "text"', 'if (f.kind !== "text"'],
  ["v", "a binary file planned", 'f.status !== "M" || f.kind !== "text" || f.oldMode', 'f.status !== "M" || f.oldMode'],
  ["v", "a mode change planned", '|| f.oldMode !== f.newMode || !regular', "|| !regular"],
  ["v", "any mode taken for a regular file", "|| !regular.test(f.newMode)) {", ") {", "equivalent: the list sets kind text only for a regular blob mode (120000 is a symlink, 160000 a submodule), so the kind check refuses the same files"],
  ["v", "a whole-only file planned", 'if (loaded.kind !== "hunks")\n                throw invalid("this file offers only a whole-file decision", "no_hunks");', ""],
  ["v", "nothing to discard accepted", "if (ids.size === 0 || ids.size !== hunkIds.length)", "if (ids.size !== hunkIds.length)"],
  ["v", "a hunk named twice accepted", "if (ids.size === 0 || ids.size !== hunkIds.length)", "if (ids.size === 0)"],
  ["v", "a cut hunk discarded unacknowledged", "if (hunkTruncated(h, this.#limits) && !acked.has(id)) {", "if (false) {"],
  ["v", "an acknowledgement of anything accepted", "if (hunkTruncated(h, this.#limits) && !acked.has(id)) {", "if (hunkTruncated(h, this.#limits) && acked.size === 0) {"],
  ["v", "the selection kept instead of discarded", "loaded.hunks.filter((h) => !discard.has(h.index))", "loaded.hunks.filter((h) => discard.has(h.index))"],
  ["v", "a decision recorded by the plan", "return { bytes: new TextEncoder().encode(text), hunkCount: discard.size };", "this.#decisions.set(path, { whole: true, hunks: new Set(), ack: false, acked: new Set() });\n            return { bytes: new TextEncoder().encode(text), hunkCount: discard.size };"],
  ["v", "an old side that does not read back offered per hunk", "if (blobOid(oldText, f.oldOid.length) !== f.oldOid)\n            return fileLevel(\"not_reproducible\");", ""],
  ["v", "the old side hashed with SHA-1 always", "if (blobOid(oldText, f.oldOid.length) !== f.oldOid)", "if (blobOid(oldText, 40) !== f.oldOid)"],
  ["v", "a decision cleared by the plan", "const byId = new Map(", "this.#decisions.delete(path);\n            const byId = new Map("],
  ["v", "the plan encoded as latin1", "return { bytes: new TextEncoder().encode(text), hunkCount: discard.size };", "return { bytes: new Uint8Array(Buffer.from(text, \"latin1\")), hunkCount: discard.size };"],
  ["v", "an unusable or filtered file planned", "const f = this.#acceptable(path);\n            const regular", "const f = this.file(path);\n            const regular"],
  ["v", "the plan writes an object", "const kept = new Set(", "await this.#git([\"hash-object\", \"-w\", \"--stdin\"], { stdin: `${oldText}\n# a new object` });\n            const kept = new Set("],
  ["v", "a context line judged as cut", "if (hunkTruncated(h, this.#limits) && !acked.has(id)) {", "if (h.lines.some((l) => l.text.length > 2048) && !acked.has(id)) {"],
  // The shared resolver.
    ["s", "any branch taken as the workspace's", "round.branch !== ownBranch || ownBranch === undefined", "ownBranch === undefined"],
  ["s", "another version taken", "if (at.versionId !== item.versionId)", "if (false)"],
  ["s", "an unusable path accepted", "if (at.unsafe)", "if (false)"],
  ["s", "a cut hunk taken unacknowledged", "if (h.truncated && !acked.has(id))", "if (false)"],
  ["s", "a file shown whole selected by hunk ids", 'if (loaded.kind !== "hunks" || hunksView(', 'if (loaded.kind !== "hunks" || false && hunksView('],
  ["s", "a hunk not in the round taken", "if (h === undefined)", "if (false)"],
  ["s", "HEAD compared after the paths are checked", "if (round.head !== head)", "if (false)"],
  ["s", "the final cancellation dropped", "if (context.signal.aborted)\n        return cancelled();\n    return { round", "return { round"],
  ["s", "a failed journal answered as a conflict", "return fail(\"E_INTERNAL\", \"The review could not be completed.\");\n    }\n    if (!axisBranchSchema", "return fail(\"E_CONFLICT\", \"The review could not be completed.\");\n    }\n    if (!axisBranchSchema"],
  ["w", "a file of exactly 200 hunks shown whole", "if (hunks.length > MAX_HUNKS_REPLY_HUNKS)", "if (hunks.length >= MAX_HUNKS_REPLY_HUNKS)"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
