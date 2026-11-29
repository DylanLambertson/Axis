// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { z } from "zod";
import { countSchema, displayTextSchema, guarded } from "./guard.js";
import { MAX_STRING_BYTES } from "./limits.js";
import { projectIdSchema, relativePathSchema, workspaceIdSchema, type MethodSpec } from "./worktrees.js";

/**
 * `axis.files/1` (ticket DC-1a, docs/design/files-contract.md): read-only `list`, `stat` and `read` of a worktree for the
 * desktop user. The target names the root; the daemon resolves and admits it itself and never takes a root from the request.
 * Every refusal reason is in `FILES_REASONS`; a handler never answers `E_POLICY_DENIED` (section 5).
 *
 * Planned until DC-1a PR 5: listed in `plannedContracts`, so the schemas are tested but nothing serves them.
 */
export const FILES_CONTRACT = "axis.files" as const;
export const FILES_VERSION = 1 as const;

/** Bytes of a joined request path (UTF-8), segments in it, and bytes of one segment. */
export const MAX_FILES_PATH_BYTES = 4096;
export const MAX_FILES_PATH_SEGMENTS = 256;
export const MAX_FILES_SEGMENT_BYTES = 255;
/** Entries in one `list` reply. */
export const MAX_FILES_PAGE = 500;
/** UTF-8 bytes of `read`'s text: the protocol's per-string ceiling, so a reply is always representable. */
export const MAX_FILES_TEXT_BYTES = MAX_STRING_BYTES;
/** A raw sort key (section 3.7): 1,024 bytes; its base64url is at most 1,366 characters and a cursor at most 1,419. */
export const MAX_FILES_KEY_BYTES = 1024;
export const MAX_FILES_CURSOR = 1419;
export const FILES_CURSOR_RE = /^f1\.[0-9a-f]{32}\.[0-9a-f]{16}\.[A-Za-z0-9_-]{0,1366}$/;
/** `displayName` and rule labels. */
export const MAX_FILES_DISPLAY_NAME = 255;
export const MAX_FILES_RULE_LABEL = 64;
const MAX_RULES = 4;

const encoder = new TextEncoder();
const utf8 = (s: string): number => encoder.encode(s).length;
const hasLoneSurrogate = (s: string): boolean => /[\ud800-\udfff]/u.test(s.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ""));

/** A request path: the repository-relative rules, plus the byte, segment-count and segment-length bounds of section 3.1. */
export const filesPathSchema = relativePathSchema.refine(
  (p) =>
    utf8(p) <= MAX_FILES_PATH_BYTES &&
    !hasLoneSurrogate(p) &&
    p.split("/").length <= MAX_FILES_PATH_SEGMENTS &&
    p.split("/").every((seg) => utf8(seg) <= MAX_FILES_SEGMENT_BYTES),
  { message: "path too long or not well formed" },
);
/** `list` also takes `""`: the root. */
const listPathSchema = z.union([z.literal(""), filesPathSchema]);

/** Exactly one of a workspace and a project's local checkout. */
export const filesTargetSchema = z.union([z.strictObject({ workspaceId: workspaceIdSchema }), z.strictObject({ projectId: projectIdSchema })]);

/** Advisory freshness token (section 3.6): an opaque digest, never times or inode numbers. */
const versionSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** SHA-256 of exactly the bytes returned by a complete text read: the base a DC-1b save compares against. */
const contentDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const cursorSchema = z.string().max(MAX_FILES_CURSOR).regex(FILES_CURSOR_RE);
const rulesSchema = z.array(displayTextSchema(MAX_FILES_RULE_LABEL)).max(MAX_RULES);
/**
 * A name the client may send back: one segment that passes the request rules as a LATER segment of a path (section 3.1:
 * the no `:` or `-` rule is for the start of the whole path, so `-dash` is a valid name inside a directory). The handler
 * sends a name only when the joined request path passes `filesPathSchema`.
 */
const entryNameSchema = z.string().refine((n) => n !== "" && !n.includes("/") && filesPathSchema.safeParse(`d/${n}`).success, { message: "one segment" });

