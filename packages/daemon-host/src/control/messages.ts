// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  boundedJsonSchema,
  chainHeadSchema,
  challengeIdSchema,
  contractIdSchema,
  displayTextSchema,
  errorCodeSchema,
  protocolVersionSchema,
  reasonCodeSchema,
} from "@axis/protocol";
import { secretsRequestSchemas, secretsResultSchema } from "./secrets-messages.js";

/**
 * The control plane (design section 6.3): every message between the supervisor and the host is one of these strict
 * schemas, and everything on the channel is supervisor-authenticated by construction. A client's byte stream is
 * never parsed as a control message. `type` selects the schema; an unknown `type` or key refuses the message.
 * Requests that expect an answer carry a `requestId` and the answer carries the same one.
 */

/** Largest control message the host reads (the mux checks it before any schema runs). */
export const MAX_CONTROL_BYTES = 262_144;

export const requestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const scopeIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/);
/** The id of one virtual connection on a multiplexed channel. */
export const cidSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
/** The native-confirmation secret (`takeNativeProof`) as the supervisor sees it. */
const proofSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
const MAX_PATH_CHARS = 4096;

/** The settings the host may ask main for (design 6.3, `settings.get`). */
export const SETTING_KEYS = ["axis.cliAgents", "axis.git.runHooks"] as const;
export const settingKeySchema = z.enum(SETTING_KEYS);
export type SettingKey = z.infer<typeof settingKeySchema>;

/**
 * What the supervisor attaches to a connection: the identity it vouches for, when, and the MAC over both
 * (`attestation.ts`). The identity is checked by the verifier with the daemon's `identitySchema`, not here.
 */
