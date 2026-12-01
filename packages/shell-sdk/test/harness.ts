// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A recording core for the host tests: every send, live command, live subscription, navigation and diagnostic is counted.
import { ModuleHost, registerModules, type Disposable, type HostPorts, type ModuleContext, type ModuleDiagnostic, type SendResult } from "../src/index.js";
import { full } from "./fixtures.js";

export interface Recorder {
  readonly ports: HostPorts;
  readonly sends: { contract: string; method: string; signal: AbortSignal }[];
  readonly commands: Set<string>;
  readonly subscriptions: Set<(event: unknown) => void>;
  readonly navigations: string[];
  readonly reports: ModuleDiagnostic[];
  /** Answers the pending sends in order: a read reply, or the core's closed code. */
  reply: (value: unknown) => void;
  fail: (code: string) => void;
  enabled: Map<string, boolean>;
}

export function recorder(): Recorder {
  const pending: ((v: SendResult) => void)[] = [];
  const r: Recorder = {
    sends: [],
    commands: new Set(),
    subscriptions: new Set(),
    navigations: [],
    reports: [],
    enabled: new Map(),
    reply: (value) => pending.shift()?.({ ok: true, value }),
    fail: (code) => pending.shift()?.({ ok: false, code }),
    ports: undefined as unknown as HostPorts,
  };
  (r as { ports: HostPorts }).ports = {
    send(contract, method, _params, signal) {
      r.sends.push({ contract, method, signal });
      return new Promise((resolve) => pending.push(resolve));
    },
    subscribe(_topic, listener): Disposable {
      r.subscriptions.add(listener);
      return { dispose: () => r.subscriptions.delete(listener) };
    },
    registerCommand(id): Disposable {
      r.commands.add(id);
      return { dispose: () => r.commands.delete(id) };
    },
    navigate: (path) => r.navigations.push(path),
    enabled: (id) => r.enabled.get(id) ?? true,
    report: (d) => r.reports.push(d),
    ui: Object.freeze({}),
  };
  return r;
}

/** A host over modules built from `full()` with the given ids and loaders. */
export function hostOf(r: Recorder, rows: { id: string; load: () => Promise<unknown>; edit?: ((m: any) => void) | undefined }[]): ModuleHost {
  const reg = registerModules(rows.map(({ id, load, edit }) => {
    const m = full();
    m.id = id;
    edit?.(m);
    return { manifest: m, load };
  }), new Set(rows.map((r) => r.id)));
  if (reg.refusals.length > 0) throw new Error("fixture refused");
  return new ModuleHost(reg.modules, r.ports);
}

/** A module namespace whose `activate` runs `body`. */
export const ns = (body: (ctx: ModuleContext) => unknown): object => ({ activate: body });
