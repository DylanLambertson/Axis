// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { AGENT_GROUPS_CONTRACT, AGENT_GROUPS_VERSION, AGENTS_CONTRACT, AGENTS_VERSION, agentGroupsMethods, agentsMethods } from "./agents.js";
import { ATTENTION_CONTRACT, ATTENTION_VERSION, attentionMethods } from "./attention.js";
import { APPROVALS_CONTRACT, APPROVALS_VERSION, approvalsMethods } from "./approvals.js";
import { permissionTierSchema } from "./challenge.js";
import { AUDIT_CONTRACT, AUDIT_VERSION, auditMethods } from "./audit.js";
import { CLI_RUNS_CONTRACT, CLI_RUNS_VERSION, cliRunsMethods } from "./cliRuns.js";
import { COMPOSER_RUNS_CONTRACT, COMPOSER_RUNS_VERSION, composerRunsMethods } from "./composer-runs.js";
import { EVENTS_CONTRACT, EVENTS_VERSION, eventsMethods } from "./events.js";
import { FORGE_CONTRACT, FORGE_VERSION, forgeMethods } from "./forge.js";
import { GIT_CONTRACT, GIT_VERSION, gitMethods } from "./git.js";
import { INTEGRATIONS_CONTRACT, INTEGRATIONS_VERSION, NET_CONTRACT, NET_VERSION, integrationsMethods, netMethods } from "./integrations.js";
import { MESSAGES_CONTRACT, MESSAGES_VERSION, messagesMethods } from "./messages.js";
import { PAGES_CONTRACT, PAGES_VERSION, pagesMethods } from "./pages.js";
import { TASKS_CONTRACT, TASKS_VERSION, tasksMethods } from "./tasks.js";
import { FILES_CONTRACT, FILES_VERSION, filesMethods } from "./files.js";
import { TERMINALS_CONTRACT, TERMINALS_VERSION, terminalsMethods } from "./terminals.js";
import { PLUGINS_CONTRACT, PLUGINS_VERSION, pluginsMethods } from "./plugins.js";
import { MAX_TIMEOUT_MS, methodNameSchema } from "./envelope.js";
import { PROJECTS_CONTRACT, PROJECTS_VERSION, projectsMethods } from "./projects.js";
import { PROVIDERS_CONTRACT, PROVIDERS_VERSION, providersMethods } from "./providers.js";
import { REVIEW_CONTRACT, REVIEW_VERSION, reviewMethods } from "./review.js";
import { USAGE_CONTRACT, USAGE_VERSION, usageMethods } from "./usage.js";
import { contractIdSchema, contractVersionSchema } from "./version.js";
import { WORKTREES_CONTRACT, WORKTREES_VERSION, worktreesMethods, type MethodSpec } from "./worktrees.js";
import { worktreesDiscardMethods } from "./worktrees-discard.js";

type Table = Readonly<Record<string, Readonly<Record<string, MethodSpec>>>>;

/** Freeze a method table and every spec in it, so no caller can lower a tier at run time. */
function frozen<T extends Readonly<Record<string, MethodSpec>>>(methods: T): T {
  for (const spec of Object.values(methods)) Object.freeze(spec);
  return Object.freeze(methods);
}

/**
 * `axis.integrations/1` split by method (PV-N1f read slice, docs/design/net-read-slice.md §6; disconnect PV-N2-disc,
 * docs/design/integrations-disconnect.md §6): the four it serves, and the two that stay planned until their tickets (connect
 * PV-N2, write). A method is never in both tables.
 */
const { list, status, read, connect, disconnect, write } = integrationsMethods;
const servedIntegrations = { list, status, read, disconnect } as const;
const plannedIntegrations = { connect, write } as const;

