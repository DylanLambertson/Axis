// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The module host (shell-modules.md sections 5 to 9): one lifecycle per module per window, the activation context, and
// intent dispatch. Per module: one import per window (shared by concurrent uses, never retried), activation once per
// enabled generation, and ONE idempotent `retire(ctx)` used by switch-off, window close and failure. Retiring marks the
// context dead first, then removes what it registered, aborts its calls (replies dropped), and runs its disposables in
// reverse, each once.
// Every context member checks liveness, so a dead context registers nothing and sends nothing. A failure (import, missing
// `activate`, or `activate` throwing or rejecting, in any generation) retires the current context and latches `failed`
// until the window reloads. Thrown values and rejection reasons are never read. The context has no terminal member: the
// session service waits for the terminal bridge's final wiring (section 6.1).

import { DAEMON_CODES, DaemonError, ModuleError, type DaemonCode, type ModuleCode, type ModuleDiagnostic } from "./ids.js";
import { WORKSPACE_ID, readIntentPayload, type IntentPayload } from "./intents.js";
import type { IntentName, ModuleManifest } from "./manifest.js";
import { contributionId, routePath, type RegisteredModule } from "./registry.js";
import { callSignal, readCallOptions, signalState } from "./call-signal.js";
import { readData } from "./snapshot.js";

/** How long `activate` may take before the module counts as failed (it is retired and latched `failed`). */
export const ACTIVATE_TIMEOUT_MS = 10_000;
/** How long an intent handler may take before dispatch answers `intent_timeout` (the handler is not stopped). */
export const HANDLER_TIMEOUT_MS = 5_000;

/** The clock the host's bounds run on: the global timers, or a fake in tests. */
export interface HostTimers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
const GLOBAL_TIMERS: HostTimers = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };

/** Freezes an object, the functions in it and everything they hold, by own property (prototypes are left alone). */
function deepFreezeAll(value: unknown, seen = new Set<unknown>()): void {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (d !== undefined && "value" in d) deepFreezeAll(d.value, seen);
  }
  Object.freeze(value);
}

export interface Disposable {
  dispose(): void;
}

/**
 * One daemon call as the core answers it: the reply its readers produced, or the core's closed error code (`E_*`). The
 * core never hands the host a raw daemon error; a `send` that throws or rejects anyway is `E_INTERNAL`, unread.
 */
export type SendResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code: string };

/**
 * What the core gives the host. Every daemon reply has gone through the core's readers before `send` resolves; the host
 * still hands each module a fresh frozen copy of each reply and each event, so no module can change what another one reads.
 */
export interface HostPorts {
  /** `moduleId` is the calling module's id, so the core can hold each module to its own declared pairs too. */
  send(contract: string, method: string, params: object, signal: AbortSignal, moduleId: string): Promise<SendResult>;
  subscribe?(topic: string, listener: (event: unknown) => void): Disposable;
  registerCommand(id: string, title: string, chord: string | undefined, run: () => void): Disposable;
  navigate(path: string): void;
  /** The module's setting `modules.<id>.enabled` (default true; main's settings store once OS-4 lands). */
  enabled(moduleId: string): boolean;
  report(diagnostic: ModuleDiagnostic): void;
  /** The `@axis/ui` primitives and the localisation function the core hands every module (`ctx.ui`): deep-frozen here. */
  readonly ui: object;
}

