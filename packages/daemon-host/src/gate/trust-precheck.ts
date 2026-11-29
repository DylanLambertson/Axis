// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The trust PRE-CHECK of trust-gated tier-4 calls (OS-3b, docs/design/own-shell-project-actions.md §8 case b). The pipeline issues
// a tier-4 approval BEFORE the handler's trust gate, so a call on an untrusted project would draw main's native dialog and only be
// refused after the click (training click-through). This runs first, in the method's approval content hook, which the pipeline
// calls before the challenge is issued: a project that is not trusted (T1) or a revoked window or workspace (T4) refuses there,
// with no challenge and no dialog. The handler's own gate (T1 to T4, with main's trust.check) stays the second line.
//
// The refusal is the method's OWN closed refusal for the same condition (`E_CONFLICT` with `untrusted` for a push and
// `untrusted_project` for a task start), so one condition has one wire code whether trust changed before or after the dialog;
// only the daemon's pipeline raises `E_POLICY_DENIED`. It runs on the first call and again on the retry that carries the
// approval, before the spend. It follows the RULE TABLE: `tasks.start` is trust-gated there, so a start for a CLI worker (whose
// handler returns the prompt text without its own trust gate) is refused on an untrusted project too.
//
// Coverage: `precheckingRegistrar` wraps the content hook of EVERY method that the rule table makes trust-gated at tier 4 or above.
// A trust-gated tier-4 method registered without a content hook, or without a scope resolver here, fails composition at once.
import { DaemonError, type ApprovalContentHook } from "@axis/daemon";
import type { Journal } from "@axis/journal";
import type { HandlerRegistrar } from "../handlers/anchor-guard.js";
import type { Rule } from "../policy/rule-types.js";
import type { TrustSubject } from "../ports/trust.js";

export interface PrecheckDeps {
  readonly journal: Pick<Journal, "getProject" | "getWorkspace" | "tasks" | "agents">;
  readonly trust: { isRevoked(subject: TrustSubject): boolean };
}

interface Scope {
  readonly projectId: string;
  readonly workspaceId?: string;
}

interface PrecheckEntry {
  /** The method's own closed `E_CONFLICT` reason for an untrusted project or a revoked window or workspace. */
  readonly reason: string;
  /** Where the call acts, from its payload and the journal. Undefined: nothing to check here (see `precheck`). */
  readonly scope: (journal: PrecheckDeps["journal"], payload: unknown) => Scope | undefined;
}

const field = (payload: unknown, key: string): unknown => (typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>)[key] : undefined);

/** Each trust-gated tier-4 method's refusal reason (from its protocol's closed set) and where its call acts. */
export const PRECHECKS: Readonly<Record<string, PrecheckEntry>> = Object.freeze({
  "axis.git/1.push": {
    reason: "untrusted", // GIT_PUSH_REFUSALS.E_CONFLICT
    scope: (journal, payload) => {
      const id = field(payload, "workspaceId");
      const ws = typeof id === "string" ? journal.getWorkspace(id) : undefined;
      return ws === undefined ? undefined : { projectId: ws.projectId, workspaceId: ws.id };
    },
  },
  "axis.tasks/1.start": {
    reason: "untrusted_project", // TASKS_REFUSALS.E_CONFLICT
    scope: (journal, payload) => {
      const id = field(payload, "taskId");
      const task = typeof id === "string" ? journal.tasks.get(id) : undefined;
      if (task === undefined) return undefined;
      const worker = field(payload, "worker");
      const home = typeof worker === "string" ? journal.agents.get(worker)?.homeWorkspaceId : undefined;
      return { projectId: task.projectId, ...(typeof home === "string" ? { workspaceId: home } : {}) };
    },
  },
});

/** The methods the rule table makes trust-gated at tier 4 or above: exactly the ones that must be pre-checked. */
export function trustGatedTier4(rules: Readonly<Record<string, Rule>>): ReadonlySet<string> {
  return new Set(Object.entries(rules).filter(([, r]) => r.tier >= 4 && r.trust !== "none").map(([k]) => k));
}

const untrusted = (reason: string): DaemonError => new DaemonError("E_CONFLICT", "Not trusted", { reason });

/** The pre-check itself: refuses an untrusted project or a revoked window or workspace before the approval exists. */
export function precheck(deps: PrecheckDeps, key: string, identity: { readonly windowId: string }, payload: unknown): void {
  const entry = PRECHECKS[key];
  // Never reached: the registrar refuses such a method at composition. Closed, all the same.
  if (entry === undefined) throw new DaemonError("E_CONFLICT", "Not trusted", { reason: "untrusted" });
  // No workspace, task or project to check: no trust question to answer here. The handler refuses the call (not found); the
  // method's own content hook decides whether a challenge is still issued for it (the tasks hook issues one over a fixed
  // digest, a known limit outside this pre-check).
  const scope = entry.scope(deps.journal, payload);
  if (scope === undefined) return;
  const row = deps.journal.getProject(scope.projectId);
  if (row === undefined) return;
  if (row.trusted !== true) throw untrusted(entry.reason);
  if (deps.trust.isRevoked({ windowId: identity.windowId, ...(scope.workspaceId === undefined ? {} : { workspaceId: scope.workspaceId }) })) throw untrusted(entry.reason);
}

/**
 * A registrar that wraps the content hook of every trust-gated tier-4 method with the pre-check, and refuses, at composition,
 * such a method registered without a content hook or without a scope resolver.
 */
export function precheckingRegistrar(inner: HandlerRegistrar, deps: PrecheckDeps, rules: Readonly<Record<string, Rule>>): HandlerRegistrar {
  const gated = trustGatedTier4(rules);
  const register: HandlerRegistrar["register"] = (contract, version, handlers, options) => {
    const content: Record<string, ApprovalContentHook> = { ...((options?.content ?? {}) as Record<string, ApprovalContentHook>) };
    for (const method of Object.keys(handlers)) {
      const key = `${contract}/${version}.${method}`;
      if (!gated.has(key)) continue;
      const hook = content[method];
      if (hook === undefined) throw new Error(`the trust-gated tier-4 method ${key} has no approval content hook to pre-check`);
      if (PRECHECKS[key] === undefined) throw new Error(`the trust-gated tier-4 method ${key} has no pre-check scope`);
      content[method] = ((ctx: { readonly identity: { readonly windowId: string } }, payload: never) => {
        precheck(deps, key, ctx.identity, payload);
        return hook(ctx as never, payload);
      }) as ApprovalContentHook;
    }
    inner.register(contract, version, handlers, options === undefined ? options : ({ ...options, content } as typeof options));
  };
  return Object.freeze({ register });
}
