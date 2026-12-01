// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { AxisError } from "@axis/audit";
import {
  ApprovalError,
  type ActorId,
  type ApprovalContent,
  type ApprovalGate,
  type ApprovalInput,
  type ConfirmedAction as DaemonConfirmedAction,
  type DeferredApproval,
} from "@axis/daemon";
import {
  ChallengeError,
  ChallengeManager,
  type ChallengeAuditSink,
  type ChallengeManagerOptions,
  type ResolveResult,
} from "@axis/challenge";
import type { Challenge, ChallengeDetail, ChallengeReference, ResolveChallengeRequest } from "@axis/protocol";
import type { Logger } from "../log/logger.js";
import { executeDeferred } from "./approvals-deferred.js";
import type { Clock } from "../ports/clock.js";
import { NativeBridge, type NativeControl, type NativeStats } from "./native-bridge.js";
import { PendingRegistry } from "./pending-registry.js";
import { PluginChallenges, type PluginChallengeDeps } from "./plugin-approvals.js";
import { createRunApprovals, type RunApprovals } from "./run-approvals.js";
import { detailWidth, nativeSummary } from "./summary.js";

/**
 * Challenge manager, gate adapter and native bridge (ticket H5, design section 5.2). `createApprovals` builds the one
 * `ChallengeManager` (with a synchronous audit sink, and the host's monotonic clock for every deadline), the
 * `ApprovalGate` the daemon takes as `DaemonOptions.approvals`, and the narrow port the `axis.approvals/1` handlers
 * use. Nothing here hands the manager, a proof or a challenge id to a handler.
 *
 * The adapter follows `docs/packages/daemon.md` "Wiring the daemon" and "Adapter rules" and adds nothing to them: both
 * `args` and `requestDigest: input.digest` go to `issue` and `consume` (the manager computes its own digest and
 * refuses a mismatch); identity comes only from `input.identity`, `input.actor` and `input.connectionId`; the
 * approval is spent by `consume` before the action runs and exactly once; a `ChallengeError` becomes an
 * `ApprovalError` over a closed set of codes and its text is never forwarded (the daemon owns the wire answer); and
 * `withdraw` and `withdrawConnection` never throw.
 */
export type ChallengeLimits = Pick<
  ChallengeManagerOptions,
  "challengeTtlMs" | "confirmationTtlMs" | "maxOutstandingPerActor" | "maxOutstandingPerActorOverall" | "maxOutstandingPerWindow" | "maxOutstandingTotal"
>;

export interface ApprovalsDeps {
  /** Synchronous (see `createChallengeAuditSink`). */
  readonly audit: ChallengeAuditSink;
  readonly control: NativeControl;
  readonly clock: Pick<Clock, "now" | "monotonic">;
  readonly limits?: ChallengeLimits;
  readonly logger?: Logger;
  /**
   * Native waits at once (an integer from 1 to 32, default 16, at most the manager's total). Each holds a slot of the
   * control client, which is shared with `trust.check`, `anchor.get` and `settings.get`, so keep it well below its `maxPending` (64).
   */
  readonly nativeWaitLimit?: number;
  /** Native waits of one window at once: an integer from 1 to `nativeWaitLimit` (default half of it, rounded up). */
  readonly nativeWaitPerWindow?: number;
  /**
   * Called with the final tier first thing in `issue` (before any challenge, quota or dialog) and in `execute` (before
   * the spend, so a refusal costs nothing and a retry keeps its approval). Synchronous only: a function that returns a
   * promise is refused, because a rejection would be ignored. Whatever it throws reaches the daemon unchanged. The
   * host composition (H12) passes `anchorPreflight(services.anchors)` here (from ticket H4): a `DaemonError` `E_UNAVAILABLE` from it is
   * answered as that closed error, before anything is issued or spent.
   */
  readonly preflight?: (tier: number) => void;
  /**
   * What a content hook knows about the target in words (a workspace name, a plan or finding summary), for the native
   * dialog. Display text only; an unsafe or empty answer, or a throw, falls back to the challenge's target summary.
   */
  readonly describe?: (input: ApprovalInput, content: ApprovalContent) => string | undefined;
  /**
   * Mints the opaque capability of a destructive library call (design section 5.2: for worktrees `markDiscardConfirmed`,
   * see `gate/worktrees-confirm.ts`). Called INSIDE the approval action, after the approval was spent, with the
   * content the user confirmed; the result is handed to the handler as `ctx.approved.capability`. A throw fails the
   * action (the approval is already spent). Absent, or `undefined` for a method that needs none: no capability.
   */
  readonly capability?: (input: ApprovalInput, content: ApprovalContent) => unknown;
  /**
   * The plugin branch's dependencies (PV-K1e-a2, `gate/plugin-approvals.ts`). Absent, every challenge a plugin causes is refused
   * before it exists: the host passes them from PV-K1e-b on, when the plugin handlers open.
   */
  readonly plugins?: PluginChallengeDeps;
}

