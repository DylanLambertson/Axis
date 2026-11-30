// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `axis.worktrees/1`'s discard methods (DC-4d; docs/design/discard-hunks.md section 2): discard hunks, restore a backup,
// release it (tier 4), and read the history. Additive methods of the contract (ADR 0003: within a major version, changes
// are additive only); planned, so no client can call one and no daemon serve one, until DC-4f serves them together.
//
// No path is on the wire: a selection names `axis.review/1`'s file, version and hunk ids, and a restore or release names a
// journalled operation. `fileId` is review's identity of a file (the SHA-256 of its repository path; see review-ids.ts:
// "an identity, not a secret"), so a history read carries it, as review's own replies do, and nothing else of the file:
// no path, though an unsalted hash of a path can be confirmed by guessing the path, and the history outlives the review
// round (the reads are user-only, never plugin or web).
import { z } from "zod";
import { challengeReferenceSchema } from "./challenge.js";
import { countSchema, guarded } from "./guard.js";
import { fileIdSchema } from "./review-ids.js";
import { hunkIdSchema, MAX_SELECTION_HUNK_IDS, versionIdSchema } from "./review-hunks.js";
import { objectIdSchema } from "./git.js";
import { workspaceIdSchema, type MethodSpec } from "./worktrees.js";

/** A journalled operation: 16 random bytes, base64url (the journal's OPERATION_ID). */
export const discardOperationIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
/** An opaque page position, checked by the journal (anything it refuses is `bad_cursor`). */
export const discardCursorSchema = z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/);

export const DISCARD_FILES_MAX = 200;
export const DISCARD_PAGE_MAX = 50;
const unique = (ids: readonly string[]): boolean => new Set(ids).size === ids.length;
const subset = (ids: readonly string[], of: readonly string[]): boolean => ids.every((id) => of.includes(id));
const fileIds = z.array(fileIdSchema).min(1).max(DISCARD_FILES_MAX).refine(unique, "duplicate file id");
const hunkIds = z.array(hunkIdSchema).max(200).refine(unique, "duplicate hunk id");
const fileIdList = z.array(fileIdSchema).max(DISCARD_FILES_MAX).refine(unique, "duplicate file id");

/**
 * One file of a discard: the hunks to discard, and among them the cut (`truncated`) ones the user acknowledged (section 6:
 * a selected truncated hunk that is not acknowledged refuses `truncated_hunk`; an acknowledged hunk that is not truncated
 * needs nothing and is ignored). An acknowledged hunk must be selected.
 */
const discardItemSchema = z
  .strictObject({ fileId: fileIdSchema, versionId: versionIdSchema, hunkIds: hunkIds.min(1), acknowledgedHunkIds: hunkIds.optional() })
  .refine((s) => (s.acknowledgedHunkIds ?? []).every((id) => s.hunkIds.includes(id)), "an acknowledged hunk is not selected");
const idsIn = (s: z.infer<typeof discardItemSchema>): number => s.hunkIds.length + (s.acknowledgedHunkIds?.length ?? 0);

// discardHunks (write, tier 2, project trust, idempotency required).
export const discardHunksRequestSchema = z.strictObject({
  id: workspaceIdSchema,
  head: objectIdSchema,
  selection: z
    .array(discardItemSchema)
    .min(1)
    .max(DISCARD_FILES_MAX)
    .refine((sel) => unique(sel.map((s) => s.fileId)), "duplicate file id")
    .refine((sel) => sel.reduce((n, s) => n + idsIn(s), 0) <= MAX_SELECTION_HUNK_IDS, "too many hunk ids"),
});
export const discardHunksResponseSchema = z.strictObject({
  operationId: discardOperationIdSchema,
  discarded: z.array(z.strictObject({ fileId: fileIdSchema, hunkIds: hunkIds.min(1) })).min(1).max(DISCARD_FILES_MAX).refine((d) => unique(d.map((x) => x.fileId)), "duplicate file id"),
  lostChange: fileIdList,
  secretInBackup: z.boolean(),
})
  // What was discarded is what was asked (at most 2,000 hunk ids), and a lost change is one of the discarded files.
  .refine((r) => r.discarded.reduce((n, d) => n + d.hunkIds.length, 0) <= MAX_SELECTION_HUNK_IDS, "too many hunk ids")
  .refine((r) => subset(r.lostChange, r.discarded.map((d) => d.fileId)), "a lost change outside the discarded files");

// restoreBackup (write, tier 2, project trust, idempotency required). acceptUncertain is only ever `true`.
export const restoreBackupRequestSchema = z.strictObject({ id: workspaceIdSchema, operationId: discardOperationIdSchema, fileIds, acceptUncertain: z.literal(true).optional() });
export const restoreBackupResponseSchema = z.strictObject({
  operationId: discardOperationIdSchema,
  restored: fileIdList.min(1),
  lostChange: fileIdList,
}).refine((r) => subset(r.lostChange, r.restored), "a lost change outside the restored files");