/** Every contract this build serves, keyed `<id>/<major>`. */
export const contracts: Table = Object.freeze({
  [`${WORKTREES_CONTRACT}/${WORKTREES_VERSION}`]: frozen(worktreesMethods),
  [`${PROJECTS_CONTRACT}/${PROJECTS_VERSION}`]: frozen(projectsMethods),
  [`${APPROVALS_CONTRACT}/${APPROVALS_VERSION}`]: frozen(approvalsMethods),
  [`${AUDIT_CONTRACT}/${AUDIT_VERSION}`]: frozen(auditMethods),
  [`${CLI_RUNS_CONTRACT}/${CLI_RUNS_VERSION}`]: frozen(cliRunsMethods),
  [`${PROVIDERS_CONTRACT}/${PROVIDERS_VERSION}`]: frozen(providersMethods),
  [`${GIT_CONTRACT}/${GIT_VERSION}`]: frozen(gitMethods),
  [`${REVIEW_CONTRACT}/${REVIEW_VERSION}`]: frozen(reviewMethods),
  [`${COMPOSER_RUNS_CONTRACT}/${COMPOSER_RUNS_VERSION}`]: frozen(composerRunsMethods),
  [`${EVENTS_CONTRACT}/${EVENTS_VERSION}`]: frozen(eventsMethods),
  [`${MESSAGES_CONTRACT}/${MESSAGES_VERSION}`]: frozen(messagesMethods),
  [`${FORGE_CONTRACT}/${FORGE_VERSION}`]: frozen(forgeMethods),
  [`${AGENTS_CONTRACT}/${AGENTS_VERSION}`]: frozen(agentsMethods),
  [`${AGENT_GROUPS_CONTRACT}/${AGENT_GROUPS_VERSION}`]: frozen(agentGroupsMethods),
  [`${ATTENTION_CONTRACT}/${ATTENTION_VERSION}`]: frozen(attentionMethods),
  [`${USAGE_CONTRACT}/${USAGE_VERSION}`]: frozen(usageMethods),
  [`${PAGES_CONTRACT}/${PAGES_VERSION}`]: frozen(pagesMethods),
  [`${TASKS_CONTRACT}/${TASKS_VERSION}`]: frozen(tasksMethods),
  [`${PLUGINS_CONTRACT}/${PLUGINS_VERSION}`]: frozen(pluginsMethods),
  [`${INTEGRATIONS_CONTRACT}/${INTEGRATIONS_VERSION}`]: frozen(servedIntegrations),
  // DC-3c: served with the trust-registry routing; a host serves it only when its pty port and routing allow (terminals-contract.md 8).
  [`${TERMINALS_CONTRACT}/${TERMINALS_VERSION}`]: frozen(terminalsMethods),
  // DC-1a PR 5b: user-only reads of a worktree; a host serves it only on Linux, where the root is anchored (files-contract.md 2).
  [`${FILES_CONTRACT}/${FILES_VERSION}`]: frozen(filesMethods),
});

/**
 * Contracts whose schemas are agreed but that no host serves yet. `lookupMethod` never sees them, so no client can call one
 * and no daemon can serve one; the daemon-host coverage check holds a planned policy row for each of their methods, at the
 * same tier. A contract moves to `contracts` in the change that registers its handlers, its rows moving with it
 * (`axis.messages/1` moved with ticket PV-M3, `axis.forge/1` with PV-D2 slice 2, `axis.agents/1` and `axis.agent-groups/1`
 * with PV-G3, `axis.pages/1` with PV-Q1 slice 2, `axis.tasks/1` with PV-T1 slice 2a). A contract may also be split by method:
 * `axis.integrations/1` serves list, status, read (PV-N1f) and disconnect (PV-N2-disc) and keeps connect and write here;
 * `axis.net/1` (PV-N1a, ADR 0009) is wholly planned; `axis.worktrees/1` keeps its discard methods here until DC-4f. `axis.terminals/1` moved to `contracts` with DC-3c, `axis.files/1` with DC-1a PR 5b. A method is never in both tables.
 */
