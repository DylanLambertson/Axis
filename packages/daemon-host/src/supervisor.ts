// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { inboundMessageSchema, outboundMessageSchema, type InboundMessage } from "./control/messages.js";
import { base64url, signMainAttestation, type MainIdentity } from "./main/attest-sign.js";

/** The project messages main starts (`sendProject`); nothing else goes that way. */
const PROJECT_TYPES: ReadonlySet<string> = new Set(["projects.inspect", "projects.register", "projects.trust", "projects.describe"]);

/**
 * The parent side of the daemon host (ticket X1, design `docs/design/daemon-host-entry.md`): spawn the fixed entry, send `init`,
 * watch it, restart it under a bounded policy, and stop it with a `shutdown` message before any kill. It runs in Electron main
 * through the overlay seam (`vs/axis/code/electron-main/axisMainSeam.ts`), so this file imports no `electron`, no `@axis/*`
 * package and no Node module: only the control message schemas. It is injected with everything that touches the world (the child,
 * timers, the monotonic clock, random bytes), so it is tested without Electron, a process or a real timer.
 *
 * Exit codes (the numbers of `exit-codes.ts`, held equal by `supervisor.test.ts`):
 * - 75 (another daemon holds the data directory), 78 (the configuration or the data directory was refused, or a required port is
 *   missing) and 79 (degraded, asked to stop): NEVER restarted. Starting again cannot succeed and would only repeat the refusal.
 * - Anything else while not stopping (1, 70, 0 without a request, another code, a signal, no `ready` in time): restarted with
 *   exponential backoff, at most `maxRestarts` times in `windowMs`; one more is `failed` with reason `crash_loop` and stays down.
 * - A stop that was requested: never restarted, whatever the code.
 * A run that stayed `ready` for `stableMs` forgets earlier crashes.
 *
 * What main does NOT do here (no answer is a refusal on the host side, design 6.3): anchor storage, native confirmation, trust
 * checks and settings. `onRequest` is where main plugs them in (`main/answers.ts`, ticket X1c); without it every request goes
 * unanswered, so the host runs degraded or refuses (a missing `anchor.get` answer is degraded mode, a missing `native.result` is a
 * declined dialog).
 *
 * The attestation key (ticket X1b, `docs/design/main-answers.md` section 2): the supervisor keeps a copy of the current
 * generation's key bytes from the spawn until that child exits, a spawn fails, it fails or it stops, and zeroes it then. It never
 * hands the key out: `connect(identity, port)` signs here and posts the `connect` message with the one transferred port.
 */

export * from "./supervisor-types.js";
import { DEFAULT_RESTART_POLICY, SUPERVISED_EXIT, type DaemonChild, type DaemonSupervisorOptions, type FailureReason, type RestartPolicy, type SupervisorEvent, type SupervisorState } from "./supervisor-types.js";

export * from "./supervisor-env.js";

const KEY_BYTES = 32;
const MIN_DISTINCT = 16;
const KEY_TRIES = 8;

export class DaemonSupervisor {
  readonly #o: DaemonSupervisorOptions;
  readonly #policy: RestartPolicy;
  #state: SupervisorState = "idle";
  #failure: FailureReason | undefined;
  #fatalReason: string | undefined;
  #held = false;
  #child: DaemonChild | undefined;
  #generation = 0;
  #offs: Array<() => void> = [];
  #readyTimer: unknown;
  #backoffTimer: unknown;
  #stopTimer: unknown;
  #stopWaiters: Array<() => void> = [];
  #crashes: number[] = [];
  #readyAt: number | undefined;
  #sentReady = false;
  #unansweredLogged = 0;
  /** The current generation's key bytes; zeroed and dropped when that child is gone. */
  #key: Uint8Array | undefined;

  constructor(options: DaemonSupervisorOptions) {
    this.#o = options;
    this.#policy = { ...DEFAULT_RESTART_POLICY, ...options.policy };
  }

  state(): SupervisorState {
    return this.#state;
  }