/** What the `axis.approvals/1` handlers may do. The caller is the attested identity, never a payload value. */
export interface ApprovalsPort {
  resolve(caller: { readonly actor: string; readonly windowId: string }, request: ResolveChallengeRequest): ResolveResult;
  pending(windowId: string): Challenge[];
  /** The full request of one pending plugin challenge of the caller's window, or undefined for every other case alike. */
  detail(caller: { readonly actor: string; readonly windowId: string; readonly clientKind: string }, challengeId: string): ChallengeDetail | undefined;
}

export interface ApprovalsStats {
  readonly pending: number;
  readonly native: NativeStats;
  readonly withdrawErrors: number;
}

export interface Approvals {
  readonly gate: ApprovalGate;
  readonly port: ApprovalsPort;
  /** Composer tool-call approvals over the same manager and listing (`gate/run-approvals.ts`, DMN-3). */
  readonly runs: RunApprovals;
  stats(): ApprovalsStats;
  /**
   * End every open challenge of one plugin in one project at once, as its requester (PV-K2 K2-g1: a revoke or a disable). Never
   * another plugin's, another project's or a user's challenge. Returns how many were ended. Never throws.
   */
  endPlugin(pluginId: string, projectId: string): number;
  /** Cancel every native wait and forget every listing. Idempotent. */
  dispose(): void;
}

const TERMINAL: ReadonlySet<string> = new Set(["DENIED", "EXPIRED", "BURNED", "CONSUMED"]);
/**
 * Methods whose native line must come from their content hook's note (audit A, L4): for a plugin grant or enable the target alone
 * (`plugin:<project>/<plugin>`) does not name the permission, so a missing note (an evicted one) refuses the challenge instead.
 */
const LINE_REQUIRED: ReadonlySet<string> = new Set(["axis.plugins/1.grant", "axis.plugins/1.enable"]);
const GATE_CODES: ReadonlySet<string> = new Set(["E_POLICY_DENIED", "E_CONFLICT", "E_BACKPRESSURE", "E_INVALID_ARGUMENT"]);
type GateCode = "E_POLICY_DENIED" | "E_CONFLICT" | "E_BACKPRESSURE" | "E_INVALID_ARGUMENT";

/**
 * A `ChallengeError` as the gate must throw it. A refusal keeps one of four codes and nothing else; an action failure
 * (`detail.executed`) is thrown as it is (the daemon answers `E_INTERNAL`; whether the key is freed or kept
 * unknown depends on whether the action itself succeeded, and its text never reaches the wire); everything else is an opaque error, which the daemon also answers `E_INTERNAL`.
 */
function toGateError(error: unknown): Error {
  if (error instanceof ChallengeError) {
    if (error.detail["executed"] === true) return error;
    if (GATE_CODES.has(error.code)) return new ApprovalError(error.code as GateCode);
  }
  return new Error("approval failed");
}

/** A desktop identity's window epoch (OS-3.2b), as the native confirmation carries it; nothing for any other identity. */
function epochOf(identity: { readonly clientKind: string }): { readonly windowEpoch?: number } {
  const epoch = (identity as { readonly windowEpoch?: unknown }).windowEpoch;
  return identity.clientKind === "desktop" && typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 1 ? { windowEpoch: epoch } : {};
}

