// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { randomUUID } from "node:crypto";
import type { MessagePort } from "node:worker_threads";
import { z } from "zod";
import type { ChallengeAuditEvent } from "@axis/challenge";
import {
  Daemon,
  DaemonError,
  MemoryIdempotencyStore,
  memoryPair,
  protocolRegistry,
  type ContractRegistry,
  type DaemonAuditEvent,
  type Handler,
  type Identity,
  type IdentityVerifier,
  type Policy,
} from "@axis/daemon";
import type { Challenge, MethodSpec } from "@axis/protocol";
import {
  ChannelMux,
  ControlClient,
  createApprovals,
  createApprovalsHandlers,
  InMemoryTrustRegistry,
  RULES,
  RuleTablePolicy,
  userRule,
  type Approvals,
  type ChallengeLimits,
} from "../src/index.js";
import { memoryChannelPair, type MemoryEnd } from "../testing/memory-channel.js";
import { fakeClock } from "./helpers.js";

const approvalRef = z.strictObject({ challengeId: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/) });
/** A tier 3 method (no native step): the protocol has none yet. */
const tier3: MethodSpec = {
  request: z.strictObject({ id: z.string().max(64), approval: approvalRef.optional() }),
  response: z.strictObject({ done: z.literal(true) }),
  sideEffect: "destructive",
  tier: 3,
  idempotency: "required",
  timeoutMs: 2000,
};
/** Two tier-4 methods, the same but for where the approval is spent: by the gate (`spend4`), or by the handler (`defer4`). */
const spend4: MethodSpec = { ...tier3, tier: 4 };
const defer4: MethodSpec = { ...tier3, tier: 4, approvalSpend: "in-handler" };
/** A misdeclared spec: the flag below tier 4 (the pipeline refuses it). */
const defer3: MethodSpec = { ...tier3, approvalSpend: "in-handler" };
const TEST_METHODS: Readonly<Record<string, MethodSpec>> = { wipe: tier3, spend4, defer4, defer3 };
const registry: ContractRegistry = {
  lookup: (c, v, m) => (c === "axis.test" && v === 1 && Object.hasOwn(TEST_METHODS, m) ? TEST_METHODS[m] : protocolRegistry.lookup(c, v, m)),
  versions: (c) => (c === "axis.test" ? [1] : protocolRegistry.versions(c)),
};

export type Msg = { id?: string; ok?: boolean; type?: string; result?: Record<string, unknown>; error?: { code: string; message: string; details?: Record<string, unknown> } };

