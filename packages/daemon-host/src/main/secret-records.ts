// Copyright (c) 2026 Dylan Lambertson. All rights reserved.

/**
 * The record format of main's secret store (ticket PV-N0a, `docs/design/secret-broker.md` §3): the canonical file name of an
 * entry, strict base64, the ASCII-only codec, and the metadata check. Pure; imports nothing. Split from `secret-store.ts` (the
 * store's bounds and answers) so each file stays small.
 */
import type { SecretError, SecretEvent, StoredMeta } from "./secret-store-types.js";

export const SECRET_FRAME_TAG = "axis.secret/1";
export const MAX_RECORD_BYTES = 16_384;
export const MAX_ENTRIES = 256;
const NAME_RE = /^(?:integration:)?[a-z0-9][a-z0-9._-]{0,63}$/;
const NAME_MAX = 100;
export const SECRET_RE = /^[\x21-\x7e]{8,4096}$/;
const LABEL_RE = /^[\x20-\x7e]{1,64}$/;
const FILE_RE = /^((?:[0-9a-f]{2}){1,100})\.v1$/;
const BACKENDS: ReadonlySet<string> = new Set(["macos_keychain", "windows_dpapi", "gnome_libsecret", "kwallet", "kwallet5", "kwallet6", "basic_text", "unknown", "memory"]);
const PROTECTIONS: ReadonlySet<string> = new Set(["os_protected", "none", "ephemeral"]);
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export class Refusal extends Error {
  constructor(readonly code: SecretError, readonly event?: SecretEvent) {
    super(code);
  }
}

export const validName = (name: unknown): name is string => typeof name === "string" && name.length <= NAME_MAX && NAME_RE.test(name);

/** The record file of a name: the lower-case hex of its UTF-8 bytes (names are ASCII) and `.v1`. */
export function fileOf(name: string): string {
  let hex = "";
  for (let i = 0; i < name.length; i++) hex += name.charCodeAt(i).toString(16).padStart(2, "0");
  return `${hex}.v1`;
}

/** The name of a record file, only when the file name is the canonical form of a valid name; else null. */
export function nameOf(file: string): string | null {
  const m = FILE_RE.exec(file);
  if (m === null) return null;
  const hex = m[1] as string;
  let name = "";
  for (let i = 0; i < hex.length; i += 2) name += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return validName(name) && fileOf(name) === file ? name : null;
}

export function base64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] as number;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64[a >> 2];
    out += B64[((a & 3) << 4) | ((b ?? 0) >> 4)];
    out += b === undefined ? "=" : B64[((b & 15) << 2) | ((c ?? 0) >> 6)];
    out += c === undefined ? "=" : B64[c & 63];
  }
  return out;
}

export function unbase64(text: string): Uint8Array | null {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const v = [0, 1, 2, 3].map((k) => (text[i + k] === "=" ? 0 : B64.indexOf(text[i + k] as string)));
    const n = ((v[0] as number) << 18) | ((v[1] as number) << 12) | ((v[2] as number) << 6) | (v[3] as number);
    for (const byte of [(n >> 16) & 255, (n >> 8) & 255, n & 255]) if (o < out.length) out[o++] = byte;
  }
  return base64(out) === text ? out : null;
}

export function utf8(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 0x7e) throw new Refusal("corrupt");
    out[i] = c;
  }
  return out;
}

export function ascii(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) {
    if (b > 0x7e) throw new Refusal("corrupt", "secret_corrupt");
    s += String.fromCharCode(b);
  }
  return s;
}

export function cleanMeta(v: unknown): StoredMeta | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.some((k) => !["label", "storedAt", "backend", "protection", "weakConsent"].includes(k))) return null;
  const { label, storedAt, backend, protection, weakConsent } = o;
  if (label !== undefined && (typeof label !== "string" || !LABEL_RE.test(label))) return null;
  if (!Number.isSafeInteger(storedAt) || (storedAt as number) < 0) return null;
  if (typeof backend !== "string" || !BACKENDS.has(backend) || typeof protection !== "string" || !PROTECTIONS.has(protection) || typeof weakConsent !== "boolean") return null;
  return { ...(label === undefined ? {} : { label: label as string }), storedAt: storedAt as number, backend, protection, weakConsent };
}