// releaseBackup (destructive, tier 4: challenge plus native confirmation, idempotency required), as finalise and remove.
export const releaseBackupRequestSchema = z.strictObject({
  id: workspaceIdSchema,
  operationId: discardOperationIdSchema,
  /** Present on the retry after the user approved the challenge. */
  approval: challengeReferenceSchema.optional(),
});
export const releaseBackupResponseSchema = z.strictObject({ released: z.literal(true) });

const FILE_STATES = ["pending", "replacing", "written", "possibly_written", "not_applied", "uncertain", "reserved", "restored", "restore_uncertain"] as const;
export const discardFileStateSchema = z.enum(FILE_STATES);
/** The states whose file may carry an observation (the journal's own rule; daemon-host pins it against the journal). */
export const OBSERVED_STATES = ["uncertain", "reserved", "restore_uncertain"] as const;
/** States only a discard's file holds (a restore's own files never are reserved or restored). */
const DISCARD_ONLY_STATES = ["reserved", "restored", "restore_uncertain"] as const;
export const discardOperationSummarySchema = z
  .strictObject({
    operationId: discardOperationIdSchema,
    kind: z.enum(["discard", "restore"]),
    state: z.enum(["open", "done", "partial", "reconciled"]),
    sourceOperationId: discardOperationIdSchema.optional(),
    fileCount: countSchema.min(1).max(DISCARD_FILES_MAX),
    counts: z.strictObject(Object.fromEntries(FILE_STATES.map((s) => [s, countSchema.max(DISCARD_FILES_MAX).optional()])) as Record<(typeof FILE_STATES)[number], z.ZodOptional<z.ZodNumber>>),
    secretInBackup: z.boolean(),
    release: z.enum(["none", "pending", "done"]),
  })
  // Every file holds exactly one state; a restore names its source and holds no discard-only state; a discard names none.
  .refine((s) => Object.values(s.counts).reduce<number>((n, c) => n + (c ?? 0), 0) === s.fileCount, "the counts are not the files")
  .refine((s) => (s.kind === "restore") === (s.sourceOperationId !== undefined), "a restore names its source, a discard none")
  .refine((s) => s.sourceOperationId !== s.operationId, "a restore is not its own source")
  .refine((s) => s.kind === "discard" || DISCARD_ONLY_STATES.every((k) => (s.counts[k] ?? 0) === 0), "a restore's own file is never reserved or restored");

// discardOperations (read, tier 0): newest first, at most 50 a page.
export const discardOperationsRequestSchema = z.strictObject({ id: workspaceIdSchema, cursor: discardCursorSchema.optional() });
export const discardOperationsResponseSchema = z.strictObject({ operations: z.array(discardOperationSummarySchema).max(DISCARD_PAGE_MAX).refine((ops) => unique(ops.map((o) => o.operationId)), "duplicate operation id"), nextCursor: discardCursorSchema.optional() });

// discardOperation (read, tier 0): one operation and its files (at most 200, at most 5 values each).
export const discardOperationRequestSchema = z.strictObject({ id: workspaceIdSchema, operationId: discardOperationIdSchema });
export const discardOperationResponseSchema = z.strictObject({
  summary: discardOperationSummarySchema,
  files: z
    .array(
      z
        .strictObject({ fileId: fileIdSchema, state: discardFileStateSchema, consistentWith: z.enum(["after", "before", "neither"]).optional(), observedAt: countSchema.optional() })
        // An observation, both its parts together, on a file the journal keeps one for: settled uncertain, a restore's
        // uncertain outcome, and a file reserved from either (its observation is kept while reserved).
        .refine((f) => (f.consistentWith === undefined) === (f.observedAt === undefined), "an observation is both parts")
        .refine((f) => f.consistentWith === undefined || (OBSERVED_STATES as readonly string[]).includes(f.state), "only an uncertain file is observed"),
    )
    .max(DISCARD_FILES_MAX)
    .refine((fs) => unique(fs.map((f) => f.fileId)), "duplicate file id"),
})
  // The files are the summary's: every file listed (at most 200, so never paged), each state counted as it is listed
  // (with the summary's own sum, that makes the files exactly fileCount).
  .refine((d) => FILE_STATES.every((k) => (d.summary.counts[k] ?? 0) === d.files.filter((f) => f.state === k).length), "the files disagree with the counts");