/** What `activate(ctx)` receives: nothing else (no raw client, no preload, no port, no terminal member). */
export interface ModuleContext {
  /** `options.signal` cancels this one call: E_CANCELLED at once, one cancel sent, and never the late value (call-signal.ts). */
  readonly daemon: { request(contract: string, method: string, params: object, options?: { readonly signal?: AbortSignal }): Promise<unknown> };
  // (At run time `request` takes unknown arguments and refuses anything but two strings and plain-data params.)
  readonly events: { subscribe(topic: string, listener: (event: unknown) => void): Disposable };
  readonly bind: {
    route(id: string, component: unknown): void;
    section(id: string, component: unknown): void;
    command(id: string, run: () => void): void;
    intent(intent: IntentName, handler: (payload: IntentPayload) => void | Promise<void>): void;
  };
  /** Opens one of the module's own routes; a workspace route takes the workspace id. */
  readonly router: { open(routeId: string, workspaceId?: string): void };
  readonly intents: { dispatch(intent: string, payload: unknown): Promise<DispatchResult> };
  readonly settings: { get(id: string): boolean | string };
  readonly ui: object;
  readonly disposables: { add(d: Disposable): void };
}

export type ModuleState = "disabled" | "idle" | "starting" | "active" | "failed";
export type DispatchResult = "handled" | ModuleCode;

interface Context {
  /** The module's index in the module table, for diagnostics. */
  readonly index: number;
  dead: boolean;
  /** Settles when the context is retired, so a wait on the module ends at once. */
  readonly retired: Promise<void>;
  markRetired: () => void;
  /** The declared contributions `activate` bound (`<kind>:<id>`), for `bind_missing`. */
  readonly bound: Set<string>;
  /** The refusals this context issued because it was dead, by identity. */
  readonly deadRefusals: WeakSet<object>;
  readonly abort: AbortController;
  readonly registrations: Disposable[];
  readonly disposables: Disposable[];
  readonly routes: Map<string, unknown>;
  readonly sections: Map<string, unknown>;
  readonly intents: Map<IntentName, (payload: IntentPayload) => void | Promise<void>>;
  readonly api: ModuleContext;
}

type Loaded = { readonly ok: true; readonly activate: (ctx: ModuleContext) => unknown } | { readonly ok: false };

interface Entry {
  readonly mod: RegisteredModule;
  enabled: boolean;
  gen: number;
  importCell: Promise<Loaded> | undefined;
  activation: { readonly gen: number; readonly promise: Promise<"active" | ModuleCode>; readonly settle: (r: "active" | ModuleCode) => void } | undefined;
  activeGen: number | undefined;
  ctx: Context | undefined;
  failed: ModuleCode | undefined;
}

/** Loads once and reads `activate` as an own data property of the namespace; any failure is `{ ok: false }`, unread. */
async function loadOnce(load: () => Promise<unknown>): Promise<Loaded> {
  try {
    const ns = await load();
    if (typeof ns !== "object" || ns === null) return { ok: false };
    const d = Object.getOwnPropertyDescriptor(ns, "activate");
    return d !== undefined && "value" in d && typeof d.value === "function" ? { ok: true, activate: d.value as (ctx: ModuleContext) => unknown } : { ok: false };
  } catch {
    return { ok: false };
  }
}

export class ModuleHost {
  private readonly entries: Entry[];

  private readonly timers: HostTimers;
  private readonly listeners = new Set<() => void>();

  /** Called after any module's state may have changed (switched, failed, active), so a screen can follow it. */
  onChange(listener: () => void): Disposable {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  private changed(): void {
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch {
        // A listener's own failure is its own.
      }
    }
  }
  private readonly activateMs: number;
  private readonly handlerMs: number;

  constructor(modules: readonly RegisteredModule[], private readonly ports: HostPorts, options: { readonly timers?: HostTimers; readonly activateMs?: number; readonly handlerMs?: number } = {}) {
    // Every module shares `ctx.ui`: one module must not be able to change what another one calls, down to its functions.
    if (!Object.isFrozen(ports.ui)) throw new TypeError("ModuleHost: ports.ui must be frozen");
    deepFreezeAll(ports.ui);
    this.timers = options.timers ?? GLOBAL_TIMERS;
    this.activateMs = options.activateMs ?? ACTIVATE_TIMEOUT_MS;
    this.handlerMs = options.handlerMs ?? HANDLER_TIMEOUT_MS;
    this.entries = modules.map((mod) => ({ mod, enabled: ports.enabled(mod.manifest.id), gen: 0, importCell: undefined, activation: undefined, activeGen: undefined, ctx: undefined, failed: undefined }));
  }

