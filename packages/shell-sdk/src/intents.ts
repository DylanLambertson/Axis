// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Intent payloads (shell-modules.md section 8): read like a manifest (own data properties, closed keys, one try, a fresh
// frozen snapshot) and checked before any handler sees them. A handler gets the snapshot, so a change to the caller's
// object after dispatch changes nothing. The id patterns are the renderer copies of the protocol's (pinned by test).

import type { ModuleCode } from "./ids.js";
import type { IntentName } from "./manifest.js";
import { deepFreeze, newWalk, readObject, readOnce, refuse } from "./snapshot.js";

/** The shell's id (`AXIS_ID_PATTERN`, the journal id). */
export const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** `axis.review/1`'s file id (64 lower-case hex digits). */
export const FILE_ID = /^[0-9a-f]{64}$/;
/** `axis.terminals/1`'s terminal id. */
export const TERMINAL_ID = /^pty_[0-9a-f]{32}$/;
export const MAX_PATH_BYTES = 4096;
export const MAX_LINE = 10_000_000;

export type IntentPayload =
  | { readonly intent: "openFile"; readonly workspaceId: string; readonly path: string; readonly line?: number }
  | { readonly intent: "openDiff"; readonly workspaceId: string; readonly fileId?: string }
  | { readonly intent: "openTerminal"; readonly workspaceId: string; readonly terminalId?: string };

function idOf(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) refuse("intent_invalid");
  return value;
}

/**
 * A worktree-relative path: `/`-separated, no backslash, not absolute, no drive letter or UNC prefix, no empty, `.` or `..`
 * segment, no control, format, lone surrogate or line-separator character (two strings that differ only in a lone
 * surrogate would encode to one path), at most 4096 bytes as UTF-8; never decoded or normalised.
 */
export function isWorktreePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  // More code units than bytes allowed is over the limit already (a unit is at least one byte); then the exact count.
  if (value.length > MAX_PATH_BYTES || new TextEncoder().encode(value).length > MAX_PATH_BYTES) return false;
  if (value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  if (/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value)) return false;
  return value.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

/** The payload of `intent`, read and checked, or a closed code. An absent optional key means "not given"; `undefined` is refused. */
export function readIntentPayload(intent: unknown, payload: unknown): { readonly ok: true; readonly payload: IntentPayload } | { readonly ok: false; readonly code: ModuleCode } {
  if (intent !== "openFile" && intent !== "openDiff" && intent !== "openTerminal") return { ok: false, code: "intent_unknown" };
  const name: IntentName = intent;
  const result = readOnce(() => {
    const walk = newWalk(1);
    const keys = { openFile: ["workspaceId", "path", "line"], openDiff: ["workspaceId", "fileId"], openTerminal: ["workspaceId", "terminalId"] }[name];
    const p = readObject(payload, keys, ["workspaceId"], walk, "intent_invalid");
    for (const k of keys) if (Object.hasOwn(p, k) && p[k] === undefined) refuse("intent_invalid");
    const workspaceId = idOf(p.workspaceId, WORKSPACE_ID);
    if (name === "openFile") {
      if (!isWorktreePath(p.path)) refuse("intent_invalid");
      const line = p.line;
      if (Object.hasOwn(p, "line") && (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1 || line > MAX_LINE)) refuse("intent_invalid");
      return deepFreeze({ intent: name, workspaceId, path: p.path as string, ...(Object.hasOwn(p, "line") ? { line: line as number } : {}) });
    }
    if (name === "openDiff") return deepFreeze({ intent: name, workspaceId, ...(Object.hasOwn(p, "fileId") ? { fileId: idOf(p.fileId, FILE_ID) } : {}) });
    return deepFreeze({ intent: name, workspaceId, ...(Object.hasOwn(p, "terminalId") ? { terminalId: idOf(p.terminalId, TERMINAL_ID) } : {}) });
  });
  if (result.ok) return { ok: true, payload: result.value };
  // Any refusal while reading a payload is an invalid payload (a manifest code never leaks into intent results).
  return { ok: false, code: "intent_invalid" };
}
