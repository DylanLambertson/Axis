// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The trust pre-check of trust-gated tier-4 calls (OS-3b, own-shell-project-actions.md §8 case b). Mutants: P1 an untrusted project
// passing; P2 a revoked window or workspace passing; P3 the pre-check run after the content hook (or not at all); P4 a trust-gated
// tier-4 method registered without a hook or a scope accepted; P5 a method that is not trust-gated being wrapped; P6 the wrong
// scope (push's workspace, a task's project and its worker's home).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DaemonError, type ApprovalContentHook } from "@axis/daemon";
import { GIT_PUSH_REFUSALS, TASKS_REFUSALS } from "@axis/protocol";
import { PRECHECKS, precheck, precheckingRegistrar, trustGatedTier4, type PrecheckDeps } from "../src/gate/trust-precheck.js";
import { RULES } from "../src/policy/rules.js";
import type { HandlerRegistrar } from "../src/handlers/anchor-guard.js";

function deps(o: { trusted?: boolean; revoked?: (s: { windowId: string; workspaceId?: string }) => boolean } = {}) {
  const asked: Array<{ windowId: string; workspaceId?: string }> = [];
  const d = {
    journal: {
      getProject: (id: string) => (id === "p1" ? { id: "p1", trusted: o.trusted ?? true } : undefined),
      getWorkspace: (id: string) => (id === "ws1" ? { id: "ws1", projectId: "p1" } : undefined),
      tasks: { get: (id: string) => (id === "t1" ? { taskId: "t1", projectId: "p1" } : undefined) },
      agents: { get: (id: string) => (id === "a1" ? { id: "a1", homeWorkspaceId: "ws1" } : undefined) },
    },
    trust: { isRevoked: (s: { windowId: string; workspaceId?: string }) => (asked.push(s), o.revoked?.(s) ?? false) },
  } as unknown as PrecheckDeps;
  return { d, asked };
}
// The method's own closed refusal, never E_POLICY_DENIED (only the daemon's pipeline raises that).
const refusedAs = (reason: string) => (e: unknown): boolean => e instanceof DaemonError && e.code === "E_CONFLICT" && e.details?.["reason"] === reason;
const untrusted = refusedAs("untrusted");
const untrustedProject = refusedAs("untrusted_project");
const W = { windowId: "w3" };

test("exactly the rule table's trust-gated tier-4 methods are pre-checked, and every one has a scope", () => {
  const gated = trustGatedTier4(RULES);
  assert.deepEqual([...gated].sort(), ["axis.git/1.push", "axis.tasks/1.start"], "a new trust-gated tier-4 method must be added here and given a scope");
  for (const key of gated) assert.equal(typeof PRECHECKS[key]?.scope, "function", `P4: ${key} has a scope`);
  // Each reason is in its method's own closed E_CONFLICT set, so a client matching on that set recognises the early refusal.
  assert.ok((GIT_PUSH_REFUSALS.E_CONFLICT as readonly string[]).includes(PRECHECKS["axis.git/1.push"]!.reason));
  assert.ok((TASKS_REFUSALS.E_CONFLICT as readonly string[]).includes(PRECHECKS["axis.tasks/1.start"]!.reason));
  assert.equal(PRECHECKS["axis.git/1.push"]!.reason, "untrusted");
  assert.equal(PRECHECKS["axis.tasks/1.start"]!.reason, "untrusted_project");
});

test("precheck: an untrusted project or a revoked window or workspace refuses untrusted; a trusted one passes", () => {
  const ok = deps();
  precheck(ok.d, "axis.git/1.push", W, { workspaceId: "ws1" });
  assert.deepEqual(ok.asked, [{ windowId: "w3", workspaceId: "ws1" }], "P6: the push's own workspace");
  assert.throws(() => precheck(deps({ trusted: false }).d, "axis.git/1.push", W, { workspaceId: "ws1" }), untrusted, "P1");
  assert.throws(() => precheck(deps({ revoked: (s) => s.workspaceId === "ws1" }).d, "axis.git/1.push", W, { workspaceId: "ws1" }), untrusted, "P2: the workspace");
  assert.throws(() => precheck(deps({ revoked: () => true }).d, "axis.tasks/1.start", W, { taskId: "t1", worker: "a1" }), untrustedProject, "P2: the window");
  const t = deps();
  precheck(t.d, "axis.tasks/1.start", W, { taskId: "t1", worker: "a1" });
  assert.deepEqual(t.asked, [{ windowId: "w3", workspaceId: "ws1" }], "P6: the worker's home workspace");
  assert.throws(() => precheck(deps({ trusted: false }).d, "axis.tasks/1.start", W, { taskId: "t1", worker: "a1" }), untrustedProject, "P1: a task on an untrusted project");
  // Nothing to resolve: the handler refuses it (not found), with no dialog either; the pre-check does not decide.
  precheck(deps({ trusted: false }).d, "axis.tasks/1.start", W, { taskId: "nope" });
  precheck(deps({ trusted: false }).d, "axis.git/1.push", W, { workspaceId: 7 });
});