  stateOf(id: string): ModuleState | undefined {
    const e = this.find(id);
    if (e === undefined) return undefined;
    if (!e.enabled) return "disabled";
    if (e.failed !== undefined) return "failed";
    if (e.ctx !== undefined && !e.ctx.dead && e.activeGen === e.gen) return "active";
    return e.activation?.gen === e.gen ? "starting" : "idle";
  }

  /** A bound route component of an active module, or undefined. */
  routeOf(id: string, route: string): unknown {
    const e = this.find(id);
    return e?.ctx !== undefined && !e.ctx.dead ? e.ctx.routes.get(route) : undefined;
  }

  /** First use of a module: starts it in this generation (shared by concurrent uses) and answers how it ended. */
  use(id: string): Promise<"active" | ModuleCode> {
    const e = this.find(id);
    if (e === undefined) return Promise.resolve("no_handler");
    if (!e.enabled) return Promise.resolve("module_disabled");
    if (e.failed !== undefined) return Promise.resolve(e.failed);
    if (e.ctx !== undefined && !e.ctx.dead && e.activeGen === e.gen) return Promise.resolve("active");
    if (e.activation !== undefined && e.activation.gen === e.gen) return e.activation.promise;
    // The answer settles once: when the start ends, or at once when the module is switched off (a hung activate is not
    // waited for).
    let settle!: (r: "active" | ModuleCode) => void;
    const promise = new Promise<"active" | ModuleCode>((resolve) => (settle = resolve));
    e.activation = { gen: e.gen, promise, settle };
    void this.start(e, e.gen).then(settle);
    return promise;
  }

  /** Switches a module on or off. Off is synchronous: the generation moves on and the context is retired before return. */
  switchModule(id: string, on: boolean): void {
    const e = this.find(id);
    if (e === undefined || e.enabled === on) return;
    e.enabled = on;
    e.gen++;
    if (!on && e.ctx !== undefined) this.retire(e.ctx);
    if (!on) {
      e.ctx = undefined;
      e.activation?.settle(e.failed ?? "module_disabled");
    }
    this.changed();
  }

  /** The window closes: every module is switched off. */
  dispose(): void {
    for (const e of this.entries) this.switchModule(e.mod.manifest.id, false);
  }

  /** Routes an intent to the enabled module with the highest priority (a tie: the one listed first). */
  async dispatch(intent: string, payload: unknown): Promise<DispatchResult> {
    const read = readIntentPayload(intent, payload);
    if (!read.ok) return read.code;
    const name = read.payload.intent;
    const handlers = this.entries
      .map((e) => ({ e, priority: e.mod.manifest.contributes.intents?.find((h) => h.intent === name)?.priority }))
      .filter((h): h is { e: Entry; priority: number } => h.priority !== undefined)
      .sort((a, b) => b.priority - a.priority || a.e.mod.index - b.e.mod.index);
    if (handlers.length === 0) return "no_handler";
    const chosen = handlers.find((h) => h.e.enabled && h.e.failed === undefined);
    if (chosen === undefined) return "module_disabled";
    const started = await this.use(chosen.e.mod.manifest.id);
    if (started !== "active") return started;
    // The module may have been switched off while it started: only a live context of the current generation handles.
    const e = chosen.e;
    if (!e.enabled || e.ctx === undefined || e.ctx.dead || e.activeGen !== e.gen) return "module_disabled";
    const ctx = e.ctx;
    const handler = ctx.intents.get(name);
    if (handler === undefined) return "bind_missing"; // reported once, when activate settled
    let ran: Promise<unknown>;
    try {
      ran = Promise.resolve(handler(read.payload)).then(undefined, () => undefined); // a handler's own failure is the module's
    } catch {
      ran = Promise.resolve();
    }
    // Bounded: a handler that does not settle in time, or a module switched off meanwhile, ends the wait.
    let timer: unknown;
    const late = new Promise<"intent_timeout">((resolve) => (timer = this.timers.setTimeout(() => resolve("intent_timeout"), this.handlerMs)));
    const outcome = await Promise.race([ran.then(() => "handled" as const), late, ctx.retired.then(() => "module_disabled" as const)]);
    this.timers.clearTimeout(timer);
    if (outcome === "intent_timeout") this.ports.report({ code: "intent_timeout", index: e.mod.index });
    return outcome;
  }

