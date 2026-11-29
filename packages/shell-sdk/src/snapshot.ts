// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// One-time reading of untrusted data into a fresh snapshot (shell-modules.md section 3), shared by the manifest reader and
// the intent payload reader. Objects must have exactly `Object.prototype` or a `null` prototype, arrays `Array.prototype`; own
// keys are listed once and must be strings of the position's closed set; values come from own data descriptors only (an
// accessor is refused, never run); an array's own `length` is read and checked against its cap before any index; an object
// met twice and nesting past the depth limit are refused. A refusal is a private token with a closed code; `readOnce`
// catches everything else (a throwing or revoked Proxy trap) as `manifest_unreadable` without reading the thrown value.

import type { ModuleCode } from "./ids.js";

/** Refusals are kept in a private set: a `catch` asks the set, so nothing is read from an unknown thrown value. */
const REFUSALS = new WeakSet<object>();

/** Throws a refusal with `code`. */
export function refuse(code: ModuleCode): never {
  const token = Object.freeze({ code });
  REFUSALS.add(token);
  throw token;
}

/** The walk state of one read: objects already met, and the nesting depth. */
export interface Walk {
  readonly seen: Set<object>;
  depth: number;
  readonly maxDepth: number;
}

export const newWalk = (maxDepth: number): Walk => ({ seen: new Set(), depth: 0, maxDepth });

function enter(value: object, walk: Walk): void {
  if (walk.seen.has(value)) refuse("manifest_shape"); // a repeated reference or a cycle
  walk.seen.add(value);
  // With closed keys no valid shape nests past 5; the limit stays as a second bound for the readers that share this walk.
  if (walk.depth + 1 > walk.maxDepth) refuse("manifest_shape");
}

/** An own data property's value; an accessor (or a descriptor without a value) is refused unread. */
function dataOf(value: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  if (d === undefined || !("value" in d)) refuse("manifest_unreadable");
  return d.value;
}

/**
 * A plain object with keys from `allowed` only and every key of `required`: a fresh null-prototype record of its values,
 * which `nested` reads one level deeper.
 */
export function readObject(value: unknown, allowed: readonly string[], required: readonly string[], walk: Walk, unknownKey: ModuleCode = "manifest_shape", maxKeys: number = allowed.length): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) refuse("manifest_shape");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) refuse("manifest_shape");
  enter(value, walk);
  const keys = Reflect.ownKeys(value);
  if (keys.length > Math.min(maxKeys, allowed.length)) refuse("manifest_shape"); // counted before any descriptor is read
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== "string") refuse("manifest_shape");
    if (!allowed.includes(key)) refuse(unknownKey);
    out[key] = dataOf(value, key);
  }
  for (const key of required) if (!Object.hasOwn(out, key)) refuse("manifest_shape");
  return out;
}

/** A plain array of at most `cap` elements: its own `length` is read and checked first, then exactly its indices. */
export function readArray(value: unknown, cap: number, walk: Walk): readonly unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) refuse("manifest_shape");
  enter(value, walk);
  const length = dataOf(value, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > cap) refuse("manifest_shape");
  // Exactly `length` and the canonical indices below it: holes and extra keys are refused, whatever the key list claims.
  const keys = Reflect.ownKeys(value);
  if (keys.length !== length + 1) refuse("manifest_shape");
  const expected = new Set<string | symbol>(["length"]);
  for (let i = 0; i < length; i++) expected.add(String(i));
  for (const key of keys) if (!expected.delete(key)) refuse("manifest_shape");
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) out.push(dataOf(value, String(i)));
  return out;
}

/** Reads one nested level: `read` runs with the depth raised by one. */
export function nested<T>(walk: Walk, read: () => T): T {
  walk.depth++;
  try {
    return read();
  } finally {
    walk.depth--;
  }
}

/**
 * Runs `read` once: its result, or the refusal's code, or `manifest_unreadable` for anything else thrown (a Proxy trap, a
 * revoked Proxy). The thrown value is only checked for membership in the private refusal set, never read.
 */
export function readOnce<T>(read: () => T): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: ModuleCode } {
  try {
    return { ok: true, value: read() };
  } catch (thrown) {
    if (typeof thrown === "object" && thrown !== null && REFUSALS.has(thrown)) return { ok: false, code: (thrown as { readonly code: ModuleCode }).code };
    return { ok: false, code: "manifest_unreadable" };
  }
}

/** Limits of plain data a module passes or receives (daemon params, replies, events): generous, never unbounded. */
export const DATA_LIMITS = Object.freeze({ depth: 16, keys: 256, length: 10_000, string: 1_000_000 });

/**
 * Plain JSON-like data read once into a fresh, deeply frozen copy: objects with `Object.prototype` or a `null` prototype and
 * string keys, arrays (length first), strings, finite numbers, booleans and `null`; own data properties only, no cycle or
 * repeated object, within `DATA_LIMITS`. Anything else (a function, a symbol, a Proxy that throws, an accessor, a Date) is
 * refused. `undefined` means refused; the thrown value is never read.
 */
export function readData(value: unknown): unknown {
  const r = readOnce(() => {
    const walk = newWalk(DATA_LIMITS.depth);
    const read = (v: unknown): unknown => {
      if (v === null || typeof v === "boolean") return v;
      if (typeof v === "string") {
        if (v.length > DATA_LIMITS.string) refuse("manifest_shape");
        return v;
      }
      if (typeof v === "number") {
        if (!Number.isFinite(v)) refuse("manifest_shape");
        return v;
      }
      if (Array.isArray(v)) return nested(walk, () => readArray(v, DATA_LIMITS.length, walk).map(read));
      if (typeof v !== "object") refuse("manifest_shape");
      const keys = (() => {
        const ks = Reflect.ownKeys(v as object);
        if (ks.length > DATA_LIMITS.keys) refuse("manifest_shape");
        return ks.filter((k): k is string => typeof k === "string");
      })();
      return nested(walk, () => {
        const o = readObject(v, keys, [], walk);
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(o)) {
          if (k === "__proto__") refuse("manifest_shape");
          out[k] = read(o[k]);
        }
        return out;
      });
    };
    return deepFreeze(read(value));
  });
  return r.ok ? r.value : undefined;
}

/** Freezes a fresh value and everything in it (the snapshot shares nothing with the input, so this freezes only copies). */
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** Display-safe text: no control, format (bidi, zero-width), lone surrogate or line-separator character. */
export const SAFE_TEXT = /^[^\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]*$/u;