export const plannedContracts: Table = Object.freeze({
  [`${INTEGRATIONS_CONTRACT}/${INTEGRATIONS_VERSION}`]: frozen(plannedIntegrations),
  [`${NET_CONTRACT}/${NET_VERSION}`]: frozen(netMethods),
  // The discard methods (DC-4d): planned until DC-4f registers their handlers and serves them together.
  [`${WORKTREES_CONTRACT}/${WORKTREES_VERSION}`]: frozen(worktreesDiscardMethods),
});

const SIDE_EFFECTS: ReadonlySet<unknown> = new Set(["none", "read", "write", "network", "destructive", "credential"]);
const IDEMPOTENCY: ReadonlySet<unknown> = new Set(["none", "optional", "required"]);

/** Does the request schema declare an optional `approval` (what a tier 3 and above method must)? */
function declaresApproval(spec: MethodSpec): boolean {
  const field = (spec.request as { shape?: Record<string, { safeParse(v: unknown): { success: boolean } }> }).shape?.["approval"];
  return (
    field !== undefined &&
    field.safeParse(undefined).success &&
    field.safeParse({ challengeId: "A".repeat(43) }).success
  );
}

/**
 * Why a method spec cannot be served, or null. Fails closed on: a tier that
 * is not an integer from 0 to 5 (NaN, a string, a float, undefined); a side
 * effect or idempotency mode outside the closed sets; a timeout outside
 * 1..MAX_TIMEOUT_MS; request or response without `safeParse`; a read above
 * tier 1; a destructive, network or credential method below tier 3; a
 * tier 3 or above method that cannot take an optional `approval`; and an
 * `approvalSpend` that is not absent or `"in-handler"` on a tier 4 method.
 */
export function specProblem(spec: unknown): string | null {
  const f = dataFields(spec);
  if (f === null) return "spec is not an object whose fields are plain data properties";
  const tier = permissionTierSchema.safeParse(f.tier);
  if (!tier.success) return "tier is not an integer from 0 to 5";
  if (!SIDE_EFFECTS.has(f.sideEffect)) return "unknown side effect";
  if (!IDEMPOTENCY.has(f.idempotency)) return "unknown idempotency mode";
  if (typeof f.timeoutMs !== "number" || !Number.isInteger(f.timeoutMs) || f.timeoutMs < 1 || f.timeoutMs > MAX_TIMEOUT_MS) {
    return "timeout is not an integer from 1 to the ceiling";
  }
  for (const part of [f.request, f.response]) {
    if (typeof (part as { safeParse?: unknown } | null)?.safeParse !== "function") return "missing request or response schema";
  }
  const t = tier.data;
  if ((f.sideEffect === "none" || f.sideEffect === "read") && t > 1) return "a read method is above tier 1";
  if ((f.sideEffect === "destructive" || f.sideEffect === "network" || f.sideEffect === "credential") && t < 3) {
    return "a destructive, network or credential method is below tier 3";
  }
  if (t >= 3 && !declaresApproval(f as unknown as MethodSpec)) return "tier 3 or above without an optional approval field";
  // The deferred spend: read as an own data property like the rest (absent is the gate's own spend).
  let spend: PropertyDescriptor | undefined;
  try {
    spend = Object.getOwnPropertyDescriptor(spec, "approvalSpend");
  } catch {
    return "spec is not an object whose fields are plain data properties";
  }
  if (spend !== undefined && (!("value" in spend) || spend.value !== "in-handler" || t !== 4)) return "an in-handler approval spend is only for a tier 4 method";
  return null;
}

const SPEC_FIELDS = ["tier", "sideEffect", "idempotency", "timeoutMs", "request", "response"] as const;

/** The six fields of a spec read as own data properties (never through an accessor or a Proxy trap), or null. */
function dataFields(spec: unknown): Record<(typeof SPEC_FIELDS)[number], unknown> | null {
  if (typeof spec !== "object" || spec === null) return null;
  try {
    const out: Record<string, unknown> = {};
    for (const k of SPEC_FIELDS) {
      const d = Object.getOwnPropertyDescriptor(spec, k);
      if (d === undefined || !("value" in d)) return null;
      out[k] = d.value;
    }
    return out as Record<(typeof SPEC_FIELDS)[number], unknown>;
  } catch {
    return null;
  }
}

