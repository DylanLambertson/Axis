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
  ["d", "a restored file observed", 'export const OBSERVED_STATES = ["uncertain", "reserved", "restore_uncertain"];', 'export const OBSERVED_STATES = ["uncertain", "reserved", "restore_uncertain", "restored"];'],
  ["d", "a reserved file's observation refused", 'export const OBSERVED_STATES = ["uncertain", "reserved", "restore_uncertain"];', 'export const OBSERVED_STATES = ["uncertain", "restore_uncertain"];'],
  ["d", "acknowledgements not counted toward 2,000", "const idsIn = (s) => s.hunkIds.length + (s.acknowledgedHunkIds?.length ?? 0);", "const idsIn = (s) => s.hunkIds.length;"],
  ["d", "a restore taking unknown keys", "export const restoreBackupRequestSchema = z.strictObject(", "export const restoreBackupRequestSchema = z.object("],
  ["d", "a reply cursor unbounded", "nextCursor: discardCursorSchema.optional() })", "nextCursor: z.string().optional() })"],
  ["d", "an observation of any file", '.refine((f) => f.consistentWith === undefined || OBSERVED_STATES.includes(f.state), "only an uncertain file is observed")', ""],
  ["d", "a pending file observed", "export const OBSERVED_STATES = [\"uncertain\", \"reserved\", \"restore_uncertain\"];", "export const OBSERVED_STATES = [\"uncertain\", \"reserved\", \"restore_uncertain\", \"pending\"];"],
  ["d", "a discarded file twice", ".max(DISCARD_FILES_MAX).refine((d) => unique(d.map((x) => x.fileId)), \"duplicate file id\")", ".max(DISCARD_FILES_MAX)"],
  ["d", "nothing discarded accepted", "hunkIds: hunkIds.min(1) })).min(1).max(DISCARD_FILES_MAX)", "hunkIds: hunkIds.min(1) })).max(DISCARD_FILES_MAX)"],
  ["d", "a discard reply over 2,000 ids", ".refine((r) => r.discarded.reduce((n, d) => n + d.hunkIds.length, 0) <= MAX_SELECTION_HUNK_IDS, \"too many hunk ids\")", ""],
  ["d", "a lost change outside the discarded files", "subset(r.lostChange, r.discarded.map((d) => d.fileId))", "true"],
  ["d", "nothing restored accepted", "restored: fileIdList.min(1),", "restored: fileIdList,"],
  ["d", "a lost change outside the restored files", "subset(r.lostChange, r.restored)", "true"],
  ["d", "a restore its own source", "s.sourceOperationId !== s.operationId", "true"],
  ["d", "an operation twice in a page", ".refine((ops) => unique(ops.map((o) => o.operationId)), \"duplicate operation id\")", ""],
  ["d", "files disagreeing with the counts", "FILE_STATES.every((k) => (d.summary.counts[k] ?? 0) === d.files.filter((f) => f.state === k).length)", "true"],
  ["c", "the discard methods served", "    [`${WORKTREES_CONTRACT}/${WORKTREES_VERSION}`]: frozen(worktreesMethods),", "    [`${WORKTREES_CONTRACT}/${WORKTREES_VERSION}`]: frozen({ ...worktreesMethods, ...worktreesDiscardMethods }),"],
  ["w", "a pending release told apart from a released one", 'release_pending: { code: "E_CONFLICT", reason: "backup_released" },', 'release_pending: { code: "E_CONFLICT", reason: "release_pending" },'],
  ["w", "a schema refusal passed off as a conflict", 'journal_refused: { code: "E_INTERNAL" },', 'journal_refused: { code: "E_CONFLICT", reason: "operation_busy" },'],
  ["w", "another method's reason accepted", "table.get(reason) === code", "[...Object.values(BY_METHOD)].some((t) => t.get(reason) === code)"],
  ["w", "a core reason outside the method's table accepted", "w.reason !== undefined && table.get(w.reason) === w.code", "w.reason !== undefined"],
  ["w", "a code outside the closed list passed", 'typeof code === "string" && CODES_ON_WIRE.has(code)', 'typeof code === "string"'],
  ["w", "a cancel made a defect", 'code === "E_UNAVAILABLE" || code === "E_CANCELLED"', 'code === "E_UNAVAILABLE"'],
  ["w", "a cancel keeping its detail", "answer = new DaemonError(code, MESSAGES[code]);", "answer = new DaemonError(code, MESSAGES[code], e.detail);"],
  ["w", "a handler's own message passed on", "answer = new DaemonError(code, MESSAGES[code], { reason });", "answer = new DaemonError(code, e.message, { reason });"],
  ["w", "a reason under another code accepted", "table.get(reason) === code", "table.has(reason)"],
  ["w", "the release answering the restore's table", "releaseBackup: RELEASE_BACKUP_REASONS,", "releaseBackup: RESTORE_BACKUP_REASONS,"],
  ["w", "the handler path re-reading the code", "table.get(reason) === code) {", "table.get(reason) === e.code) {"],
  ["w", "a cancel carrying a core reason answered by the reason", "if (code === \"E_UNAVAILABLE\" || code === \"E_CANCELLED\") {", "if ((code === \"E_UNAVAILABLE\" || code === \"E_CANCELLED\") && !(typeof reason === \"string\" && Object.prototype.hasOwnProperty.call(CORE_TO_WIRE, reason))) {"],
  ["n", "the release's planned row at tier 3", '"axis.worktrees/1.releaseBackup": userRule(4),', '"axis.worktrees/1.releaseBackup": userRule(3),'],
  ["u", "the release left off the plugin deny list", '    "axis.worktrees/1.releaseBackup",\n', ""],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 600_000 });