export function createApprovals(deps: ApprovalsDeps): Approvals {
  const { clock } = deps;
  const manager = new ChallengeManager({
    audit: deps.audit,
    now: () => clock.now(),
    monotonic: () => clock.monotonic(),
    ...deps.limits,
  });
  const waitLimit = deps.nativeWaitLimit ?? 16;
  const perWindow = deps.nativeWaitPerWindow;
  const validInt = (n: number, max: number): boolean => Number.isInteger(n) && n >= 1 && n <= max;
  if (!validInt(waitLimit, 32)) throw new AxisError("E_INVALID_ARGUMENT", "Invalid nativeWaitLimit");
  if (perWindow !== undefined && !validInt(perWindow, waitLimit)) throw new AxisError("E_INVALID_ARGUMENT", "Invalid nativeWaitPerWindow");
  const ttl = deps.limits?.challengeTtlMs ?? 60_000;
  const total = deps.limits?.maxOutstandingTotal ?? 128;
  const registry = new PendingRegistry({ monotonic: () => clock.monotonic(), ttlMs: ttl, cap: Math.min(total * 2, 131_072) });
  let withdrawErrors = 0;

  const bridge = new NativeBridge({
    control: deps.control,
    monotonic: () => clock.monotonic(),
    ttlMs: ttl,
    maxEntries: Math.min(waitLimit, total),
    ...(perWindow === undefined ? {} : { maxPerWindow: Math.min(perWindow, waitLimit, total) }),
    onLost: (l) => {
      quietWithdraw(l.challengeId, { actor: l.actor as ActorId, connectionId: l.connectionId });
      runs.ended(l.challengeId);
    },
    apply: (a) => {
      try {
        const result = manager.confirmNative({ windowId: a.windowId }, { challengeId: a.challengeId, proof: a.proof, confirmed: a.confirmed });
        runs.confirmed(result);
      } catch (e) {
        runs.ended(a.challengeId); // a burned or ended challenge: a run's wait declines
        throw e;
      } finally {
        registry.remove(a.challengeId);
      }
    },
  });

  /** The synchronous preflight only: an async one would be ignored (fail open), so a promise is refused. */
  const preflight = (tier: number): void => {
    if (deps.preflight === undefined) return;
    const result: unknown = deps.preflight(tier);
    if (typeof (result as { then?: unknown } | null | undefined)?.then === "function") {
      Promise.resolve(result).catch(() => undefined);
      throw new AxisError("E_INTERNAL", "The preflight check must be synchronous", { reason: "preflight_async" });
    }
  };

  const runs = createRunApprovals({
    manager,
    listing: registry,
    now: () => clock.now(),
    ttlMs: ttl,
    preflight,
    native: { reserve: (w) => bridge.reserve(w), start: (r, held) => bridge.start(r, held), end: (id) => bridge.end(id) },
  });

  // Challenges whose connection closed while `issue` waited for the native request: not listed, not withdrawn twice.
  const gone = new Set<string>();
  const inflight = new Map<string, string>();

  const describe = (input: ApprovalInput, content: ApprovalContent): string | undefined => {
    try {
      const text = deps.describe?.(input, content);
      return typeof text === "string" ? text : undefined;
    } catch {
      return undefined;
    }
  };

  // The tier each live challenge was ISSUED at. `execute` is handed a tier by its caller and the challenge manager does not
  // compare it, so a challenge issued at 3 (no native dialog) could otherwise be executed as 4 and be given a capability.
  // Kept until the challenge is spent (resolve and withdraw end other things first); bounded, the oldest goes first.
  const issuedTiers = new Map<string, number>();
  const ISSUED_CAP = Math.min(total * 2, 131_072);

  const plugins = new PluginChallenges({
    deps: deps.plugins,
    monotonic: () => clock.monotonic(),
    lifetimeMs: ttl + (deps.limits?.confirmationTtlMs ?? 30_000),
    audit: deps.audit,
  });

  const forget = (challengeId: string): void => {
    registry.remove(challengeId);
    bridge.end(challengeId);
    plugins.forget(challengeId);
  };

  /**
   * A plugin challenge whose binding no longer holds is ended for good. Any call on its id may get here (a bystander's too), but
   * the withdraw always uses the requester's own identity, and it ends only a challenge whose binding has already failed.
   */
  const endUnbound = (challengeId: string): boolean => {
    const h = plugins.holds(challengeId);
    if (!h.plugin || h.ok) return false;
    quietWithdraw(challengeId, { actor: h.actor as ActorId, connectionId: h.connectionId });
    forget(challengeId);
    return true;
  };

  const quietWithdraw = (challengeId: string, caller: { actor: ActorId; connectionId: string }): void => {
    try {
      manager.withdraw(challengeId, caller);
      // Only the requester gets here: a bystander is refused (and counted) and ends nothing.
      forget(challengeId);
    } catch {
      withdrawErrors++;
    }
  };

  /** What `execute` and `executeDeferred` (gate/approvals-deferred.ts) check before any spend: a refusal costs nothing. */
  const beforeSpend = (input: ApprovalInput, approval: ChallengeReference) => {
    if (!Number.isInteger(input.tier)) throw new ApprovalError("E_INVALID_ARGUMENT");
    preflight(input.tier);
    // The tier the call claims must be the tier the challenge was issued at (checked before the spend, so a refusal costs nothing).
    const issuedAt = issuedTiers.get(approval.challengeId);
    if (issuedAt !== undefined && issuedAt !== input.tier) throw new ApprovalError("E_CONFLICT");
    // A plugin approval is spent only while its binding (grant generation, host window) still holds; the content hook's
    // digest is checked again by the manager, and PV-K1e-b's action re-checks under the project mutex.
    if (endUnbound(approval.challengeId)) throw new ApprovalError("E_CONFLICT");
    // Fail closed: a plugin connection spends only an approval whose binding is tracked. The entry outlives
    // the manager's token, so this refuses nothing today; it keeps the spend checked if that ever stops being true.
    const tracked = input.identity.clientKind === "plugin" ? plugins.tracked(approval.challengeId) : undefined;
    if (input.identity.clientKind === "plugin" && tracked === undefined) throw new ApprovalError("E_CONFLICT");
    return { issuedAt, tracked };
  };

  const gate: ApprovalGate = {
    async issue(input: ApprovalInput, content: ApprovalContent): Promise<Challenge> {
      // A tier is an integer: anything else (the manager would default it to the native tier) is refused before anything exists.
      if (!Number.isInteger(input.tier)) throw new ApprovalError("E_INVALID_ARGUMENT");
      preflight(input.tier);
      // A plugin's challenge goes to its host window, after its bounds and binding are checked (refused outright when the
      // plugin branch is not wired: PV-K1e-a2 is inert until PV-K1e-b).
      const plugin = input.identity.clientKind === "plugin" ? plugins.prepare(input, content) : undefined;
      const windowId = plugin?.windowId ?? input.identity.windowId;
      // A native wait is reserved BEFORE the challenge exists, so a full bridge refuses with no challenge, no audit row
      // and no quota used (a withdrawn challenge would keep counting against its window for the whole TTL).
      let reservation: { release(): void } | undefined;
      if (input.tier >= 4) {
        reservation = bridge.reserve(input.identity.windowId);
        if (reservation === undefined) throw new ApprovalError("E_BACKPRESSURE");
      }
      let challenge: Challenge;
      try {
        challenge = manager.issue({
          contract: input.contract,
          version: input.contractVersion,
          method: input.method,
          args: input.args,
          requestDigest: input.digest,
          target: content.target,
          contentDigest: content.contentDigest,
          actor: input.actor,
          connectionId: input.connectionId,
          windowId,
          tier: input.tier,
        });
        plugin?.track(challenge.challengeId);
      } catch (e) {
        reservation?.release();
        throw toGateError(e);
      }
      issuedTiers.set(challenge.challengeId, input.tier);
      while (issuedTiers.size > ISSUED_CAP) issuedTiers.delete(issuedTiers.keys().next().value as string);
      const caller = { actor: input.actor, connectionId: input.connectionId };
      inflight.set(challenge.challengeId, input.connectionId);
      try {
        if (challenge.nativeConfirmationRequired) {
          // Once, right after issue and before the challenge reaches anyone: the proof goes to the supervisor only.
          const action = `${input.contract}/${input.contractVersion}.${input.method}`;
          const line = describe(input, content);
          // Fail closed before the proof is taken: the catch below withdraws the challenge, which nobody has seen.
          // An empty, blank or zero-width-only note counts as missing too (review of the audit-A fix, N2).
          if (LINE_REQUIRED.has(action) && (line === undefined || line.replace(/[\p{Z}\p{Cc}\p{Cf}\s]/gu, "") === "")) throw new Error("no native line");
          const proof = manager.takeNativeProof(challenge.challengeId);
          if (proof === null) throw new Error("no native proof");
          await bridge.start({
            challengeId: challenge.challengeId,
            proof,
            windowId: input.identity.windowId,
            // OS-3.2b: the lifetime the request was made in; main refuses to show it over a later document.
            ...epochOf(input.identity),
            connectionId: input.connectionId,
            actor: input.actor,
            summary: nativeSummary(action, challenge.targetSummary, line, detailWidth(action)),
          }, reservation);
        }
        // The connection may have closed during the wait: `withdrawConnection` already ended the challenge.
        if (gone.has(challenge.challengeId)) {
          bridge.end(challenge.challengeId);
        } else {
          registry.add(challenge, windowId, input.connectionId, plugins.requester(challenge.challengeId));
        }
      } catch (e) {
        reservation?.release();
        // The user is never asked to approve something whose native dialog could not be started (a closed channel, no
        // free control slot, a full bridge): the challenge ends here and nobody has seen it.
        quietWithdraw(challenge.challengeId, caller);
        forget(challenge.challengeId);
        if (e instanceof Error && (e as { code?: unknown }).code === "E_BACKPRESSURE") throw new ApprovalError("E_BACKPRESSURE");
        throw new Error("native confirmation unavailable");
      } finally {
        inflight.delete(challenge.challengeId);
      }
      return challenge;
    },

    async execute<T>(
      input: ApprovalInput,
      approval: ChallengeReference,
      content: ApprovalContent,
      action: (confirmed: DaemonConfirmedAction) => Promise<T>,
    ): Promise<T> {
      const { issuedAt, tracked } = beforeSpend(input, approval);
      try {
        const result = await manager.consume(
          approval.challengeId,
          { actor: input.actor, connectionId: input.connectionId },
          {
            contract: input.contract,
            version: input.contractVersion,
            method: input.method,
            args: input.args,
            requestDigest: input.digest,
            target: content.target,
            currentContentDigest: content.contentDigest,
          },
          (confirmed) => {
            // An unknown issue tier gets none. A plugin challenge hands the handler what its binding recorded at issue (the approved
            // grant generation, review K2 S2), so the handler compares the live grant with what the user approved.
            const capability = issuedAt === input.tier ? (tracked?.approved ?? deps.capability?.(input, content)) : undefined;
            return action(capability === undefined ? confirmed : { ...confirmed, capability });
          },
        );
        forget(approval.challengeId);
        issuedTiers.delete(approval.challengeId);
        return result;
      } catch (e) {
        // The approval was spent only when the action ran. Any other refusal (a bystander, a retry that came before
        // the native answer) leaves the challenge and its native wait as they were; expiry ends what is stale.
        if (e instanceof ChallengeError && e.detail["executed"] === true) {
          forget(approval.challengeId);
          issuedTiers.delete(approval.challengeId);
        } else if (tracked !== undefined && tracked.actor === input.actor && tracked.connectionId === input.connectionId && e instanceof ChallengeError && (e.code === "E_CONFLICT" || e.code === "E_POLICY_DENIED") && (e.detail["state"] === undefined || TERMINAL.has(String(e.detail["state"])))) {
          // The plugin's own spend that the manager ended without running it (a request or content mismatch, an expired token):
          // free its one open slot now instead of at the entry's deadline (review a2-1b N4). A spend that came before the user's
          // answer (`not_live` with a live state) ends nothing and frees nothing; nor does a bystander's refusal.
          plugins.forget(approval.challengeId);
        }
        throw toGateError(e);
      }
    },

    executeDeferred: <T>(input: ApprovalInput, approval: ChallengeReference, content: ApprovalContent, action: (deferred: DeferredApproval) => Promise<T>): Promise<T> =>
      executeDeferred({ manager, beforeSpend, forget, issuedTiers, toGateError }, input, approval, content, action),

    withdraw(challengeId: string, caller: { readonly actor: ActorId; readonly connectionId: string }): unknown {
      // Ended already by its connection closing during `issue`: nothing to withdraw, and no audit row for it.
      if (gone.delete(challengeId)) return (plugins.forget(challengeId), undefined);
      quietWithdraw(challengeId, { actor: caller.actor, connectionId: caller.connectionId });
      return undefined;
    },

    withdrawConnection(connectionId: string): unknown {
      try {
        manager.withdrawConnection(connectionId);
      } catch {
        withdrawErrors++;
      }
      for (const [id, conn] of inflight) {
        if (conn === connectionId) {
          gone.add(id);
          if (gone.size > 256) gone.delete(gone.values().next().value as string);
        }
      }
      registry.removeConnection(connectionId);
      plugins.forgetConnection(connectionId);
      bridge.endConnection(connectionId);
      return undefined;
    },
  };

  const port: ApprovalsPort = {
    resolve(caller, request) {
      // A plugin challenge whose binding no longer holds is ended first; the manager then answers as for any ended challenge.
      endUnbound(request.challengeId);
      let result: ResolveResult;
      try {
        result = manager.resolve(caller, request);
      } catch (e) {
        // A burn (a digest that no longer matches) ends the challenge: close its dialog and its listing. A refusal
        // that names a live state (a second approve while the dialog is open) leaves both alone.
        const state = e instanceof ChallengeError ? e.detail["state"] : undefined;
        if (e instanceof ChallengeError && e.code === "E_CONFLICT" && (state === undefined || TERMINAL.has(String(state)))) {
          forget(request.challengeId);
          runs.ended(request.challengeId);
        }
        throw e;
      }
      // A run's wait learns of the user's approval first: the dialog's answer may be applied at once just below.
      runs.settled(result);
      if (result.state === "approved" && result.nativeRequired) {
        // Approved by the user: no longer a prompt to answer, though the dialog is still awaited.
        registry.remove(result.challengeId);
        bridge.userApproved(result.challengeId);
      } else if (result.state === "approved") {
        // Approved, waiting to be spent: no longer listed, but a plugin approval keeps its binding until the spend checks it.
        registry.remove(result.challengeId);
        bridge.end(result.challengeId);
      } else forget(result.challengeId);
      return result;
    },
    // A plugin challenge whose binding no longer holds (its host window's lifetime ended, PV-K2 K2-g4b; or its grant changed) is
    // ended here too, so a reopened window never lists a card from the lifetime before.
    pending: (windowId) => {
      for (const c of registry.list(windowId)) endUnbound(c.challengeId);
      return registry.list(windowId);
    },
    detail: (caller, challengeId) => {
      endUnbound(challengeId);
      return plugins.detail(caller, challengeId, registry.has(challengeId));
    },
  };

  let disposed = false;
  return {
    gate,
    port,
    runs,
    stats: () => Object.freeze({ pending: registry.size, native: bridge.stats(), withdrawErrors }),
    endPlugin(pluginId: string, projectId: string): number {
      let ended = 0;
      for (const c of plugins.ofPlugin(pluginId, projectId)) {
        quietWithdraw(c.challengeId, { actor: c.actor as ActorId, connectionId: c.connectionId });
        forget(c.challengeId);
        runs.ended(c.challengeId);
        ended++;
      }
      return ended;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      runs.dispose();
      bridge.dispose();
      registry.clear();
      plugins.clear();
      issuedTiers.clear();
    },
  };
}
