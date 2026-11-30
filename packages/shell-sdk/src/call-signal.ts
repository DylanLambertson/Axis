// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A module's per-call cancel, `ctx.daemon.request(contract, method, params, { signal })` (shell-modules.md section 6):
// - the options are read once: undefined, or a plain object whose only own key is `signal`; anything else is refused;
// - the signal is a real AbortSignal by the brand check of the `aborted` getter captured when this file loads (an object that
//   only looks like one, or a subclass instance with its own `aborted`, does not pass; its own properties are never read);
// - each call gets one controller of its own, aborted when the module's signal or the context's aborts. Both listeners are
//   added with the intrinsic addEventListener and removed when the call settles, so a long-lived module signal holds nothing
//   for a call that has ended.

const ABORTED = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get! as (this: AbortSignal) => boolean;
const ADD = EventTarget.prototype.addEventListener;
const REMOVE = EventTarget.prototype.removeEventListener;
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

export interface CallLink {
  /** The call's own signal: aborted once either source is. */
  readonly signal: AbortSignal;
  /** Removes the listeners on both sources; call it once the call has settled (a second call does nothing more). */
  done(): void;
}

/** One controller for one call, linked to the context's signal and the module's (if any). */
export function linkCall(context: AbortSignal, module: AbortSignal | undefined): CallLink {
  const controller = new AbortController();
  const sources = module === undefined ? [context] : [context, module];
  const abort = (): void => controller.abort();
  let linked = false;
  if (sources.some((s) => ABORTED.call(s))) controller.abort();
  else {
    for (const s of sources) ADD.call(s, "abort", abort, { once: true });
    linked = true;
  }
  return {
    signal: controller.signal,
    done: () => {
      if (!linked) return;
      linked = false;
      for (const s of sources) REMOVE.call(s, "abort", abort);
    },
  };
}