export class Client {
  readonly all: Msg[] = [];
  #waiters: Array<() => void> = [];
  #n = 0;
  #closed = false;
  constructor(readonly port: MessagePort) {
    port.on("message", (m: Msg) => {
      this.all.push(m);
      this.#waiters.splice(0).forEach((w) => w());
    });
    // A closed port ends every wait on it: a test that failed and tore the rig down must not leave a polling loop holding the process.
    port.on("close", () => {
      this.#closed = true;
      this.#waiters.splice(0).forEach((w) => w());
    });
  }
  /** `ms` is a hang guard, not an expectation: a reply that exists arrives however slowly a loaded host runs real git, and a lost one fails loudly after the guard. */
  async until(pred: (m: Msg) => boolean, ms = 120_000): Promise<Msg> {
    const end = Date.now() + ms;
    for (;;) {
      const hit = this.all.find(pred);
      if (hit) return hit;
      if (this.#closed) throw new Error("the client's port closed before the awaited message");
      if (Date.now() >= end) throw new Error(`timed out; got ${JSON.stringify(this.all).slice(0, 300)}`);
      await new Promise<void>((r) => {
        const t = setTimeout(r, 25);
        this.#waiters.push(() => (clearTimeout(t), r()));
      });
    }
  }
  /** Send a request and wait for its answer. */
  async call(contract: string, method: string, payload: unknown, key?: string): Promise<Msg> {
    const id = `q${++this.#n}`;
    this.send(contract, method, payload, id, key);
    const answer = this.until((m) => m.id === id);
    answer.catch(() => undefined); // a call abandoned by a failed test rejects when the port closes: that is not an unhandled rejection
    return answer;
  }
  send(contract: string, method: string, payload: unknown, id: string, key?: string): void {
    this.port.postMessage({ v: 1, id, contract, contractVersion: 1, method, payload, ...(key ? { idempotencyKey: key } : {}) });
  }
  async hello(): Promise<void> {
    this.port.postMessage({
      type: "hello",
      protocolVersions: [1],
      contracts: [{ id: "axis.worktrees", versions: [1] }, { id: "axis.approvals", versions: [1] }, { id: "axis.cli-runs", versions: [1] }, { id: "axis.runs", versions: [1] }, { id: "axis.test", versions: [1] }, { id: "axis.pages", versions: [1] }, { id: "axis.tasks", versions: [1] }, { id: "axis.plugins", versions: [1] }, { id: "axis.messages", versions: [1] }, { id: "axis.agents", versions: [1] }],
    });
    await this.until((m) => m.type !== undefined);
  }
}

export interface RigOptions {
  limits?: ChallengeLimits;
  /** Replace the rule-table policy (to prove a handler's own checks). */
  policy?: Policy;
  failAudit?: (e: ChallengeAuditEvent) => boolean;
  controlMaxPending?: number;
  nativeWaitLimit?: number;
  nativeWaitPerWindow?: number;
  /** Where the challenge events go instead of the in-memory list (a real `AuditLog`). */
  audit?: { append(e: ChallengeAuditEvent): unknown };
  /** The native dialog's words for a target (`createApprovals` `describe`). */
  describe?: ApprovalsDescribe;
}

/**
 * What `axis.test/1.defer4`'s handler does with its deferred spend, per call: refuse before it (as a journal refusal
 * would), spend and succeed, spend and then fail (as a failed commit would), succeed without spending (a handler bug),
 * or spend twice.
 */
export type DeferMode = "refuse" | "spend" | "spend-then-fail" | "no-spend" | "spend-twice" | "refuse-keep" | "swallow" | "keep-success";
type ApprovalsDescribe = NonNullable<Parameters<typeof createApprovals>[0]["describe"]>;

/** The attestation is "<actor>#<connection>#<window>" or "<actor>#<connection>#<window>#<window epoch>". */
const verifier: IdentityVerifier = {
  verify(att) {
    if (typeof att !== "string") return undefined;
    const [actor, conn, windowId, epoch] = att.split("#");
    return {
      ...(epoch === undefined ? {} : { windowEpoch: Number(epoch) }),
      connectionId: (conn as string).padEnd(22, "_"),
      windowId: windowId as string,
      actorId: `${actor}-id`,
      actor: actor as Identity["actor"],
      trusted: true,
      clientKind: "desktop",
    };
  },
};

export function newKey(): string {
  return randomUUID();
}

export async function rig(options: RigOptions = {}) {
  const clock = fakeClock();
  const challengeEvents: ChallengeAuditEvent[] = [];
  const rpcEvents: DaemonAuditEvent[] = [];
  const { a, b } = memoryChannelPair();
  const mux = new ChannelMux(a);
  const control = new ControlClient({ mux, ...(options.controlMaxPending ? { maxPending: options.controlMaxPending } : {}) });
  const supervisor: Array<Record<string, unknown>> = [];
  b.onMessage((m) => supervisor.push(m as Record<string, unknown>));
  const approvals: Approvals = createApprovals({
    audit: {
      append(e) {
        if (options.failAudit?.(e)) throw new Error("audit down");
        challengeEvents.push(e);
        options.audit?.append(e);
      },
    },
    control,
    clock,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.nativeWaitLimit ? { nativeWaitLimit: options.nativeWaitLimit } : {}),
    ...(options.nativeWaitPerWindow ? { nativeWaitPerWindow: options.nativeWaitPerWindow } : {}),
    ...(options.describe ? { describe: options.describe } : {}),
  });
  const trust = new InMemoryTrustRegistry();
  const runs: Array<{ id: string; approved: unknown; payload: unknown }> = [];
  const gates: Array<() => Promise<void>> = [];
  const daemon = new Daemon({
    identity: verifier,
    audit: { append: (e) => void rpcEvents.push(e) },
    registry,
    idempotency: new MemoryIdempotencyStore(),
    policy: options.policy ?? new RuleTablePolicy(trust, { ...RULES, "axis.test/1.wipe": userRule(3), "axis.test/1.spend4": userRule(4), "axis.test/1.defer4": userRule(4), "axis.test/1.defer3": userRule(3) }),
    approvals: approvals.gate,
  });
  const run: Handler = async (c, p) => {
    runs.push({ id: (p as { id: string }).id, approved: { ...(c.approved ?? {}) }, payload: p });
    for (const g of gates.splice(0)) await g();
    return { id: (p as { id: string }).id, state: "CLEANED" };
  };
  daemon.register("axis.approvals", 1, createApprovalsHandlers({ approvals: approvals.port }));
  daemon.register("axis.worktrees", 1, { remove: run });
  const deferModes: DeferMode[] = [];
  const spends: Array<{ spent: boolean; error?: string; kind?: string }> = [];
  const kept: Array<() => unknown> = [];
  const deferred: Handler = async (c, p) => {
    const mode = deferModes.shift() ?? "spend";
    runs.push({ id: (p as { id: string }).id, approved: c.approved === undefined ? undefined : { ...c.approved }, payload: p });
    for (const g of gates.splice(0)) await g();
    if ((mode === "refuse-keep" || mode === "keep-success") && typeof c.spendApproval === "function") kept.push(c.spendApproval);
    if (mode === "keep-success") return { done: true }; // keeps the spend for later and answers success without spending
    if (mode === "swallow") {
      // The token expires before the spend, which is refused; the handler swallows the refusal and answers success.
      clock.advance(31_000);
      try {
        c.spendApproval?.();
      } catch (e) {
        spends.push({ spent: false, error: String((e as { code?: unknown }).code) });
      }
      return { done: true };
    }
    if (mode === "refuse" || mode === "refuse-keep") throw new DaemonError("E_CONFLICT", "refused", { reason: "busy" });
    if (mode === "no-spend") return { done: true };
    if (typeof c.spendApproval !== "function") throw new Error("no deferred spend");
    try {
      const covered = c.spendApproval();
      spends.push({ spent: covered.method === "defer4" });
    } catch (e) {
      spends.push({ spent: false, error: String((e as { code?: unknown }).code) });
      throw e;
    }
    if (mode === "spend-twice") {
      try {
        c.spendApproval();
        spends.push({ spent: true });
      } catch (e) {
        spends.push({ spent: false, error: String((e as { code?: unknown }).code), kind: (e as Error).constructor.name });
      }
    }
    if (mode === "spend-then-fail") throw new Error("the commit failed");
    return { done: true };
  };
  daemon.register("axis.test", 1, {
    wipe: (async (c, p) => (await run(c, p), { done: true })) as Handler,
    spend4: (async (c, p) => (await run(c, p), { done: true })) as Handler,
    defer4: deferred,
    defer3: deferred,
  });
  const ports: MessagePort[] = [];
  const clients: Client[] = [];
  return {
    clock,
    approvals,
    control,
    challengeEvents,
    rpcEvents,
    supervisor,
    runs,
    /** Queue what the next `defer4` calls do (default: spend and succeed). */
    deferNext: (...m: DeferMode[]) => void deferModes.push(...m),
    /** What each deferred spend answered. */
    spends,
    /** The spends that `refuse-keep` handlers kept past their call. */
    kept,
    /** The next handler call waits for `g` before it answers (to overlap two calls). */
    holdNextRun: (g: () => Promise<void>) => void gates.push(g),
    peer: b as MemoryEnd,
    daemon,
    async connect(attestation = "user#conn-1#win-1"): Promise<Client> {
      const { client, server } = memoryPair();
      ports.push(client);
      const c = new Client(client);
      clients.push(c);
      daemon.accept(server, attestation);
      await c.hello();
      return c;
    },
    /** What the supervisor received as `native.confirm`. */
    nativeConfirms: () => supervisor.filter((m) => m["type"] === "native.confirm"),
    answer(challengeId: string, proof: string, confirmed: boolean, windowId = "win-1"): void {
      b.send({ type: "native.result", challengeId, proof, confirmed, windowId });
    },
    async cleanup(): Promise<void> {
      approvals.dispose();
      control.dispose();
      mux.dispose();
      daemon.stop();
      for (const p of ports) p.close();
      b.close();
    },
  };
}
export type Rig = Awaited<ReturnType<typeof rig>>;

export const challengeOf = (m: Msg): Challenge => (m.error?.details as { challenge: Challenge }).challenge;
export const wipePayload = (over: Record<string, unknown> = {}) => ({ id: "ws-1", ...over });
export const removePayload = (over: Record<string, unknown> = {}) => ({ id: "ws-1", ...over });