const entrySchema = z
  .strictObject({
    name: entryNameSchema.nullable(),
    displayName: displayTextSchema(MAX_FILES_DISPLAY_NAME),
    addressable: z.boolean(),
    kind: z.enum(["file", "dir", "symlink", "other"]),
    size: countSchema.max(Number.MAX_SAFE_INTEGER).optional(),
    executable: z.boolean().optional(),
    escapes: z.boolean().optional(),
    sensitive: z.boolean(),
    protectedPath: z.boolean(),
    protectedRules: rulesSchema,
  })
  .refine((e) => e.addressable === (e.name !== null), "addressable exactly when the name is sent")
  .refine((e) => e.kind === "file" || (e.size === undefined && e.executable === undefined), "size and executable are for files")
  .refine((e) => (e.kind === "symlink") === (e.escapes !== undefined), "escapes is for symlinks, always")
  .refine((e) => e.protectedPath === e.protectedRules.length > 0, "the protected flag and the rule names disagree");
export type FilesEntry = z.infer<typeof entrySchema>;

export const filesListRequestSchema = guarded(z.strictObject({ target: filesTargetSchema, path: listPathSchema, cursor: cursorSchema.optional() }));
export const filesListResponseSchema = guarded(z.strictObject({ entries: z.array(entrySchema).max(MAX_FILES_PAGE), nextCursor: cursorSchema.optional() }));

export const filesStatRequestSchema = guarded(z.strictObject({ target: filesTargetSchema, path: filesPathSchema }));
export const filesStatResponseSchema = guarded(
  z
    .strictObject({
      kind: z.enum(["file", "dir", "symlink", "other"]),
      size: countSchema.max(Number.MAX_SAFE_INTEGER),
      executable: z.boolean(),
      version: versionSchema,
      sensitive: z.boolean(),
      protectedPath: z.boolean(),
      protectedRules: rulesSchema,
      /** For a symlink only: whether its target lies inside the root. The target itself is never on the wire. */
      targetInside: z.boolean().optional(),
    })
    .refine((s) => (s.kind === "symlink") === (s.targetInside !== undefined), "targetInside is for symlinks, always")
    .refine((s) => s.protectedPath === s.protectedRules.length > 0, "the protected flag and the rule names disagree"),
);

export const filesReadRequestSchema = guarded(z.strictObject({ target: filesTargetSchema, path: filesPathSchema, reveal: z.literal(true).optional() }));
const textReadSchema = z
  .strictObject({
    kind: z.literal("text"),
    text: z.string().refine((t) => utf8(t) <= MAX_FILES_TEXT_BYTES, "text over the string ceiling"),
    size: countSchema.max(Number.MAX_SAFE_INTEGER),
    complete: z.boolean(),
    suspicious: z.boolean(),
    version: versionSchema,
    contentDigest: contentDigestSchema.optional(),
  })
  .refine((r) => r.complete === (r.contentDigest !== undefined), "a content digest exactly for a complete read")
  .refine((r) => !r.complete || utf8(r.text) === r.size, "a complete read returns every byte");
const binaryReadSchema = z.strictObject({ kind: z.literal("binary"), size: countSchema.max(Number.MAX_SAFE_INTEGER), version: versionSchema });
export const filesReadResponseSchema = guarded(z.union([textReadSchema, binaryReadSchema]));

/** `details.reason` by code (section 5). `E_UNAVAILABLE`, `E_CANCELLED` and `E_INTERNAL` carry none. */
export const FILES_REFUSALS = {
  E_NOT_FOUND: ["not_found"],
  E_CONFLICT: ["git_dir", "symlink_escape", "sensitive", "changed"],
  E_INVALID_ARGUMENT: ["invalid_path", "not_regular", "not_a_directory", "too_large", "bad_cursor", "name_too_long"],
} as const;
export const FILES_REASONS = [...FILES_REFUSALS.E_NOT_FOUND, ...FILES_REFUSALS.E_CONFLICT, ...FILES_REFUSALS.E_INVALID_ARGUMENT] as const;
export const filesReasonSchema = z.enum(FILES_REASONS);
export type FilesReason = z.infer<typeof filesReasonSchema>;

export const filesMethods = {
  list: { request: filesListRequestSchema, response: filesListResponseSchema, sideEffect: "read", tier: 0, idempotency: "none", timeoutMs: 15_000 },
  stat: { request: filesStatRequestSchema, response: filesStatResponseSchema, sideEffect: "read", tier: 0, idempotency: "none", timeoutMs: 15_000 },
  read: { request: filesReadRequestSchema, response: filesReadResponseSchema, sideEffect: "read", tier: 1, idempotency: "none", timeoutMs: 15_000 },
} as const satisfies Record<string, MethodSpec>;
export type FilesMethod = keyof typeof filesMethods;
