// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { base64url, type MainIdentity } from "./attest-sign.js";

/**
 * Main's half of the renderer connect handshake (ticket X1b, `docs/design/main-answers.md` section 2, ADR 0003 D1.3, threat
 * model EL-3). The overlay turns a `vscode:axisConnect` IPC event into a `ConnectSender` (what main itself knows about the
 * sender: never anything the renderer said, except the nonce) and calls `connect`. The broker checks the sender, rate limits per
 * window, builds the identity, and asks the supervisor to sign and post it with one end of a fresh channel; the other end goes
 * back to the renderer. Every refusal is a closed reason, both ends of a channel that was made are closed, and nothing throws.
 * Runs in Electron main: no `electron`, no `@axis/*` package, no Node module.
 */

export const CONNECT_REFUSALS = [
  "bad_nonce",
  "not_code_window",
  "bad_frame",
  "not_main_frame",
  "destroyed",
  "rate_limited",
  "not_ready",
  // The supervisor stopped for good (PV-E0 F2): its closed FailureReason only, chosen after every sender check and the rate limit,
  // so a frame that fails those learns nothing about the service.
  "stopped_lock_held",
  "stopped_bad_config",
  "stopped_degraded",
  "stopped_crash_loop",
  // OS-3h: the pty process failed for good, so the daemon was not started (OS-3.2 shows it to the renderer).
  "stopped_pty_unavailable",
] as const;
export type ConnectRefusal = (typeof CONNECT_REFUSALS)[number];

/** What main knows about the sender of `vscode:axisConnect`. */
export interface ConnectSender {
  /** `IWindowsMainService.getWindowByWebContents(sender)?.id`: undefined for an auxiliary window, a webview or anything else. */
  readonly codeWindowId: number | undefined;
  /** `event.senderFrame?.url`. */
  readonly frameUrl: string | undefined;
  /** `event.senderFrame === event.sender.mainFrame`. */
  readonly isMainFrame: boolean;
  /** `event.sender.isDestroyed()`. */
  readonly destroyed: boolean;
}

/** Two entangled ports (Electron `MessageChannelMain`). */
export interface PortPair<P> {
  readonly daemonEnd: P;
  readonly rendererEnd: P;
}

export interface ConnectBrokerOptions<P> {
  readonly supervisor: {
    connect(identity: MainIdentity, port: unknown): boolean;
    /** `DaemonSupervisor.state` and `.failure`: why there is no host to connect to, when it has stopped for good. */
    state?(): string;
    failure?(): string | undefined;
  };
  readonly createChannel: () => PortPair<P>;
  readonly closePort: (port: P) => void;
  readonly randomBytes: (n: number) => Uint8Array;
  /** The workbench URLs main loads (`FileAccess.asBrowserUri(...workbench.html)`, and the `-dev` one unbuilt). */
  readonly workbenchUrls: readonly string[];
  /** The window's Workspace Trust answer now; `false` when main cannot tell. Must not throw (a throw is `false`). */
  readonly windowTrusted?: (codeWindowId: number) => boolean;
  /** Monotonic milliseconds (the rate limit). */
  readonly now: () => number;
  readonly onEvent?: (event: "connect_refused" | "connected", reason?: ConnectRefusal) => void;
  readonly burst?: number;
  readonly refillPerMinute?: number;
  readonly maxWindows?: number;
  /** The free-refusal bucket (OS-3.2b): how many `not_ready` refusals a window may have refunded, and its refill. */
  readonly freeBurst?: number;
  readonly freeRefillPerSecond?: number;
}

export type ConnectOutcome<P> = { readonly ok: true; readonly port: P; readonly windowId: string } | { readonly ok: false; readonly reason: ConnectRefusal };

const NONCE = /^[A-Za-z0-9-]{1,64}$/;
const DEFAULT_BURST = 5;
const DEFAULT_REFILL_PER_MINUTE = 10;
const DEFAULT_MAX_WINDOWS = 256;
/**
 * The free-refusal bucket (OS-3.2b). A connect that passed every check and found no host yet (`not_ready`: the daemon is still
 * starting) gives its rate token back, so a page connecting while the daemon starts does not spend the budget it needs once
 * the daemon is up. That free path is bounded on its own: 20 refunds a window at once, then 1 a second. 20 covers a page's
 * own start-up retries (its backoff makes about 8 attempts in the first 15 s) with room for a reload; 1 a second keeps a page
 * that loops on purpose to one free refusal a second of main's work (a channel made and closed), after which its refusals
 * spend tokens again and `rate_limited` applies. Invariant per window: tokens = burst - spends + refunds + refill, never above
 * the burst; a refund is one step (`#refund`), taken only from the free bucket, only for `not_ready`.
 */
