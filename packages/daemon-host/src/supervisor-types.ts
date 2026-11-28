// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The daemon supervisor's types, exit codes and restart policy (split from supervisor.ts, which re-exports them).
import type { OutboundMessage } from "./control/messages.js";
import type { HmacSha256 } from "./main/attest-sign.js";

/** The exit codes the supervisor treats specially (equal to `EXIT` in `exit-codes.ts`; a test holds them equal). */
export const SUPERVISED_EXIT = Object.freeze({ OK: 0, UNSETTLED: 1, INTERNAL: 70, LOCK_HELD: 75, BAD_CONFIG: 78, DEGRADED: 79 } as const);

export type SupervisorState = "idle" | "starting" | "running" | "backoff" | "stopping" | "stopped" | "failed";

/** Why the supervisor is `failed`: a closed set, never text from the child. */
export type FailureReason = "lock_held" | "bad_config" | "degraded" | "crash_loop" | "pty_unavailable";

export interface DaemonChild {
  /** `transfer` carries the one port of a `connect` (Electron `MessagePortMain`); absent for every other message. */
  postMessage(message: unknown, transfer?: readonly unknown[]): void;
  /** Terminate now (no graceful path). */
  kill(): unknown;
  onMessage(handler: (message: unknown) => void): () => void;
  /** `code` is null when the child was ended by a signal. */
  onExit(handler: (code: number | null) => void): () => void;
}

export interface SupervisorTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** The part of `HostConfig` main decides; the attestation key is made here, per spawn. */
export interface SupervisedConfig {
  readonly dataDir: string;
  readonly worktreeRoot: string;
  readonly platform: "darwin" | "linux" | "win32";
  readonly logLevel: "debug" | "info" | "warn" | "error";
  readonly devDiagnostics: boolean;
}

export interface RestartPolicy {
  /** Restarts allowed inside `windowMs` (default 5). */
  readonly maxRestarts: number;
  readonly windowMs: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** A run that was `ready` this long forgets earlier crashes. */
  readonly stableMs: number;
  /** No `ready` within this long after the spawn is a crash (the child is killed). */
  readonly readyTimeoutMs: number;
  /** After `shutdown` is posted, kill once this long has passed without an exit. */
  readonly stopGraceMs: number;
}

export const DEFAULT_RESTART_POLICY: RestartPolicy = Object.freeze({
  maxRestarts: 5,
  windowMs: 600_000,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  stableMs: 60_000,
  readyTimeoutMs: 60_000,
  // The host's own shutdown is drain 10 s, settle 2 s, flush 5 s and the final anchor 1.5 s (design 8).
  stopGraceMs: 20_000,
});

/** Closed event names: the log of the supervisor never carries text from the child. */
export type SupervisorEvent = "spawned" | "ready" | "degraded" | "exited" | "restart_scheduled" | "failed" | "stopping" | "stopped" | "invalid_message" | "unanswered_request" | "fatal_reported" | "start_held";

export interface DaemonSupervisorOptions {
  /** Starts the FIXED entry (never a path from a renderer). */
  readonly spawn: () => DaemonChild;
  readonly config: SupervisedConfig;
  /** `n` random bytes, from a CSPRNG (the seam passes `crypto.randomBytes`). */
  readonly randomBytes: (n: number) => Uint8Array;
  readonly timers: SupervisorTimers;
  /** Monotonic milliseconds. */
  readonly now: () => number;
  readonly policy?: Partial<RestartPolicy>;
  readonly onEvent?: (event: SupervisorEvent, fields: { readonly code?: number | null; readonly reason?: string; readonly count?: number }) => void;
  /** Answers the host's requests (anchor, native confirm, trust, settings). Absent or silent: no answer, which the host treats as a refusal. */
  readonly onRequest?: (message: OutboundMessage, reply: (message: unknown) => void) => void;
  readonly onStateChange?: (state: SupervisorState, reason: FailureReason | undefined) => void;
  /** HMAC-SHA256 for signing connects (the seam passes `crypto.createHmac`). Absent: `connect` always refuses. */
  readonly hmacSha256?: HmacSha256;
  /** The daemon's answers in the pty control hand-over (OS-3h): routed here, never treated as requests. */
  readonly onHandover?: (message: { readonly type: "pty-control-adopted" | "pty-control-closed"; readonly generation: number }) => void;
  /**
   * The start gate (OS-3h): false while the pty process is not running. A spawn (first or restart) waits in `backoff` until
   * `resume()`, so the daemon never starts without a pty process to hand it a control port.
   */
  readonly mayStart?: () => boolean;
  /** Wall-clock milliseconds for `issuedAt` (the daemon judges freshness on its wall clock). Default `Date.now`. */
  readonly wallNow?: () => number;
}