  private find(id: string): Entry | undefined {
    return this.entries.find((e) => e.mod.manifest.id === id);
  }

  private async start(e: Entry, gen: number): Promise<"active" | ModuleCode> {
    e.importCell ??= loadOnce(e.mod.load);
    const loaded = await e.importCell;
    if (e.gen !== gen || !e.enabled) return "module_disabled";
    if (e.failed !== undefined) return e.failed;
    if (!loaded.ok) return this.fail(e, "load_failed");
    const ctx = this.context(e);
    e.ctx = ctx;
    // Bounded: an activate that does not settle in time fails the module (retired, latched `failed`).
    let timer: unknown;
    const late = new Promise<"timeout">((resolve) => (timer = this.timers.setTimeout(() => resolve("timeout"), this.activateMs)));
    try {
      const ran = (async () => loaded.activate(ctx.api))();
      const won = await Promise.race([ran.then(() => "done" as const), late]);
      if (won === "timeout") {
        ran.then(undefined, () => undefined);
        return ctx.dead ? (e.failed ?? "module_disabled") : this.fail(e, "activate_failed");
      }
    } catch (thrown: unknown) {
      // An activate cut short by its own retirement is retired, not failed: the rejection is one of the refusals THIS dead
      // context issued, looked up by identity in its own set (no property, prototype, then or getter is touched). Any other
      // reason (another context's refusal, a forged look-alike, a string) fails the module.
      if (ctx.dead && ctx.deadRefusals.has(thrown as object)) return e.failed ?? "module_disabled";
      return this.fail(e, "activate_failed");
    } finally {
      this.timers.clearTimeout(timer);
    }
    if (ctx.dead || e.gen !== gen) return e.failed ?? "module_disabled";
    e.activeGen = gen;
    this.changed();
    // A declared contribution left unbound shows the failure sentence where it appears; the rest of the module works.
    const c = e.mod.manifest.contributes;
    const declaredAll = [...(c.routes ?? []).map((r) => `route:${r.id}`), ...(c.projectHomeSections ?? []).map((s) => `section:${s.id}`), ...(c.commands ?? []).map((m) => `command:${m.id}`), ...(c.intents ?? []).map((i) => `intent:${i.intent}`)];
    if (declaredAll.some((k) => !ctx.bound.has(k))) this.ports.report({ code: "bind_missing", index: e.mod.index });
    return "active";
  }

  /** Latches the failure and retires the current context first, so nothing of the module stays live under `failed`. */
  private fail(e: Entry, code: ModuleCode): ModuleCode {
    if (e.ctx !== undefined) this.retire(e.ctx);
    // Reported once: a second late failure of the same module changes nothing and says nothing.
    if (e.failed === undefined) this.ports.report({ code, index: e.mod.index });
    e.failed ??= code;
    this.changed();
    return e.failed;
  }

  /** Retires a context once: dead first, then registrations, calls, and the module's disposables in reverse, each once. */
  private retire(ctx: Context): void {
    if (ctx.dead) return;
    ctx.dead = true;
    ctx.markRetired();
    ctx.routes.clear();
    ctx.sections.clear();
    ctx.intents.clear();
    for (const r of ctx.registrations.splice(0).reverse()) {
      try {
        r.dispose();
      } catch {
        // A core registration that throws is still gone from the context.
      }
    }
    ctx.abort.abort();
    for (const d of ctx.disposables.splice(0).reverse()) {
      try {
        d.dispose();
      } catch {
        this.ports.report({ code: "dispose_failed", index: ctx.index });
      }
    }
  }