export const attestationSchema = z.strictObject({
  identity: z.record(z.string().max(64), boundedJsonSchema),
  issuedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  mac: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type Attestation = z.infer<typeof attestationSchema>;

export const initMessageSchema = z.strictObject({
  type: z.literal("init"),
  /** Parsed by `parseHostConfig`, which owns the schema and registers the key with the redactor. */
  config: z.record(z.string().max(64), z.unknown()),
});

export const connectMessageSchema = z.strictObject({
  type: z.literal("connect"),
  /** Present on a multiplexed channel; absent when a port is transferred with the message (Electron). */
  cid: cidSchema.optional(),
  attestation: attestationSchema,
});

export const anchorResultSchema = z.strictObject({
  type: z.literal("anchor.result"),
  requestId: requestIdSchema,
  anchor: chainHeadSchema.nullable(),
});

export const anchorAckSchema = z.strictObject({ type: z.literal("anchor.ack"), seq: z.number().int().min(1) });

export const nativeResultSchema = z.strictObject({
  type: z.literal("native.result"),
  challengeId: challengeIdSchema,
  proof: proofSchema,
  confirmed: z.boolean(),
  windowId: scopeIdSchema,
});

export const trustResultSchema = z.strictObject({
  type: z.literal("trust.result"),
  requestId: requestIdSchema,
  trusted: z.boolean(),
});

export const trustSetSchema = z.strictObject({
  type: z.literal("trust.set"),
  windowId: scopeIdSchema,
  workspaceId: scopeIdSchema.optional(),
  trusted: z.boolean(),
});

export const settingsResultSchema = z.strictObject({
  type: z.literal("settings.result"),
  requestId: requestIdSchema,
  key: settingKeySchema,
  /** `null` when the user has not set it. Validated by the caller with the owning package's schema. */
  value: boundedJsonSchema,
});

const absolutePathSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_CHARS)
  .refine((p) => !p.includes("\0") && isAbsolute(p), "absolute path required");

/**
 * The project messages (docs/design/project-registration-and-trust.md §5.1). Main sends them only after its own native dialog;
 * the host re-derives every binding itself. `commonDir` is the repository's `.git` as main's inspection showed it.
 */
/**
 * The repository's `.git` identity, `<dev>:<ino>` (`projects/binding.ts`). OS-3b: main echoes the inspected value at register
 * and at a trust grant, so a `.git` swapped between main's dialog and the write (the same path, a new inode) is refused.
 */
// The journal's own bound (records.ts GIT_DIR_ID): a 64-bit device or inode is at most 20 digits.
export const gitDirIdSchema = z.string().regex(/^[0-9]{1,30}:[0-9]{1,30}$/);

export const projectsInspectSchema = z.strictObject({ type: z.literal("projects.inspect"), requestId: requestIdSchema, path: absolutePathSchema });
export const projectsRegisterSchema = z.strictObject({
  type: z.literal("projects.register"),
  requestId: requestIdSchema,
  path: absolutePathSchema,
  commonDir: absolutePathSchema,
  gitDirId: gitDirIdSchema,
  trusted: z.boolean(),
});
/** OS-3b: a read of one registered project, for main's `open` and trust dialog. Main sends it only through `sendProject`. */
export const projectsDescribeSchema = z.strictObject({ type: z.literal("projects.describe"), requestId: requestIdSchema, projectId: scopeIdSchema });
export const projectsTrustSchema = z
  .strictObject({
    type: z.literal("projects.trust"),
    requestId: requestIdSchema,
    projectId: scopeIdSchema,
    path: absolutePathSchema,
    commonDir: absolutePathSchema.optional(),
    gitDirId: gitDirIdSchema.optional(),
    trusted: z.boolean(),
  })
  .refine((m) => m.trusted === (m.commonDir !== undefined) && m.trusted === (m.gitDirId !== undefined), "a grant carries the binding, a revoke none");

export const shutdownSchema = z.strictObject({ type: z.literal("shutdown") });

/**
 * Main to host: a code window was destroyed or its renderer died (PV-K2 K2-g4a). It ends the window's lifetime epoch even if a
 * connection's close was never reported. A code window id only (`w<n>`, as main attests it), never a plugin view's `p<n>`.
 */
export const windowGoneSchema = z.strictObject({
  type: z.literal("window.gone"),
  windowId: z.string().regex(/^w[0-9]{1,10}$/),
  /** The lifetime epoch that just ENDED (OS-3.2): anything bound to this window at or below it is gone. */
  epoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});

/** Supervisor to host. */
/**
 * The acknowledged pty control hand-over (OS-3h, docs/design/own-shell-main-seam.md §3a). Main numbers each control channel it makes
 * (a safe integer from 1, rising for main's lifetime) and sends it in the `pty-control` port message. Main to host:
 * `pty-control-confirmed` once both ends adopted G, `pty-control-close` to retire G. Host to main: `pty-control-adopted` and
 * `pty-control-closed`.
 */
export const ptyControlGenerationSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const ptyControlConfirmedSchema = z.strictObject({ type: z.literal("pty-control-confirmed"), generation: ptyControlGenerationSchema });
export const ptyControlCloseSchema = z.strictObject({ type: z.literal("pty-control-close"), generation: ptyControlGenerationSchema });
const ptyControlAdoptedSchema = z.strictObject({ type: z.literal("pty-control-adopted"), generation: ptyControlGenerationSchema });
const ptyControlClosedSchema = z.strictObject({ type: z.literal("pty-control-closed"), generation: ptyControlGenerationSchema });

export const inboundMessageSchema = z.discriminatedUnion("type", [
  ptyControlConfirmedSchema,
  ptyControlCloseSchema,
  secretsResultSchema,
  initMessageSchema,
  connectMessageSchema,
  anchorResultSchema,
  anchorAckSchema,
  nativeResultSchema,
  trustResultSchema,
  trustSetSchema,
  settingsResultSchema,
  projectsInspectSchema,
  projectsRegisterSchema,
  projectsTrustSchema,
  projectsDescribeSchema,
  shutdownSchema,
  windowGoneSchema,
]);
export type InboundMessage = z.infer<typeof inboundMessageSchema>;

const readySchema = z.strictObject({
  type: z.literal("ready"),
  protocolVersion: protocolVersionSchema,
  contracts: z.array(contractIdSchema).max(32),
  /** A reason code, never text: main shows the integrity failure from it. */
  degraded: reasonCodeSchema.optional(),
});

const anchorGetSchema = z.strictObject({ type: z.literal("anchor.get"), requestId: requestIdSchema });
const anchorPutSchema = z.strictObject({ type: z.literal("anchor.put"), ...chainHeadSchema.shape });

const nativeConfirmSchema = z.strictObject({
  type: z.literal("native.confirm"),
  challengeId: challengeIdSchema,
  proof: proofSchema,
  windowId: scopeIdSchema,
  summary: displayTextSchema(192),
  /** OS-3.2b: the challenge's desktop identity's window epoch (absent for the Code OSS shell, plugin views and run approvals). */
  windowEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});

/**
 * Per gated call (docs/design/project-registration-and-trust.md §5.4, T3): main answers the Workspace Trust half for the journal's
 * project path; the host requires its own record (T1, T2) as well. `workspaceId` is absent for `worktrees.create`.
 */
const trustCheckSchema = z.strictObject({
  type: z.literal("trust.check"),
  requestId: requestIdSchema,
  windowId: scopeIdSchema,
  workspaceId: scopeIdSchema.optional(),
  projectId: scopeIdSchema,
  projectPath: absolutePathSchema,
  /** OS-3.2: the asking desktop identity's window epoch (absent for the Code OSS shell and plugin views). */
  windowEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});

const settingsGetSchema = z.strictObject({
  type: z.literal("settings.get"),
  requestId: requestIdSchema,
  key: settingKeySchema,
});

const projectsResultSchema = z.union([
  z.strictObject({ type: z.literal("projects.result"), requestId: requestIdSchema, ok: z.literal(true), projectId: scopeIdSchema }),
  z.strictObject({
    type: z.literal("projects.result"),
    requestId: requestIdSchema,
    ok: z.literal(false),
    code: errorCodeSchema,
    reason: reasonCodeSchema.optional(),
  }),
]);

const projectsInspectedSchema = z.union([
  z.strictObject({
    type: z.literal("projects.inspected"),
    requestId: requestIdSchema,
    ok: z.literal(true),
    commonDir: absolutePathSchema,
    gitDirId: gitDirIdSchema,
    registered: z.strictObject({ projectId: scopeIdSchema, trusted: z.boolean() }).optional(),
    /** False when the remotes could not be read safely: the dialog says "remote unknown". */
    remoteKnown: z.boolean(),
    remote: z.strictObject({ name: displayTextSchema(64), url: displayTextSchema(192) }).nullable(),
    remotes: z.number().int().min(0).max(64),
  }),
  z.strictObject({
    type: z.literal("projects.inspected"),
    requestId: requestIdSchema,
    ok: z.literal(false),
    code: errorCodeSchema,
    reason: reasonCodeSchema.optional(),
  }),
]);

/** OS-3b: the answer to `projects.describe`. An unknown id answers `E_NOT_FOUND` and no journal `E_UNAVAILABLE`; neither echoes the id. */
const projectsDescribedSchema = z.union([
  z.strictObject({
    type: z.literal("projects.described"),
    requestId: requestIdSchema,
    ok: z.literal(true),
    name: displayTextSchema(256),
    path: absolutePathSchema,
    trusted: z.boolean(),
  }),
  z.strictObject({ type: z.literal("projects.described"), requestId: requestIdSchema, ok: z.literal(false), code: errorCodeSchema }),
]);

const fatalSchema = z.strictObject({ type: z.literal("fatal"), code: errorCodeSchema, reason: reasonCodeSchema.optional() });

const logSchema = z.strictObject({
  type: z.literal("log"),
  level: z.enum(["debug", "info", "warn", "error"]),
  event: z.string().regex(/^[a-z][a-z0-9._]{0,63}$/),
  fields: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,31}$/), z.union([z.string().max(128), z.number(), z.boolean()])).optional(),
});

/** Host to supervisor. Every outbound message is parsed with this before it is sent. */
export const outboundMessageSchema = z.union([
  readySchema,
  ptyControlAdoptedSchema,
  ptyControlClosedSchema,
  ...secretsRequestSchemas,
  anchorGetSchema,
  anchorPutSchema,
  nativeConfirmSchema,
  trustCheckSchema,
  settingsGetSchema,
  projectsResultSchema,
  projectsInspectedSchema,
  projectsDescribedSchema,
  fatalSchema,
  logSchema,
]);
export type OutboundMessage = z.infer<typeof outboundMessageSchema>;
