// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Module ids, the core's reserved namespaces, and the closed diagnostic vocabulary (shell-modules.md sections 3 and 10).

/** A module id: `axis.` and a lower-case name (for example `axis.changes`). Internal, never shown. */
export const MODULE_ID = /^axis\.[a-z][a-z0-9]{0,30}$/;

/** A contribution's suffix; its full id is `<moduleId>.<suffix>`. */
export const SUFFIX = /^[a-z][a-z0-9-]{0,30}$/;

/**
 * A command's suffix: no hyphen, since the full id `<moduleId>.<suffix>` must pass the command registry's id rule
 * (`@axis/ui`: dot-separated, letters and digits), and every suffix is lower case. The module id has no hyphen either.
 */
export const COMMAND_SUFFIX = /^[a-z][a-z0-9]{0,30}$/;

/**
 * The core's own namespaces. A module id here is refused (`id_reserved`). The list covers every command id the frame
 * registers and every route it has (test/ids.test.ts reads the frame's registry and routes); a module may still share its
 * own daemon contract's stem (`axis.files` with `axis.files/1`).
 */
export const CORE_IDS: readonly string[] = Object.freeze([
  "axis.core", "axis.shell", "axis.frame", "axis.palette", "axis.go", "axis.region", "axis.home", "axis.workspaces",
  "axis.agents", "axis.tasks", "axis.states", "axis.settings", "axis.notifications", "axis.projects", "axis.messages",
  "axis.pages", "axis.approvals", "axis.audit", "axis.events", "axis.modules",
]);

/** The closed diagnostic vocabulary. No diagnostic carries text from a manifest, a module, a thrown value or a payload. */
export const MODULE_CODES = Object.freeze([
  "manifest_unreadable", "manifest_shape", "version_unsupported", "id_invalid", "id_reserved", "id_duplicate",
  "id_not_allowed",
  "contract_unknown", "contract_not_allowed", "topic_not_allowed", "contribution_invalid", "contribution_collision",
  "bind_missing", "load_failed", "activate_failed", "dispose_failed", "module_disabled", "intent_unknown", "intent_invalid",
  "no_handler", "intent_timeout",
] as const);
export type ModuleCode = (typeof MODULE_CODES)[number];

/** A refusal: a closed code and the module's index in the module table, nothing else. */
export interface ModuleDiagnostic {
  readonly code: ModuleCode;
  readonly index: number;
}

/**
 * The core's closed call error codes (shell-core's `AXIS_ERROR_CODES`: the protocol's set and the client's own two), pinned
 * equal by test/packages/shell-sdk-copies.test.mjs: what a module sees of a failed call. Anything else is `E_INTERNAL`.
 */
export const DAEMON_CODES = Object.freeze([
  "E_INVALID_ARGUMENT", "E_UNAUTHENTICATED", "E_POLICY_DENIED", "E_APPROVAL_REQUIRED", "E_NOT_FOUND", "E_CONFLICT",
  "E_IDEMPOTENCY_CONFLICT", "E_TIMEOUT", "E_CANCELLED", "E_BACKPRESSURE", "E_UNAVAILABLE", "E_METHOD_NOT_FOUND",
  "E_VERSION_UNSUPPORTED", "E_INTERNAL", "unavailable", "invalid_reply",
] as const);
export type DaemonCode = (typeof DAEMON_CODES)[number];

/** A daemon call that failed: the core's closed code only. */
export class DaemonError extends Error {
  constructor(readonly code: DaemonCode) {
    super(code);
    this.name = "DaemonError";
  }
}

/** An error a context member throws or rejects with: the code only (its message is the code). */
export class ModuleError extends Error {
  constructor(readonly code: ModuleCode) {
    super(code);
    this.name = "ModuleError";
  }
}