  private context(e: Entry): Context {
    const manifest: ModuleManifest = e.mod.manifest;
    const refusedDead = (): ModuleError => {
      const refusal = new ModuleError("module_disabled");
      ctx.deadRefusals.add(refusal);
      return refusal;
    };
    const live = (): void => {
      if (ctx.dead) throw refusedDead();
    };
    const declared = (kind: "routes" | "projectHomeSections" | "commands" | "settings", id: string): boolean => (manifest.contributes[kind] ?? []).some((c) => c.id === id);
    const api: ModuleContext = Object.freeze({
      daemon: Object.freeze({
        request: (contract: unknown, method: unknown, params: unknown, options?: unknown): Promise<unknown> => {
          if (ctx.dead) return Promise.reject(refusedDead());
          // Exact: both are primitive strings (an array, a boxed string or an object with its own toString is refused, so
          // the value checked is the value sent), and the pair is the snapshot's.
          if (typeof contract !== "string" || typeof method !== "string") return Promise.reject(new ModuleError("contract_not_allowed"));
          const allowed = Object.hasOwn(manifest.requires.contracts, contract) && manifest.requires.contracts[contract]!.includes(method);
          if (!allowed) return Promise.reject(new ModuleError("contract_not_allowed"));
          // Params are plain data, read once into a frozen copy: what is sent cannot change after this check.
          const data = readData(params);
          if (data === undefined || typeof data !== "object" || data === null || Array.isArray(data)) return Promise.reject(new DaemonError("E_INVALID_ARGUMENT"));
          const opts = readCallOptions(options);
          if (!opts.ok) return Promise.reject(new DaemonError("E_INVALID_ARGUMENT"));
          if (signalState(opts.signal) === "aborted") return Promise.reject(new DaemonError("E_CANCELLED"));
          let callAbort: AbortSignal;
          try {
            callAbort = callSignal(ctx.abort.signal, opts.signal);
          } catch {
            return Promise.reject(new DaemonError("E_INVALID_ARGUMENT")); // a look-alike that passed the getter but not AbortSignal.any
          }
          let sent: Promise<SendResult>;
          try {
            sent = Promise.resolve(this.ports.send(contract, method, data, callAbort, manifest.id));
          } catch {
            sent = Promise.resolve({ ok: false, code: "E_INTERNAL" });
          }
          // A module gets a fresh frozen copy of read data, or a closed code: never the core's or the daemon's own value.
          return sent.then(
            (result) => {
              if (ctx.dead) throw refusedDead();
              // Aborted before the reply was read, in either order: the module never sees the late value.
              if (callAbort.aborted) throw new DaemonError("E_CANCELLED");
              if (result.ok) {
                const copy = readData(result.value);
                if (copy === undefined && result.value !== undefined) throw new DaemonError("E_INTERNAL");
                return copy;
              }
              throw new DaemonError((DAEMON_CODES as readonly unknown[]).includes(result.code) ? (result.code as DaemonCode) : "E_INTERNAL");
            },
            () => {
              throw ctx.dead ? refusedDead() : new DaemonError("E_INTERNAL");
            },
          );
        },
      }),
      events: Object.freeze({
        subscribe: (topic: string, listener: (event: unknown) => void): Disposable => {
          live();
          if (!(manifest.requires.topics ?? []).includes(topic)) throw new ModuleError("topic_not_allowed");
          // Each delivery is a fresh frozen copy for this subscriber only; an event that is not plain data is dropped.
          let core: Disposable;
          try {
            core = this.ports.subscribe?.(topic, (event) => {
              if (ctx.dead) return;
              const copy = readData(event);
              if (copy !== undefined) listener(copy);
            }) ?? { dispose: () => {} };
          } catch {
            throw new ModuleError("topic_not_allowed"); // the core refused it (its own budget); its text never reaches the module
          }
          // The module gets a once-only handle: its dispose and the retirement's together dispose the core's once.
          let gone = false;
          const sub: Disposable = Object.freeze({
            dispose: () => {
              if (gone) return;
              gone = true;
              const at = ctx.registrations.indexOf(sub);
              if (at !== -1) ctx.registrations.splice(at, 1);
              core.dispose();
            },
          });
          ctx.registrations.push(sub);
          return sub;
        },
      }),
      bind: Object.freeze({
        route: (id: string, component: unknown): void => {
          live();
          if (!declared("routes", id)) throw new ModuleError("contribution_invalid");
          ctx.routes.set(id, component);
          ctx.bound.add(`route:${id}`);
        },
        section: (id: string, component: unknown): void => {
          live();
          if (!declared("projectHomeSections", id)) throw new ModuleError("contribution_invalid");
          ctx.sections.set(id, component);
          ctx.bound.add(`section:${id}`);
        },
        command: (id: string, run: () => void): void => {
          live();
          const command = manifest.contributes.commands?.find((c) => c.id === id);
          if (command === undefined) throw new ModuleError("contribution_invalid");
          let registration: Disposable;
          try {
            registration = this.ports.registerCommand(contributionId(manifest, id), command.title, command.chord, () => {
              if (!ctx.dead) run();
            });
          } catch {
            throw new ModuleError("contribution_collision"); // the core's registry refused it; its text never reaches the module
          }
          ctx.registrations.push(registration);
          ctx.bound.add(`command:${id}`);
        },
        intent: (intent: IntentName, handler: (payload: IntentPayload) => void | Promise<void>): void => {
          live();
          if (!(manifest.contributes.intents ?? []).some((h) => h.intent === intent)) throw new ModuleError("contribution_invalid");
          ctx.intents.set(intent, handler);
          ctx.bound.add(`intent:${intent}`);
        },
      }),
      router: Object.freeze({
        open: (routeId: string, workspaceId?: string): void => {
          live();
          const route = manifest.contributes.routes?.find((r) => r.id === routeId);
          if (route === undefined) throw new ModuleError("contribution_invalid");
          if (route.workspace !== true) {
            if (workspaceId !== undefined) throw new ModuleError("contribution_invalid");
            this.ports.navigate(routePath(manifest, routeId));
            return;
          }
          if (typeof workspaceId !== "string" || !WORKSPACE_ID.test(workspaceId)) throw new ModuleError("intent_invalid");
          this.ports.navigate(`${routePath(manifest, routeId)}/${workspaceId}`);
        },
      }),
      intents: Object.freeze({
        dispatch: (intent: string, payload: unknown): Promise<DispatchResult> => (ctx.dead ? Promise.resolve("module_disabled") : this.dispatch(intent, payload)),
      }),
      settings: Object.freeze({
        get: (id: string): boolean | string => {
          live();
          const setting = manifest.contributes.settings?.find((s) => s.id === id);
          if (setting === undefined) throw new ModuleError("contribution_invalid");
          return setting.default;
        },
      }),
      ui: this.ports.ui,
      disposables: Object.freeze({
        add: (d: Disposable): void => {
          live();
          ctx.disposables.push(d);
        },
      }),
    });
    let markRetired!: () => void;
    const retired = new Promise<void>((resolve) => (markRetired = resolve));
    const ctx: Context = { index: e.mod.index, dead: false, retired, markRetired, bound: new Set(), deadRefusals: new WeakSet(), abort: new AbortController(), registrations: [], disposables: [], routes: new Map(), sections: new Map(), intents: new Map(), api };
    return ctx;
  }
}