  /**
   * A start held by `mayStart` goes ahead now (OS-3h: the pty process is running again). No effect otherwise.
   */
  resume(): void {
    if (this.#held && this.#state === "backoff") this.#spawn();
  }

  /**
   * A start held by `mayStart` ends here, reported as failed with `reason` (OS-3h review S1: the pty process will not come back,
   * so waiting would be silent forever). No effect unless a start is held.
   */
  failHeld(reason: FailureReason): void {
    if (this.#held && this.#state === "backoff") {
      this.#held = false;
      this.#fail(reason);
    }
  }

  /**
   * A daemon that ended `pty_required` (exit 78 after its wait for a control port) is started again: the pty process was down,
   * which is no configuration failure. Any other failure stays. True when it restarted. The caller does this once per pty child.
   */
  restartAfterPtyRequired(): boolean {
    if (this.#state !== "failed" || this.#failure !== "bad_config" || this.#fatalReason !== "pty_required") return false;
    this.#failure = undefined;
    this.#crashes = [];
    this.#spawn();
    return true;
  }

  failure(): FailureReason | undefined {
    return this.#failure;
  }

  /** Spawn the host once. A second call, or a call after a stop or a failure, does nothing (no restart on request). */
  start(): void {
    if (this.#state !== "idle") return;
    this.#spawn();
  }

  /**
   * Stop on app quit: post `shutdown`, wait for the exit, kill after `stopGraceMs`. Resolves when the child is gone (or there was none).
   * A restart waiting in backoff is cancelled. Safe to call again; every call resolves.
   */
  shutdown(): Promise<void> {
    if (this.#state === "stopped" || this.#state === "failed" || this.#state === "idle") {
      if (this.#state === "idle") this.#set("stopped");
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.#stopWaiters.push(resolve);
      if (this.#state === "stopping") return;
      this.#set("stopping");
      this.#emit("stopping", {});
      this.#clearTimers();
      const child = this.#child;
      if (child === undefined) {
        this.#finishStop();
        return;
      }
      try {
        child.postMessage({ type: "shutdown" });
      } catch {
        // a closed channel: the kill below ends it
      }
      this.#stopTimer = this.#o.timers.set(() => this.#killNow(), this.#policy.stopGraceMs);
    });
  }

  /**
   * Broker one renderer connection (ticket X1b): sign `identity` with the current generation's key and post `connect` with the
   * one port. `false` (and nothing posted) unless the host is `running` (it sent `ready`; a degraded host is running) and a MAC
   * function was given. The caller closes the port on `false`. Never throws.
   */
  connect(identity: MainIdentity, port: unknown): boolean {
    const child = this.#child;
    const key = this.#key;
    const hmac = this.#o.hmacSha256;
    if (this.#state !== "running" || child === undefined || key === undefined || hmac === undefined) return false;
    try {
      const attestation = signMainAttestation(hmac, key, identity, (this.#o.wallNow ?? Date.now)());
      child.postMessage({ type: "connect", attestation }, [port]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Post one of the project messages main starts (`projects.inspect`, `projects.register`, `projects.trust`; main only, after its
   * own dialog: docs/design/project-registration-and-trust.md §4.3). It is checked against the host's inbound schema first, so a
   * malformed message is never posted. `false` unless the host is `running`. Never throws.
   */
  sendProject(message: Extract<InboundMessage, { type: "projects.inspect" | "projects.register" | "projects.trust" | "projects.describe" }>): boolean {
    const child = this.#child;
    if (this.#state !== "running" || child === undefined) return false;
    const parsed = inboundMessageSchema.safeParse(message);
    if (!parsed.success || !PROJECT_TYPES.has(parsed.data.type)) return false;
    try {
      child.postMessage(parsed.data);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Post `window.gone` for a code window (PV-K2 K2-g4a; main's sender is `main/window-lifecycle.ts`). It is checked against the
   * host's inbound schema first, so only a `w<n>` id is ever posted. `false` unless the host is `running`. Never throws.
   */
  windowGone(windowId: string, epoch: number): boolean {
    const child = this.#child;
    if (this.#state !== "running" || child === undefined) return false;
    const parsed = inboundMessageSchema.safeParse({ type: "window.gone", windowId, epoch });
    if (!parsed.success || parsed.data.type !== "window.gone") return false;
    try {
      child.postMessage(parsed.data);
      return true;
    } catch {
      return false;
    }
  }

  // ---- internals ----------------------------------------------------------------------------------------------

  #dropKey(): void {
    this.#key?.fill(0);
    this.#key = undefined;
  }

  #spawn(): void {
    if (this.#o.mayStart !== undefined && !this.#o.mayStart()) {
      this.#held = true;
      this.#set("backoff");
      this.#emit("start_held", {});
      return;
    }
    this.#held = false;
    this.#fatalReason = undefined;
    const generation = ++this.#generation;
    this.#sentReady = false;
    this.#readyAt = undefined;
    this.#set("starting");
    // The key first: a source that cannot give random bytes must not even fork a host (it is a counted crash).
    this.#dropKey();
    let keyBytes: Uint8Array;
    try {
      keyBytes = this.#freshKey();
    } catch {
      this.#onCrash(null, generation);
      return;
    }
    const key = base64url(keyBytes);
    let child: DaemonChild;
    try {
      child = this.#o.spawn();
    } catch {
      // A spawn that throws is a crash (counted), not a reason to stay silent.
      keyBytes.fill(0);
      this.#onCrash(null, generation);
      return;
    }
    this.#key = keyBytes;
    this.#child = child;
    this.#offs.push(child.onMessage((m) => this.#onMessage(m, generation)));
    this.#offs.push(child.onExit((code) => this.#onExit(code, generation)));
    this.#emit("spawned", {});
    this.#readyTimer = this.#o.timers.set(() => {
      // No `ready` in time: kill; the exit is then handled as a crash.
      if (generation === this.#generation && this.#state === "starting") this.#killNow();
    }, this.#policy.readyTimeoutMs);
    try {
      child.postMessage({ type: "init", config: { ...this.#o.config, attestationKey: key } });
    } catch {
      this.#killNow();
    }
  }

  #freshKey(): Uint8Array {
    for (let i = 0; i < KEY_TRIES; i++) {
      const bytes = this.#o.randomBytes(KEY_BYTES);
      // A copy: the source's buffer is not ours to keep or zero.
      if (bytes.length === KEY_BYTES && new Set(bytes).size >= MIN_DISTINCT) return new Uint8Array(bytes);
    }
    // A source that cannot give random bytes must not start a host.
    throw new Error("no random key");
  }

  #onMessage(raw: unknown, generation: number): void {
    if (generation !== this.#generation) return; // a stale child
    const parsed = outboundMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.#emit("invalid_message", {});
      return;
    }
    const m = parsed.data;
    switch (m.type) {
      case "ready":
        if (this.#sentReady || this.#state !== "starting") return;
        this.#sentReady = true;
        this.#readyAt = this.#o.now();
        if (this.#readyTimer !== undefined) this.#o.timers.clear(this.#readyTimer);
        this.#readyTimer = undefined;
        this.#set("running");
        this.#emit(m.degraded === undefined ? "ready" : "degraded", m.degraded === undefined ? {} : { reason: m.degraded });
        return;
      case "fatal":
        this.#fatalReason = m.reason ?? m.code;
        this.#emit("fatal_reported", { reason: m.reason ?? m.code });
        return;
      case "pty-control-adopted":
      case "pty-control-closed":
        try {
          this.#o.onHandover?.(m);
        } catch {
          // an observer never changes the state machine
        }
        return;
      case "log":
        return;
      default: {
        const child = this.#child;
        const reply = (message: unknown): void => {
          if (generation !== this.#generation || child === undefined) return;
          try {
            child.postMessage(message);
          } catch {
            // closed
          }
        };
        if (this.#o.onRequest === undefined) {
          if (this.#unansweredLogged++ < 16) this.#emit("unanswered_request", { reason: m.type });
          return;
        }
        try {
          this.#o.onRequest(m, reply);
        } catch {
          // a failing handler is no answer
        }
      }
    }
  }

  #onExit(code: number | null, generation: number): void {
    if (generation !== this.#generation) return;
    this.#clearTimers();
    for (const off of this.#offs.splice(0)) off();
    this.#child = undefined;
    this.#dropKey();
    this.#emit("exited", { code });
    if (this.#state === "stopping") {
      this.#finishStop();
      return;
    }
    if (code === SUPERVISED_EXIT.LOCK_HELD) return this.#fail("lock_held");
    if (code === SUPERVISED_EXIT.BAD_CONFIG) return this.#fail("bad_config");
    if (code === SUPERVISED_EXIT.DEGRADED) return this.#fail("degraded");
    this.#onCrash(code, generation);
  }

  #onCrash(code: number | null, generation: number): void {
    if (generation !== this.#generation) return;
    const now = this.#o.now();
    if (this.#readyAt !== undefined && now - this.#readyAt >= this.#policy.stableMs) this.#crashes = [];
    this.#crashes = this.#crashes.filter((t) => now - t < this.#policy.windowMs);
    this.#crashes.push(now);
    // `crashes.length` includes this one: the first crash is the first restart.
    if (this.#crashes.length > this.#policy.maxRestarts) return this.#fail("crash_loop");
    const delay = Math.min(this.#policy.maxDelayMs, this.#policy.baseDelayMs * 2 ** (this.#crashes.length - 1));
    this.#set("backoff");
    this.#emit("restart_scheduled", { code, count: this.#crashes.length });
    this.#backoffTimer = this.#o.timers.set(() => {
      this.#backoffTimer = undefined;
      if (this.#state === "backoff") this.#spawn();
    }, delay);
  }

  #fail(reason: FailureReason): void {
    this.#dropKey();
    this.#failure = reason;
    this.#clearTimers();
    this.#set("failed");
    this.#emit("failed", { reason });
  }

  #killNow(): void {
    const child = this.#child;
    if (child === undefined) return;
    try {
      child.kill();
    } catch {
      // already gone
    }
    if (this.#state === "stopping") {
      // A child that does not report its exit after the kill must not hold the app open: the stop is over.
      for (const off of this.#offs.splice(0)) off();
      this.#child = undefined;
      this.#dropKey();
      this.#generation++;
      this.#finishStop();
    }
  }

  #finishStop(): void {
    this.#dropKey();
    this.#clearTimers();
    this.#set("stopped");
    this.#emit("stopped", {});
    for (const resolve of this.#stopWaiters.splice(0)) resolve();
  }

  #clearTimers(): void {
    for (const t of [this.#readyTimer, this.#backoffTimer, this.#stopTimer]) if (t !== undefined) this.#o.timers.clear(t);
    this.#readyTimer = this.#backoffTimer = this.#stopTimer = undefined;
  }

  #set(state: SupervisorState): void {
    this.#state = state;
    try {
      this.#o.onStateChange?.(state, this.#failure);
    } catch {
      // an observer never changes the state machine
    }
  }

  #emit(event: SupervisorEvent, fields: { code?: number | null; reason?: string; count?: number }): void {
    try {
      this.#o.onEvent?.(event, fields);
    } catch {
      // as above
    }
  }
}
