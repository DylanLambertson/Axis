// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { randomBytes } from "node:crypto";
import { inspectMessage, permissionTierSchema, type MethodSpec } from "@axis/protocol";
import { DrainGate } from "./drain.js";
import type { EventHub } from "./events.js";
import { parseIdentity } from "./identity.js";
import { OrphanTracker } from "./orphans.js";
import { handlerKey, type PipelineDeps } from "./pipeline.js";
import { Session, type SessionLimits } from "./session.js";
import { ShutdownCoordinator, type FlushableIdempotencyStore, type ShutdownOptions, type ShutdownResult } from "./shutdown.js";
import { protocolRegistry } from "./support.js";
import type {
  ApprovalContentHook,
  ApprovalGate,
  Connection,
  ContractRegistry,
  DaemonAuditSink,
  Handler,
  IdempotencyStore,
  Identity,
  IdentityVerifier,
  Policy,
} from "./types.js";

export interface DaemonOptions {
  readonly identity: IdentityVerifier;
  readonly audit: DaemonAuditSink;
  /** Absent policy denies everything (I2). */
  readonly policy?: Policy;
  /** Absent gate refuses every request of tier 3 and above. */
  readonly approvals?: ApprovalGate;
  /** Required: the daemon never falls back to the dev-only memory store on its own. */
  readonly idempotency: IdempotencyStore;
  readonly registry?: ContractRegistry;
  readonly now?: () => number;
  readonly onInternalError?: (correlationId: string, error: unknown) => void;
  readonly limits?: Partial<SessionLimits>;
  /** Connections that may be open at once. Default 64. */
  readonly maxConnections?: number;
  /** Messages accepted before the attestation has been verified. Default 16. */
  readonly maxPendingBeforeIdentity?: number;
  /**
   * Total bytes accepted before the attestation has been verified (default 1 MiB).
   * Each queued message may use `maxPendingBytesBeforeIdentity / maxPendingBeforeIdentity`
   * of it, measured by the bounded walk of `inspectMessage`; untrusted input is never serialised.
   */
  readonly maxPendingBytesBeforeIdentity?: number;
  /** Handlers still running after their caller got a timeout, cancel or close, per window. Default: `maxInFlight`. */
  readonly maxOrphanedPerWindow?: number;
  /** The same, daemon-wide backstop. Default: four windows' worth. */
  readonly maxOrphanedHandlers?: number;
  /** Graceful shutdown timings (see shutdown.ts). */
  readonly shutdown?: ShutdownOptions;
  /**
   * Server-pushed events (docs/design/events.md). Each verified session is attached to it; its `axis.events/1`
   * handlers are registered like any other. Shutdown ends every subscription before requests are cancelled.
   */
  readonly events?: EventHub;
  /**
   * Called once per attested session (PV-K2 K2-g4a): `accepted` when the attestation is verified and the session registered,
   * before any request it queued is handled; `closed` once when it closes, by any cause. A refused attestation or a refused
   * duplicate connection id calls neither. Both get the session's frozen identity. A throw is reported (`lifecycle`) and ignored.
   */
  readonly lifecycle?: SessionLifecycle;
  /**
   * A synchronous last check on a verified identity, run in the same synchronous block as the session's registration (OS-3.2: the
   * host refuses a window lifetime that ended). Not `true`, or a throw (reported `admit`), refuses with `hello-rejected`.
   */
  readonly admit?: (identity: Identity) => boolean;
}

export interface SessionLifecycle {
  accepted(identity: Identity): void;
  closed(identity: Identity): void;
}

/** Does the request schema declare an optional `approval` that accepts a challenge reference? */
function declaresApproval(spec: MethodSpec): boolean {
  const field = (spec.request as { shape?: Record<string, { safeParse(v: unknown): { success: boolean } }> }).shape?.["approval"];
  return field !== undefined && field.safeParse(undefined).success && field.safeParse({ challengeId: "A".repeat(43) }).success;
}

const DEFAULT_LIMITS: SessionLimits = {
  maxInFlight: 16,
  maxMessagesPerSecond: 100,
  burst: 200,
  maxViolations: 50,
  handshakeTimeoutMs: 10_000,
};

/**
 * The transport-agnostic daemon core. It owns connections, the handshake and
 * dispatch; every service (identity, policy, approvals, idempotency, audit,
 * handlers) is injected. Nothing here touches Electron, a socket, a file or a
 * process.
 */
