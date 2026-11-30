// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the discard methods' protocol layer (DC-4d): the planned method table, the request bounds, the reply
// limits, the closed reasons at the wire and the planned policy rows.
//
//   npm run build && node scripts/mutation/dc-4d-protocol.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
// Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const P = `${root}/packages/protocol/dist`;
const H = `${root}/packages/daemon-host/dist`;
const F = { d: `${P}/src/worktrees-discard.js`, c: `${P}/src/contracts.js`, w: `${H}/src/discard/wire.js`, n: `${H}/src/policy/planned.js`, u: `${H}/src/policy/plugin-rules.js` };
const PT = [`${P}/test/worktrees-discard.test.js`, `${P}/test/registry.test.js`];
const HT = [`${H}/test/discard-wire.test.js`, `${H}/test/policy/git-review.test.js`];
const T = { d: PT, c: PT, w: HT, n: HT, u: HT };
const M = [
  ["d", "the release lowered to tier 3", 'sideEffect: "destructive", tier: 4, idempotency: "required"', 'sideEffect: "destructive", tier: 3, idempotency: "required"'],
  ["d", "acceptUncertain as any boolean", "acceptUncertain: z.literal(true).optional()", "acceptUncertain: z.boolean().optional()"],
  ["d", "an acknowledged hunk need not be selected", '.refine((s) => (s.acknowledgedHunkIds ?? []).every((id) => s.hunkIds.includes(id)), "an acknowledged hunk is not selected")', ""],
  ["d", "no 2,000-id bound", '.refine((sel) => sel.reduce((n, s) => n + idsIn(s), 0) <= MAX_SELECTION_HUNK_IDS, "too many hunk ids")', ""],
  ["d", "a restore naming a file twice", "z.array(fileIdSchema).min(1).max(DISCARD_FILES_MAX).refine(unique, \"duplicate file id\")", "z.array(fileIdSchema).min(1).max(DISCARD_FILES_MAX)"],
  ["d", "a page of 51 summaries", "z.array(discardOperationSummarySchema).max(DISCARD_PAGE_MAX)", "z.array(discardOperationSummarySchema).max(DISCARD_PAGE_MAX + 1)"],
  ["d", "counts that need not be the files", '.refine((s) => Object.values(s.counts).reduce((n, c) => n + (c ?? 0), 0) === s.fileCount, "the counts are not the files")', ""],
  ["d", "a restore without its source", '.refine((s) => (s.kind === "restore") === (s.sourceOperationId !== undefined), "a restore names its source, a discard none")', ""],
  ["d", "an observation of any file", '.refine((f) => f.consistentWith === undefined || f.state === "uncertain" || f.state === "restore_uncertain", "only an uncertain file is observed")', ""],
  ["c", "the discard methods served", "    [`${WORKTREES_CONTRACT}/${WORKTREES_VERSION}`]: frozen(worktreesMethods),", "    [`${WORKTREES_CONTRACT}/${WORKTREES_VERSION}`]: frozen({ ...worktreesMethods, ...worktreesDiscardMethods }),"],
  ["w", "a pending release told apart from a released one", 'release_pending: { code: "E_CONFLICT", reason: "backup_released" },', 'release_pending: { code: "E_CONFLICT", reason: "release_pending" },'],
  ["w", "a schema refusal passed off as a conflict", 'journal_refused: { code: "E_INTERNAL" },', 'journal_refused: { code: "E_CONFLICT", reason: "operation_busy" },'],
  ["w", "a handler's own reason lost", "WIRE_REASONS.get(reason) === e.code", "false"],
  ["w", "a cancel made a defect", 'e.code === "E_UNAVAILABLE" || e.code === "E_CANCELLED"', 'e.code === "E_UNAVAILABLE"'],
  ["n", "the release's planned row at tier 3", '"axis.worktrees/1.releaseBackup": userRule(4),', '"axis.worktrees/1.releaseBackup": userRule(3),'],
  ["u", "the release left off the plugin deny list", '    "axis.worktrees/1.releaseBackup",\n', ""],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 600_000 });