const DEFAULT_FREE_BURST = 20;
const DEFAULT_FREE_REFILL_PER_SECOND = 1;

/** The identity's window id for a code window. */
export const windowIdOf = (codeWindowId: number): string => `w${codeWindowId}`;

/** True when `url` is one of the expected workbench URLs: same scheme, host and path, no credentials or port; query and fragment ignored. */
export function isWorkbenchFrame(url: string | undefined, expected: readonly string[]): boolean {
  if (typeof url !== "string" || url === "") return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "vscode-file:" || u.host !== "vscode-app" || u.username !== "" || u.password !== "" || u.port !== "") return false;
  return expected.some((e) => {
    try {
      const x = new URL(e);
      return x.protocol === u.protocol && x.host === u.host && x.pathname === u.pathname;
    } catch {
      return false;
    }
  });
}

interface Bucket {
  tokens: number;
  at: number;
  /** The free-refusal bucket: refunds left, refilled from `freeAt`. */
  free: number;
  freeAt: number;
}

/**
 * The sender checks of ADR 0003 D1.3, in this order (the first failure refuses): a code window, the workbench frame URL, the main
 * frame, not destroyed. The code window id, or the refusal. Shared by `vscode:axisConnect` and `vscode:axisProjectAction`.
 */
export function checkSender(sender: ConnectSender, workbenchUrls: readonly string[]): number | "not_code_window" | "bad_frame" | "not_main_frame" | "destroyed" {
  const id = sender.codeWindowId;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) return "not_code_window";
  if (!isWorkbenchFrame(sender.frameUrl, workbenchUrls)) return "bad_frame";
  if (sender.isMainFrame !== true) return "not_main_frame";
  if (sender.destroyed !== false) return "destroyed";
  return id;
}

export class ConnectBroker<P> {
  readonly #o: ConnectBrokerOptions<P>;
  readonly #burst: number;
  readonly #refillMs: number;
  readonly #maxWindows: number;
  readonly #freeBurst: number;
  readonly #freeRefillMs: number;
  readonly #buckets = new Map<number, Bucket>();
  /** Windows that hold at least one brokered connection: window id -> code window id. */
  readonly #windows = new Map<string, number>();

  constructor(options: ConnectBrokerOptions<P>) {
    this.#o = options;
    this.#burst = options.burst ?? DEFAULT_BURST;
    this.#refillMs = 60_000 / (options.refillPerMinute ?? DEFAULT_REFILL_PER_MINUTE);
    this.#maxWindows = options.maxWindows ?? DEFAULT_MAX_WINDOWS;
    this.#freeBurst = options.freeBurst ?? DEFAULT_FREE_BURST;
    this.#freeRefillMs = 1000 / (options.freeRefillPerSecond ?? DEFAULT_FREE_REFILL_PER_SECOND);
  }