/** Every problem in a contract table, as `<contract>/<major>.<method>: <reason>`. Empty when the table can be served. */
export function tableProblems(table: Table): string[] {
  const out: string[] = [];
  for (const key of Object.keys(table)) {
    const at = key.lastIndexOf("/");
    const id = key.slice(0, at);
    const version = Number(key.slice(at + 1));
    // The key must be exactly what a lookup builds, so no entry can be unreachable (`axis.x/01`, `axis.x/1e0`).
    if (!contractIdSchema.safeParse(id).success || !contractVersionSchema.safeParse(version).success || `${id}/${version}` !== key) {
      out.push(`${key}: not a valid contract key`);
    }
    const methods = table[key];
    if (typeof methods !== "object" || methods === null) {
      out.push(`${key}: not a method table`);
      continue;
    }
    for (const name of Object.keys(methods)) {
      if (!methodNameSchema.safeParse(name).success) out.push(`${key}.${name}: not a valid method name`);
      const problem = specProblem(methods[name]);
      if (problem !== null) out.push(`${key}.${name}: ${problem}`);
    }
  }
  return out;
}

/**
 * The method's spec in `table`, or undefined (the daemon answers
 * E_METHOD_NOT_FOUND). Only own entries count, and a spec that `specProblem`
 * rejects is treated as absent, so a bad tier can never be served. The
 * fields are read once, as data properties: an accessor (a tier that is valid
 * during the check and NaN after it) fails the check, and a spec that is not
 * frozen is served as a frozen copy of what was checked.
 */
export function lookupMethodIn(table: Table, contract: string, version: number, method: string): MethodSpec | undefined {
  // The key is built by concatenation, so anything but a string and a safe integer could name another entry.
  if (typeof contract !== "string" || typeof method !== "string" || !Number.isSafeInteger(version)) return undefined;
  const key = `${contract}/${version}`;
  const methods = Object.hasOwn(table, key) ? table[key] : undefined;
  if (methods === undefined || !Object.hasOwn(methods, method)) return undefined;
  const spec = methods[method];
  if (spec === undefined) return undefined;
  // A frozen spec cannot change after the check: it is served as it is.
  if (Object.isFrozen(spec)) return specProblem(spec) === null ? spec : undefined;
  // Anything else is read ONCE, every field as a data property (the deferred-spend flag included), and that one snapshot is
  // both what is checked and what is served, frozen: no field is read twice, so nothing can answer differently in between.
  const snap = snapshotOf(spec);
  if (snap === null || specProblem(snap) !== null) return undefined;
  return Object.freeze(snap) as unknown as MethodSpec;
}

/** One read of a spec's own fields (the six and `approvalSpend`), each a data property, or null. */
function snapshotOf(spec: object): Record<string, unknown> | null {
  const fields = dataFields(spec);
  if (fields === null) return null;
  try {
    const flag = Object.getOwnPropertyDescriptor(spec, "approvalSpend");
    if (flag === undefined) return { ...fields };
    if (!("value" in flag)) return null;
    return { ...fields, approvalSpend: flag.value };
  } catch {
    return null;
  }
}

/** The method's spec, or undefined (the daemon answers E_METHOD_NOT_FOUND). */
export function lookupMethod(contract: string, version: number, method: string): MethodSpec | undefined {
  return lookupMethodIn(contracts, contract, version, method);
}

/**
 * The envelope marks `idempotencyKey` optional because the requirement is
 * per method. The daemon MUST refuse a request without one when this returns
 * true (E_INVALID_ARGUMENT); nothing in the schema enforces it.
 */
export function requiresIdempotencyKey(contract: string, version: number, method: string): boolean {
  return lookupMethod(contract, version, method)?.idempotency === "required";
}