/**
 * The closed reasons each method can answer, by error code (section 10.4, with `workspace_not_ready` for a workspace that
 * is finalised, removing or unknown: one answer, so no id is probed). A pending release answers `backup_released`: gone or
 * going is one answer. The core's `journal_refused` and `not_allowed` are never on the wire: past the schemas they are
 * defects, answered `E_INTERNAL`.
 */
export const DISCARD_HUNKS_REASONS = {
  E_CONFLICT: ["head_moved", "not_head", "selection_stale", "changed", "not_hunk_discardable", "unsupported_conversion", "unsafe_path", "filtered_path", "symlink", "alias", "hard_link", "not_owned", "not_writable", "truncated_hunk", "run_active", "backup_refused", "backup_quota", "operation_busy", "workspace_not_ready", "untrusted"],
  E_NOT_FOUND: ["file_not_found"],
  E_INVALID_ARGUMENT: ["no_hunks"],
} as const;
export const RESTORE_BACKUP_REASONS = {
  E_CONFLICT: ["changed", "unsafe_path", "symlink", "alias", "hard_link", "not_owned", "not_writable", "run_active", "backup_missing", "backup_released", "already_restored", "not_applied", "uncertain_needs_decision", "operation_busy", "backup_quota", "workspace_not_ready", "untrusted"],
  E_NOT_FOUND: ["file_not_found", "operation_not_found"],
} as const;
export const RELEASE_BACKUP_REASONS = { E_CONFLICT: ["operation_busy", "workspace_not_ready"], E_NOT_FOUND: ["operation_not_found"] } as const;
/** The reads answer for any workspace the journal knows (a finalised or removing one's history stays readable until removal prunes it); an unknown one is `workspace_not_ready`. */
export const DISCARD_OPERATIONS_REASONS = { E_CONFLICT: ["workspace_not_ready"], E_INVALID_ARGUMENT: ["bad_cursor"] } as const;
export const DISCARD_OPERATION_REASONS = { E_CONFLICT: ["workspace_not_ready"], E_NOT_FOUND: ["operation_not_found"] } as const;

/**
 * A failure after a discard's or restore's first `replacing` mark answers its closed reason only (the daemon's error
 * details allow a reason, never ids). Which operation and which files: the recovery reads, `discardOperations` and
 * `discardOperation`, name them by review's `fileId`.
 */

export const discardHunksRequest = guarded(discardHunksRequestSchema);
export const discardHunksResponse = guarded(discardHunksResponseSchema);
export const restoreBackupRequest = guarded(restoreBackupRequestSchema);
export const restoreBackupResponse = guarded(restoreBackupResponseSchema);
export const releaseBackupRequest = guarded(releaseBackupRequestSchema);
export const releaseBackupResponse = guarded(releaseBackupResponseSchema);
export const discardOperationsRequest = guarded(discardOperationsRequestSchema);
export const discardOperationsResponse = guarded(discardOperationsResponseSchema);
export const discardOperationRequest = guarded(discardOperationRequestSchema);
export const discardOperationResponse = guarded(discardOperationResponseSchema);

/**
 * The methods, PLANNED in contracts.ts (`plannedContracts`, `axis.worktrees/1` split by method) until DC-4f serves them. Tiers (section 7): the discard and the restore at 2 with
 * project trust, the release at 4 (a native confirmation exists only at tier 4 and above), the reads at 0. Idempotency
 * (packages/daemon/src/pipeline.ts, step 3): a replay with the same key returns the stored reply without running the
 * handler again (so a release's approval is never consumed twice); the same key while the first call runs answers
 * `E_CONFLICT` (`in-progress`); the same key with a different request answers `E_IDEMPOTENCY_CONFLICT`; a tier 4 replay
 * from another connection asks the approval again and then returns the stored reply.
 */
export const worktreesDiscardMethods = {
  discardHunks: { request: discardHunksRequest, response: discardHunksResponse, sideEffect: "write", tier: 2, idempotency: "required", timeoutMs: 30_000 },
  restoreBackup: { request: restoreBackupRequest, response: restoreBackupResponse, sideEffect: "write", tier: 2, idempotency: "required", timeoutMs: 30_000 },
  releaseBackup: { request: releaseBackupRequest, response: releaseBackupResponse, sideEffect: "destructive", tier: 4, idempotency: "required", timeoutMs: 30_000, approvalSpend: "in-handler" },
  discardOperations: { request: discardOperationsRequest, response: discardOperationsResponse, sideEffect: "read", tier: 0, idempotency: "none", timeoutMs: 10_000 },
  discardOperation: { request: discardOperationRequest, response: discardOperationResponse, sideEffect: "read", tier: 0, idempotency: "none", timeoutMs: 10_000 },
} as const satisfies Record<string, MethodSpec>;
