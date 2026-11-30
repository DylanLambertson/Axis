// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { canonicalize, type JsonValue } from "./canonical.js";
import { summarizeContent } from "./redact.js";

/** A stored payload never exceeds this many canonical-JSON characters. */
export const MAX_PAYLOAD_CHARS = 8192;
const MAX_FIELD_CHARS = 256;

const POLICY_KEYS = ["tier", "sideEffect", "connectionId", "decision", "reason", "replay", "phase", "code"] as const;
const DISCARD_COUNT_KEYS = ["fileCount", "hunkCount", "written", "possiblyWritten", "notApplied", "uncertain", "lostChangeCount", "secretFindingCount", "sweptCount", "sweepFailed", "sweepLeft"] as const;
const DISCARD_AUDIT_KEYS = ["workspaceId", "operationId", "phase", ...DISCARD_COUNT_KEYS] as const;

/**
 * Keys each action may store (ADR 0003 D5: payloads are not logged by default;
 * `targetSummary`-style facts only). Values must be scalars. Everything else
 * is replaced by a count (`_omitted`) and anything non-scalar under an allowed
 * key by its length and SHA-256. An action with no entry stores only a
 * content summary. Phase 1b adds its own entries.
 */
export const DEFAULT_PAYLOAD_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  "worktree.create": ["workspaceId", "projectId", "branch", "baseRef", "baseSha", "baseBranch"],
  "worktree.remove": ["workspaceId", "deleteBranch", "backupRef", "dirty"],
  "git.commit": ["workspaceId", "fileCount", "sha"],
  "git.push": ["workspaceId", "remote", "branch", "ok"],
  "git.discard": ["workspaceId", "fileCount", "backupRef"],
  "tier4.challenge": ["phase", "op", "ref", "tier", "reason", "decision", "awaitingNative", "state"],
  "tier4.execute": ["phase", "op", "ref", "tier", "reason", "approvedBy", "errorName", "code", ...POLICY_KEYS],
  "policy.decision": [...POLICY_KEYS],
  "rpc.execute": [...POLICY_KEYS],
  // The field name is a fixed literal chosen by the journal, never a caller value: it says which record changed, not what it now holds.
  "journal.workspace.record": ["field"],
  // Agents and groups (PV-G3): ids and a fixed field name only; a name the user typed is never stored verbatim.
  "journal.agent.record": ["field", "agentId", "groupId", "projectId", "workspaceId", "kind", "reason", "count"],
  // Plugin grants (schema v16, PV-K1b): ids and a fixed field, the permission from a closed set; never anything a plugin wrote.
  "journal.plugin.record": ["field", "pluginId", "projectId", "permission"],
  // The CLI messaging endpoint switch (schema v20, PV-M7 slice 2): a fixed field and the new boolean, nothing else.
  "journal.messaging.record": ["field", "enabled"],
  "journal.recovery": ["from", "to", "reason", "kind", "workspaceId", "projectId", "count"],
  // Discard and restore (DC-4, docs/design/discard-hunks.md section 10.4): ids, the phase and counts only; never a path, a
  // hunk id, content or a digest.
  "worktree.discard_hunks": DISCARD_AUDIT_KEYS,
  "worktree.restore_backup": DISCARD_AUDIT_KEYS,
  // A release (section 9.4): its operation and which of its two rows (the intent's `start`, the finalisation's `done`).
  "worktree.release_backup": ["workspaceId", "operationId", "phase"],
};

/**
 * Keys of an action that hold a COUNT: kept only as a non-negative safe integer, dropped (counted in `_omitted`)
 * otherwise, so no text can ride in under a count's name.
 */
export const PAYLOAD_COUNT_KEYS: Readonly<Record<string, readonly string[]>> = {
  "worktree.discard_hunks": DISCARD_COUNT_KEYS,
  "worktree.restore_backup": DISCARD_COUNT_KEYS,
};
const isCount = (v: JsonValue): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const isScalar = (v: JsonValue): v is string | number | boolean | null =>
  v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/**
 * `[content]` is a length plus an UNSALTED SHA-256 of the redacted payload. A
 * salt would not help here: it would have to live in the database (and then
 * travels with any copy of it) or in a key store the daemon owns, and anyone
 * who can read the file as the same user already reads everything the hash
 * stands for no better than before. What the hash protects is the log's
 * plaintext (nothing readable is stored), not the guessability of a
 * low-entropy value that no rule caught. If a later phase stores summaries
 * for such values, hash with an HMAC under a daemon-held key instead.
 */
function summary(value: JsonValue): JsonValue {
  return { "[content]": summarizeContent(canonicalize(value)) };
}

/**
 * Reduce an already-redacted payload to what the action's allowlist permits.
 * Deterministic, so the stored form (and its hash) is stable.
 */
export function applyPayloadPolicy(
  action: string,
  payload: JsonValue,
  allowlist: Readonly<Record<string, readonly string[]>>,
  /** Applied to every string that is stored, so no free-text field is ever kept verbatim whatever the caller did before. */
  redactString: (s: string) => string,
): JsonValue {
  if (payload === null) return null;
  const allowed = Object.hasOwn(allowlist, action) ? allowlist[action] : undefined;
  if (!allowed || typeof payload !== "object" || Array.isArray(payload)) return summary(payload);
  const input = payload as Record<string, JsonValue>;
  const counts = Object.hasOwn(PAYLOAD_COUNT_KEYS, action) ? PAYLOAD_COUNT_KEYS[action] : undefined;
  const out: Record<string, JsonValue> = {};
  let omitted = 0;
  for (const key of Object.keys(input).sort()) {
    const value = input[key] as JsonValue;
    if (!allowed.includes(key) || (counts?.includes(key) === true && !isCount(value))) {
      omitted++;
    } else if (isScalar(value)) {
      const text = typeof value === "string" ? redactString(value) : value;
      out[key] = typeof text === "string" && text.length > MAX_FIELD_CHARS ? `${text.slice(0, MAX_FIELD_CHARS)}[TRUNCATED:${text.length}]` : text;
    } else {
      out[key] = summary(value);
    }
  }
  if (omitted > 0) out["_omitted"] = omitted;
  return canonicalize(out).length > MAX_PAYLOAD_CHARS ? summary(out) : out;
}
