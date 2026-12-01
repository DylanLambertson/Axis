// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A module's per-call cancel, `ctx.daemon.request(contract, method, params, { signal })` (shell-modules.md section 6):
// - the options are read once: undefined, or a plain object whose only own key is `signal`; anything else is refused;
// - the signal is a real AbortSignal by the brand check of the `aborted` getter captured when this file loads (an object that
//   only looks like one, or a subclass instance with its own `aborted`, does not pass; its own properties are never read);
// - each call gets one signal of its own, `AbortSignal.any([context, module])`, captured when this file loads: it reads
//   the two signals' internal state only (no method or property of the module's object is called), and a source holds
//   its dependent signals weakly, so a long-lived module signal keeps nothing alive for a call that has ended.

const ABORTED = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get! as (this: AbortSignal) => boolean;
const ANY = AbortSignal.any.bind(AbortSignal);
const PLAIN = Object.prototype;

/** A real AbortSignal's state by the intrinsic getter, or undefined for anything else (the getter's brand check throws). */
export function signalState(s: unknown): "aborted" | "live" | undefined {
  try {
    return ABORTED.call(s as AbortSignal) ? "aborted" : "live";
  } catch {
    return undefined;
  }
}

export type CallOptions = { readonly ok: true; readonly signal: AbortSignal | undefined } | { readonly ok: false };

/** `request`'s fourth argument, read once: its prototype, its own keys, then `signal` (one read), then the brand check. */
export function readCallOptions(options: unknown): CallOptions {
  if (options === undefined) return { ok: true, signal: undefined };
  if (typeof options !== "object" || options === null) return { ok: false };
  try {
    const proto: unknown = Object.getPrototypeOf(options);
    if (proto !== PLAIN && proto !== null) return { ok: false };
    const keys = Reflect.ownKeys(options);
    if (keys.some((k) => k !== "signal")) return { ok: false };
    if (keys.length === 0) return { ok: true, signal: undefined };
    const signal: unknown = (options as { readonly signal?: unknown }).signal;
    if (signal === undefined) return { ok: true, signal: undefined };
    return signalState(signal) === undefined ? { ok: false } : { ok: true, signal: signal as AbortSignal };
  } catch {
    return { ok: false };
  }
}

/** One signal for one call: aborted once the context's signal or the module's (if any) is. */
export function callSignal(context: AbortSignal, own: AbortSignal | undefined): AbortSignal {
  return ANY(own === undefined ? [context] : [context, own]);
}
