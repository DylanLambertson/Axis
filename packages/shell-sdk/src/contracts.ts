// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The contracts a module may name in its manifest's `requires.contracts` (shell-modules.md section 7), with their methods: the
// renderer copy of what `@axis/protocol` serves, pinned equal to the protocol's `contracts` table by test/contracts.test.ts
// (the renderer packages import the protocol for types only). `axis.approvals/1` and `axis.audit/1` are listed so a manifest
// naming them is refused as not allowed, not as unknown: approval cards, their resolve and the audit view are core only.

export const MODULE_CONTRACTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "axis.agent-groups/1": Object.freeze(["assign", "create", "delete", "list", "rename", "reorder"]),
  "axis.agents/1": Object.freeze(["archive", "create", "get", "list", "restore", "start", "update"]),
  "axis.approvals/1": Object.freeze(["detail", "pending", "resolve"]),
  "axis.attention/1": Object.freeze(["summary"]),
  "axis.audit/1": Object.freeze(["list", "status", "verify"]),
  "axis.cli-runs/1": Object.freeze(["get", "list", "start", "stop"]),
  "axis.events/1": Object.freeze(["subscribe", "unsubscribe"]),
  "axis.files/1": Object.freeze(["list", "read", "stat"]),
  "axis.forge/1": Object.freeze(["pinRepository", "pullRequests"]),
  "axis.git/1": Object.freeze(["commit", "compareUrl", "push", "pushPlan"]),
  "axis.integrations/1": Object.freeze(["disconnect", "list", "read", "status"]),
  "axis.messages/1": Object.freeze(["disableCliEndpoint", "enableCliEndpoint", "markRead", "pause", "read", "resume", "send", "settings", "thread", "threads", "updateSettings"]),
  "axis.pages/1": Object.freeze(["create", "delete", "get", "list", "markReviewed", "restore", "update", "versions"]),
  "axis.plugins/1": Object.freeze(["disable", "enable", "grant", "list", "revoke"]),
  "axis.projects/1": Object.freeze(["list"]),
  "axis.providers/1": Object.freeze(["list"]),
  "axis.review/1": Object.freeze(["build", "complete", "content", "diff", "hunks"]),
  "axis.runs/1": Object.freeze(["cancel", "events", "get", "list", "start"]),
  "axis.tasks/1": Object.freeze(["assign", "create", "delete", "get", "link", "list", "revisions", "setStatus", "start", "startPreview", "unlink", "update"]),
  "axis.terminals/1": Object.freeze(["attach", "close", "list", "open"]),
  "axis.usage/1": Object.freeze(["summary"]),
  "axis.worktrees/1": Object.freeze([
    "create", "discard", "discardHunks", "discardOperation", "discardOperations", "finalise", "list", "releaseBackup", "remove", "restoreBackup",
    "restoreFromRunBase", "setUserEditing", "status",
  ]),
});

/** Contracts no module may require: the core owns approvals, their resolve and the audit view. */
export const CORE_ONLY_CONTRACTS: readonly string[] = Object.freeze(["axis.approvals/1", "axis.audit/1"]);

/** Methods a module never names even of an allowed contract: the terminal bridge owns the attach (section 6.1). */
export const SERVICE_ONLY_METHODS: Readonly<Record<string, readonly string[]>> = Object.freeze({ "axis.terminals/1": Object.freeze(["attach"]) });

/** Topics no module may subscribe to: their contracts are the core's (the bodies carry no content, but the rule is the contract's). */
export const CORE_ONLY_TOPICS: readonly string[] = Object.freeze(["approvals", "audit"]);

/** The `axis.events/1` topics (the protocol's `EVENT_TOPICS`, pinned equal by test). */
export const EVENT_TOPICS: readonly string[] = Object.freeze(["workspaces", "runs", "approvals", "anchor", "audit", "tasks"]);