export class Daemon {
  readonly #opts: DaemonOptions;
  readonly #registry: ContractRegistry;
  readonly #handlers = new Map<string, Handler>();
  readonly #contentHooks = new Map<string, ApprovalContentHook>();
  readonly #sessions = new Map<string, Session>();
  readonly #orphans: OrphanTracker;
  readonly #pipeline: PipelineDeps;
  /** Connections accepted but not yet verified: they count against `maxConnections`. */
  #pending = 0;
  readonly #idempotency: IdempotencyStore;
  readonly #limits: SessionLimits;
  #stopped = false;
  // ---- graceful shutdown (integration point: see drain.ts, shutdown.ts, signals.ts) ----
  readonly #drain = new DrainGate();
  readonly #shutdown: ShutdownCoordinator;

  constructor(options: DaemonOptions) {
    this.#opts = options;
    this.#registry = options.registry ?? protocolRegistry;
    this.#idempotency = options.idempotency;
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
    const perWindow = options.maxOrphanedPerWindow ?? this.#limits.maxInFlight;
    this.#orphans = new OrphanTracker(options.maxOrphanedHandlers ?? perWindow * 4, perWindow);
    this.#shutdown = new ShutdownCoordinator(
      {
        drain: this.#drain,
        cancelAll: () => {
          this.#endEvents();
          return [...this.#sessions.values()].reduce((n, s) => n + s.cancelAll(), 0);
        },
        closeAll: () => this.stop(),
        store: this.#idempotency as FlushableIdempotencyStore,
        onError: (where, error) => options.onInternalError?.(where, error),
      },
      options.shutdown,
    );
    this.#pipeline = {
      registry: this.#registry,
      handlers: this.#handlers,
      contentHooks: this.#contentHooks,
      policy: options.policy,
      approvals: options.approvals,
      idempotency: this.#idempotency,
      audit: options.audit,
      onInternalError: options.onInternalError,
      draining: () => this.#drain.draining,
    };
  }

  /** Verified sessions. */
  get connectionCount(): number {
    return this.#sessions.size;
  }

  /** Handlers still running after their caller was answered with a timeout, cancel or close. */
  get orphanedHandlers(): number {
    return this.#orphans.count;
  }

  /**
   * Register the handlers for one contract version. Every key must name a
   * method the registry knows. `options.content` gives tier >= 3 methods their
   * approval content hook (target and content lock); a method without one is
   * approved against `request:<digest>`.
   */
  register(
    contract: string,
    version: number,
    handlers: Readonly<Record<string, Handler>>,
    options: { readonly content?: Readonly<Record<string, ApprovalContentHook>> } = {},
  ): void {
    for (const method of Object.keys(options.content ?? {})) {
      if (!Object.hasOwn(handlers, method)) throw new Error(`Content hook for ${contract}/${version}.${method} has no handler`);
    }
    for (const [method, handler] of Object.entries(handlers)) {
      const spec = this.#registry.lookup(contract, version, method);
      if (!spec) throw new Error(`No such method ${contract}/${version}.${method}`);
      if (!permissionTierSchema.safeParse(spec.tier).success) {
        throw new Error(`Invalid tier on ${contract}/${version}.${method}`);
      }
      // A tier >= 3 method must be approvable: its strict request schema must accept an optional `approval`.
      if (spec.tier >= 3 && !declaresApproval(spec)) {
        throw new Error(`${contract}/${version}.${method} is tier ${spec.tier} but its request schema has no optional approval field`);
      }
      const key = handlerKey(contract, version, method);
      if (this.#handlers.has(key)) throw new Error(`Handler already registered for ${key}`);
      this.#handlers.set(key, handler);
      const hook = options.content?.[method];
      if (hook) this.#contentHooks.set(key, hook);
    }
  }

  /**
   * Take ownership of a connection. `attestation` is whatever main attached to
   * the port; the injected verifier decides what it means. A refused
   * attestation closes the connection after one `hello-rejected`.
   */
  accept(connection: Connection, attestation: unknown): void {
    const max = this.#opts.maxConnections ?? 64;
    if (this.#stopped || this.#drain.draining || this.#sessions.size + this.#pending >= max) {
      connection.close();
      return;
    }
    this.#pending++;
    const maxPending = this.#opts.maxPendingBeforeIdentity ?? 16;
    const maxBytes = this.#opts.maxPendingBytesBeforeIdentity ?? 1_048_576;
    const pending: unknown[] = [];
    const perMessageBytes = Math.max(1, Math.floor(maxBytes / maxPending));
    const acceptedAt = performance.now();
    let session: Session | undefined;
    let dead = false;
    let counted = true;
    const uncount = (): void => {
      if (counted) {
        counted = false;
        this.#pending--;
      }
    };
    connection.onMessage((raw) => {
      if (dead) return;
      if (session) return session.handle(raw);
      // The walk refuses shared references, so a tiny DAG cannot expand here, and stops at the byte and node limits.
      if (pending.length < maxPending && inspectMessage(raw, { maxBytes: perMessageBytes }).ok) pending.push(raw);
      else {
        dead = true;
        uncount();
        connection.close();
      }
    });
    connection.onClose(() => {
      dead = true;
      uncount();
      session?.onPeerClosed();
    });

    const refuse = (): void => {
      dead = true;
      uncount();
      try {
        connection.send({
          type: "hello-rejected",
          error: {
            code: "E_UNAUTHENTICATED",
            message: "Connection identity could not be verified",
            retryable: false,
            correlationId: randomBytes(8).toString("hex"),
          },
        });
      } catch {
        // peer already gone
      }
      connection.close();
    };

    void (async () => {
      let identity;
      let timer: NodeJS.Timeout | undefined;
      try {
        const expired = new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), this.#limits.handshakeTimeoutMs) as unknown as NodeJS.Timeout; // opaque handle under Code OSS's typings (ADR 0005)
          timer.unref();
        });
        identity = parseIdentity(await Promise.race([Promise.resolve(this.#opts.identity.verify(attestation)), expired]));
      } catch (e) {
        this.#opts.onInternalError?.("identity", e);
      } finally {
        if (timer) clearTimeout(timer);
      }
      // One live session per connection id: a verifier cannot bind an attestation to a port, so the daemon refuses reuse.
      if (!identity || dead || this.#stopped || this.#drain.draining || this.#sessions.has(identity.connectionId)) return refuse();
      // OS-3.2 (review 2 N1): the host's last word, in the SAME synchronous block as the registration below (no await between),
      // so a window lifetime that ended while the verifier ran can never be registered and served.
      let admitted = true;
      try {
        admitted = this.#opts.admit?.(identity) ?? true;
      } catch (e) {
        admitted = false;
        this.#opts.onInternalError?.("admit", e);
      }
      if (admitted !== true) return refuse();
      const s = new Session(connection, identity, {
        pipeline: this.#pipeline,
        limits: this.#limits,
        now: this.#opts.now ?? Date.now,
        orphans: this.#orphans,
        drain: this.#drain,
        ...(this.#opts.events === undefined ? {} : { events: this.#opts.events }),
        onClosed: (x) => {
          if (this.#sessions.get(x.identity.connectionId) === x) this.#sessions.delete(x.identity.connectionId);
          this.#hook("closed", x.identity);
        },
      }, this.#limits.handshakeTimeoutMs - (performance.now() - acceptedAt));
      session = s;
      uncount();
      this.#sessions.set(identity.connectionId, s);
      this.#hook("accepted", s.identity);
      for (const raw of pending.splice(0)) s.handle(raw);
    })();
  }

  /**
   * Close every live session whose attested identity matches (OS-3.2: the connections of a window lifetime that ended). Each
   * close aborts that session's in-flight requests and withdraws its challenges, as a peer close does. Returns how many closed.
   * A predicate that throws closes nothing for that session.
   */
  closeSessions(match: (identity: Identity) => boolean): number {
    let n = 0;
    for (const s of [...this.#sessions.values()]) {
      let hit = false;
      try {
        hit = match(s.identity) === true;
      } catch {
        hit = false;
      }
      if (hit) {
        s.close();
        n++;
      }
    }
    return n;
  }

  #hook(which: keyof SessionLifecycle, identity: Identity): void {
    const lifecycle = this.#opts.lifecycle;
    if (lifecycle === undefined) return;
    try {
      lifecycle[which](identity);
    } catch (e) {
      this.#opts.onInternalError?.("lifecycle", e);
    }
  }

  /**
   * Graceful shutdown. New requests and connections are refused (E_UNAVAILABLE, no handler starts), handlers
   * get `shutdown.graceMs` to settle, the rest are cancelled, connections close, the idempotency store is
   * flushed if it has `flush`. Idempotent (the first reason wins) and never rejects.
   */
  shutdown(reason: string): Promise<ShutdownResult> {
    return this.#shutdown.run(reason);
  }

  /** Every subscription gets its final `end` frame and is removed; nothing is published afterwards. Never throws. */
  #endEvents(): void {
    try {
      this.#opts.events?.endAll("shutdown");
    } catch (e) {
      this.#opts.onInternalError?.("events", e);
    }
  }

  /** A second shutdown signal: skip the wait in progress. No effect unless `shutdown` was called. */
  escalate(): void {
    this.#shutdown.escalate();
  }

  /** Close every connection (in-flight calls are cancelled, runs owned by services continue). */
  stop(): void {
    this.#stopped = true;
    this.#endEvents();
    for (const s of [...this.#sessions.values()]) s.close();
  }
}