test("the registrar wraps a gated method's hook with the pre-check FIRST, and refuses one without a hook", async () => {
  const registered: Array<{ contract: string; content: Record<string, ApprovalContentHook> | undefined }> = [];
  const inner: HandlerRegistrar = { register: (contract, _v, _h, options) => void registered.push({ contract, content: options?.content as Record<string, ApprovalContentHook> | undefined }) };
  const order: string[] = [];
  const hook: ApprovalContentHook = () => (order.push("hook"), { target: "workspace:ws1", withLock: (fn) => fn("a".repeat(64)) });
  const r = precheckingRegistrar(inner, deps({ trusted: false }).d, RULES);
  r.register("axis.git", 1, { push: () => ({}), status: () => ({}) } as never, { content: { push: hook } });
  const wrapped = registered[0]!.content!["push"]!;
  assert.notEqual(wrapped, hook, "P3: wrapped");
  await assert.rejects(Promise.resolve().then(() => (wrapped as (c: unknown, p: unknown) => unknown)({ identity: W }, { workspaceId: "ws1" })), untrusted);
  assert.deepEqual(order, [], "P3: the content hook never ran for an untrusted project (nothing issued)");
  assert.throws(() => r.register("axis.tasks", 1, { start: () => ({}) } as never), /no approval content hook/, "P4");
  const other: ApprovalContentHook = () => ({ target: "task:x", withLock: (fn) => fn("b".repeat(64)) });
  r.register("axis.tasks", 1, { delete: () => ({}) } as never, { content: { delete: other } });
  assert.equal(registered.at(-1)!.content!["delete"], other, "P5: a method that is not trust-gated is untouched");
});

test("M1: a journal or registry that throws during the pre-check refuses untrusted, and the method's hook never runs", () => {
  const throwing = (where: "project" | "registry" | "scope") => {
    const { d } = deps();
    const j = d.journal as unknown as Record<string, unknown>;
    if (where === "project") j["getProject"] = () => { throw new Error("SQLITE_BUSY /home/alice/x"); };
    if (where === "scope") j["getWorkspace"] = () => { throw new Error("SQLITE_BUSY"); };
    if (where === "registry") (d.trust as { isRevoked: unknown }).isRevoked = () => { throw new Error("registry gone"); };
    return d;
  };
  for (const where of ["project", "registry", "scope"] as const) {
    assert.throws(() => precheck(throwing(where), "axis.git/1.push", W, { workspaceId: "ws1" }), untrusted, `push, ${where} throws`);
  }
  assert.throws(() => precheck(throwing("project"), "axis.tasks/1.start", W, { taskId: "t1", worker: "a1" }), untrustedProject);
  const registered: Array<Record<string, ApprovalContentHook> | undefined> = [];
  const inner: HandlerRegistrar = { register: (_c, _v, _h, options) => void registered.push(options?.content as Record<string, ApprovalContentHook> | undefined) };
  let ran = 0;
  precheckingRegistrar(inner, throwing("project"), RULES).register("axis.git", 1, { push: () => ({}) } as never, { content: { push: () => (ran++, { target: "workspace:ws1", withLock: (fn) => fn("a".repeat(64)) }) } });
  return assert.rejects(Promise.resolve().then(() => (registered[0]!["push"] as (c: unknown, p: unknown) => unknown)({ identity: W }, { workspaceId: "ws1" })), untrusted).then(() => assert.equal(ran, 0, "no lock, no digest, no challenge"));
});

test("N1: a task or workspace whose project row is gone passes the pre-check (the handler refuses it)", () => {
  const { d } = deps();
  (d.journal as unknown as Record<string, unknown>)["getProject"] = () => undefined;
  precheck(d, "axis.git/1.push", W, { workspaceId: "ws1" });
  precheck(d, "axis.tasks/1.start", W, { taskId: "t1", worker: "a1" });
});

test("M2: the pre-check runs again inside the method's lock: a revoke while the lock was awaited refuses before the digest", async () => {
  const revoked = { now: false };
  const registered: Array<Record<string, ApprovalContentHook> | undefined> = [];
  const inner: HandlerRegistrar = { register: (_c, _v, _h, options) => void registered.push(options?.content as Record<string, ApprovalContentHook> | undefined) };
  const { d } = deps({ revoked: () => revoked.now });
  const digest = "c".repeat(64);
  // The method's lock: it waits (the project mutex, the push plan), and the revoke lands meanwhile.
  const hook: ApprovalContentHook = () => ({ target: "workspace:ws1", withLock: async (fn) => (await new Promise((r) => setTimeout(r, 5)), fn(digest)) });
  precheckingRegistrar(inner, d, RULES).register("axis.git", 1, { push: () => ({}) } as never, { content: { push: hook } });
  const wrapped = registered[0]!["push"] as (c: unknown, p: unknown) => Promise<{ target: string; withLock: (fn: (d: string) => Promise<string>) => Promise<string> }>;
  const lock = await wrapped({ identity: W }, { workspaceId: "ws1" });
  assert.equal(lock.target, "workspace:ws1");
  assert.equal(await lock.withLock(async (x) => x), digest, "positive control: no revoke, the digest comes through");
  let reached = 0;
  revoked.now = true; // after the first pre-check passed, before the lock is taken
  await assert.rejects(lock.withLock(async (x) => (reached++, x)), untrusted, "refused inside the lock");
  assert.equal(reached, 0, "the digest (and so the challenge or the spend) never happens");
});