  /** Check the sender and broker a connection. Never throws. */
  connect(sender: ConnectSender, nonce: unknown): ConnectOutcome<P> {
    const refused = (reason: ConnectRefusal): ConnectOutcome<P> => {
      this.#emit("connect_refused", reason);
      return { ok: false, reason };
    };
    if (typeof nonce !== "string" || !NONCE.test(nonce)) return refused("bad_nonce");
    const id = checkSender(sender, this.#o.workbenchUrls);
    if (typeof id === "string") return refused(id);
    if (!this.#take(id)) return refused("rate_limited");
    let trusted = false;
    try {
      trusted = this.#o.windowTrusted?.(id) === true;
    } catch {
      trusted = false;
    }
    return this.#broker(id, trusted, undefined, refused);
  }

  /**
   * The own shell's connect (OS-3.2): main's window registry already ran the sender checks on the CURRENT document
   * (`WindowRegistry.checkAppSender`, before this and before the nonce is parsed), so this keeps only the nonce, the per-window rate
   * limit, the window bound and the identity, which carries `trusted: false` (OS-3b: trust is the daemon's record, never the window's)
   * and the window's lifetime epoch. Never throws.
   */
  connectApp(appWindowId: number, windowEpoch: number, nonce: unknown): ConnectOutcome<P> {
    const refused = (reason: ConnectRefusal): ConnectOutcome<P> => {
      this.#emit("connect_refused", reason);
      return { ok: false, reason };
    };
    if (typeof nonce !== "string" || !NONCE.test(nonce)) return refused("bad_nonce");
    if (!Number.isSafeInteger(appWindowId) || appWindowId < 0 || !Number.isSafeInteger(windowEpoch) || windowEpoch < 1) return refused("not_code_window");
    if (!this.#take(appWindowId)) return refused("rate_limited");
    return this.#broker(appWindowId, false, windowEpoch, refused);
  }

  #broker(id: number, trusted: boolean, windowEpoch: number | undefined, refused: (reason: ConnectRefusal) => ConnectOutcome<P>): ConnectOutcome<P> {
    // Past every check: the window may now learn why the service is not there (its closed reason, nothing else). A plain
    // `not_ready` (no host yet; not a stop) gives the rate token back, from the free-refusal bucket while it lasts.
    const notReady = (): ConnectOutcome<P> => {
      const stopped = this.#stopped();
      if (stopped !== undefined) return refused(stopped);
      this.#refund(id);
      return refused("not_ready");
    };
    const windowId = windowIdOf(id);
    let pair: PortPair<P>;
    try {
      pair = this.#o.createChannel();
    } catch {
      return notReady();
    }
    let sent = false;
    try {
      const bytes = this.#o.randomBytes(16);
      if (bytes.length === 16) {
        const identity: MainIdentity = { connectionId: base64url(bytes), windowId, actorId: "local-user", actor: "user", trusted, clientKind: "desktop", ...(windowEpoch === undefined ? {} : { windowEpoch }) };
        sent = this.#o.supervisor.connect(identity, pair.daemonEnd);
      }
    } catch {
      sent = false;
    }
    if (!sent) {
      this.#close(pair.daemonEnd);
      this.#close(pair.rendererEnd);
      return notReady();
    }
    this.#windows.set(windowId, id);
    this.#emit("connected");
    return { ok: true, port: pair.rendererEnd, windowId };
  }

  /** The code window id behind an identity's window id, while that window is open and has connected. */
  codeWindowOf(windowId: string): number | undefined {
    return this.#windows.get(windowId);
  }

  /** Main closed the window: it can no longer be the target of a dialog or a trust answer, and its bucket goes. */
  windowClosed(codeWindowId: number): void {
    this.#windows.delete(windowIdOf(codeWindowId));
    this.#buckets.delete(codeWindowId);
  }

  #take(id: number): boolean {
    const now = this.#o.now();
    let b = this.#buckets.get(id);
    if (b === undefined) {
      if (this.#buckets.size >= this.#maxWindows && !this.#evictFull(now)) return false;
      b = { tokens: this.#burst, at: now, free: this.#freeBurst, freeAt: now };
      this.#buckets.set(id, b);
    }
    const elapsed = Math.max(0, now - b.at);
    b.tokens = Math.min(this.#burst, b.tokens + elapsed / this.#refillMs);
    b.at = Math.max(b.at, now);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  /** One refund, in one step: a free-refusal token for one rate token, never past the burst. Nothing when the free bucket is empty. */
  #refund(id: number): void {
    const b = this.#buckets.get(id);
    if (b === undefined) return;
    const now = this.#o.now();
    b.free = Math.min(this.#freeBurst, b.free + Math.max(0, now - b.freeAt) / this.#freeRefillMs);
    b.freeAt = Math.max(b.freeAt, now);
    if (b.free < 1) return;
    b.free -= 1;
    b.tokens = Math.min(this.#burst, b.tokens + 1);
  }

  /** Drop the oldest bucket that has refilled completely (forgetting it changes nothing). None: the table is full, refuse. */
  #evictFull(now: number): boolean {
    for (const [id, b] of this.#buckets) {
      if (b.tokens + Math.max(0, now - b.at) / this.#refillMs >= this.#burst && b.free + Math.max(0, now - b.freeAt) / this.#freeRefillMs >= this.#freeBurst) {
        this.#buckets.delete(id);
        return true;
      }
    }
    return false;
  }

  #close(port: P): void {
    try {
      this.#o.closePort(port);
    } catch {
      // already closed
    }
  }

  /** The supervisor's closed failure as a refusal, or undefined while it is not `failed`. Never throws. */
  #stopped(): ConnectRefusal | undefined {
    try {
      if (this.#o.supervisor.state?.() !== "failed") return undefined;
      const reason = `stopped_${this.#o.supervisor.failure?.() ?? ""}`;
      return (CONNECT_REFUSALS as readonly string[]).includes(reason) ? (reason as ConnectRefusal) : undefined;
    } catch {
      return undefined;
    }
  }

  #emit(event: "connect_refused" | "connected", reason?: ConnectRefusal): void {
    try {
      this.#o.onEvent?.(event, reason);
    } catch {
      // an observer never changes the outcome
    }
  }
}
