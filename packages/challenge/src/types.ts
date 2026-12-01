// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { ChallengeError } from "./errors.js";
import type { ActorId, ChallengeAuditSink } from "./schemas.js";

export interface ResolveResult {
  readonly challengeId: string;
  readonly state: "approved" | "denied" | "expired";
  /** True while a native confirmation is still outstanding. */
  readonly nativeRequired: boolean;
}

/** What `withdraw` did. `spent`: the approval was already consumed, so the action ran or is running. `ended`: it was already denied, expired or burned. */
export type WithdrawResult = { readonly withdrawn: true } | { readonly withdrawn: false; readonly reason: "spent" | "ended" };

/**
 * A deferred spend (`ChallengeManager.prepare`): every check of `consume` has passed and nothing is spent. `spend` is
 * synchronous and single-use; `succeeded` and `failed` write the completion row once the action has ended; `close`
 * ends the handle, after which `spend` throws.
 */
export interface PreparedSpend {
  spend(): ConfirmedAction;
  /** This handle spent the approval (set before the `authorised` row is written, so an audit failure still counts). */
  readonly spent: boolean;
  succeeded(): void;
  failed(error: unknown): never;
  close(): void;
  /**
   * After the action: a deferred spend that was REFUSED wrote its row inside the caller's transaction, which rolls back
   * with the refusal; this writes a closing `spend_refused` row outside it, once. Nothing when the spend succeeded.
   */
  recordRefusal(): void;
}

/** What `consume` hands to the action: the verified facts, nothing secret. */
export interface ConfirmedAction {
  readonly method: string;
  readonly target: string;
  readonly requester: ActorId;
}

export interface ChallengeManagerOptions {
  readonly audit: ChallengeAuditSink;
  /** Wall clock in epoch ms. Used only for the wire `expiresAt`; never for deadlines. */
  readonly now?: () => number;
  /** Monotonic clock in ms (default `performance.now`). Every internal TTL runs on this one, so a wall-clock step cannot extend a challenge or approval. */
  readonly monotonic?: () => number;
  /** Challenge lifetime. Default 60 s, at most 5 min. */
  readonly challengeTtlMs?: number;
  /** How long a fully confirmed approval stays usable. Default 30 s, at most 5 min. */
  readonly confirmationTtlMs?: number;
  /** Open challenges per requesting actor in one window. Default 8. One window's flood cannot block the same actor's approvals in another window. */
  readonly maxOutstandingPerActor?: number;
  /** Open challenges per requesting actor across all windows: the backstop. Default 32. */
  readonly maxOutstandingPerActorOverall?: number;
  /**
   * Open challenges shown in one window. Default 16. Keeps one window's backlog
   * from using every slot. Finished records linger for twice the challenge TTL
   * at whatever rate the user resolves them, so the per-window rate limit
   * (ADR 0003) is what bounds churn; this only bounds what is open at once.
   */
  readonly maxOutstandingPerWindow?: number;
  /** Open challenges overall. Default 128. */
  readonly maxOutstandingTotal?: number;
}

export type State = "PENDING" | "AWAITING_NATIVE" | "CONFIRMED" | "DENIED" | "EXPIRED" | "BURNED" | "CONSUMED";

export interface Record_ {
  readonly ref: string;
  readonly requester: ActorId;
  readonly connectionId: string;
  readonly windowId: string;
  readonly contract: string;
  readonly version: number;
  readonly method: string;
  readonly target: string;
  /** Digest of the approved request: contract, version, method and args. */
  readonly requestDigest: string;
  /** Digest shown on the challenge: request digest, target and content digest. */
  readonly digest: string;
  readonly tier: number;
  readonly native: boolean;
  /** Monotonic deadline. */
  readonly expiresAt: number;
  /** Wall-clock deadline, for display on the wire only. */
  readonly wallExpiresAt: number;
  nativeProof: string | null;
  proofTaken: boolean;
  state: State;
  tokenExpiresAt: number;
  endedAt: number;
  /**
   * Bumped on every change of the record's state, token or presence (each site in manager.ts), so a deferred spend can
   * refuse a record that changed in any way between its `prepare` and its `spend`.
   */
  generation: number;
}

export const OPEN: ReadonlySet<State> = new Set<State>(["PENDING", "AWAITING_NATIVE"]);
export const MAX_TTL = 300_000;

export function limit(value: number | undefined, fallback: number, max: number, name: string): number {
  const v = value ?? fallback;
  if (!Number.isInteger(v) || v < 1 || v > max) {
    throw new ChallengeError("E_INVALID_ARGUMENT", `${name} must be an integer from 1 to ${max}`);
  }
  return v;
}

/** What an audit event names: a record, or for an unknown id just the id's own hash, so refusing an unknown id costs the same as refusing a wrong caller. */
export interface Subject {
  readonly target: string;
  readonly method: string;
  readonly ref: string;
}
