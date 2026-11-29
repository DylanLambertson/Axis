// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md sections 3.4 to 3.7 and 5): the pure parts of the files binding: the exhaustive
// broker-to-wire mapper, the sensitive matcher, the cursor codec, decoding, the suspicious flag and the version token.
import { createHash } from "node:crypto";
import { BrokerError, foldSegment, type FileStat, type Reason } from "@axis/broker";
import { CONTENT_REFUSED, FILES_CURSOR_RE, MAX_FILES_KEY_BYTES } from "@axis/protocol";
import { FilesRefusal } from "../ports/files.js";
import { AdmissionRefusal } from "./files-admission.js";

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/**
 * The broker's reason on the wire (section 5). An exhaustive switch: a new broker reason fails the typecheck here until it
 * is mapped. Only the code and a closed reason cross; the broker's message and details never do.
 */
export function wireOfReason(reason: Reason): FilesRefusal {
  switch (reason) {
    case "not-found":
    case "unregistered":
    case "root-moved":
    case "root-in-repository":
      return new FilesRefusal("E_NOT_FOUND", "not_found");
    case "symlink-escape":
    case "symlink-dangling":
    case "outside-root":
      return new FilesRefusal("E_CONFLICT", "symlink_escape");
    case "swapped":
    case "stale":
    case "path-changed":
      return new FilesRefusal("E_CONFLICT", "changed");
    case "not-regular":
      return new FilesRefusal("E_INVALID_ARGUMENT", "not_regular");
    case "invalid-path":
    case "dotdot":
    case "backslash":
    case "drive-prefix":
    case "unc-or-device":
    case "win-name":
    case "invalid-call":
      return new FilesRefusal("E_INVALID_ARGUMENT", "invalid_path");
    case "aborted":
      return new FilesRefusal("E_CANCELLED");
    case "anchor-closed":
    case "anchor-unavailable":
    case "anchor-unsupported":
    case "fs-error":
    case "hardlink":
    case "exists":
    case "too-large":
    case "not-text":
    case "unknown-tool":
    case "invalid-tier":
    case "invalid-args":
    case "protected-path":
    case "no-approval-hook":
    case "approval-declined":
    case "approval-malformed":
    case "approval-expired":
    case "approval-mismatch":
    case "approval-replayed":
    case "approval-timeout":
    case "approval-error":
    case "bad-approver":
    case "audit-failed":
    case "decision-hook":
    case "invalid-command":
    case "invalid-env":
    case "unresolved-command":
    case "too-many-processes":
    case "undeclared-path":
    case "undeclared-command":
    case "undeclared-git":
    case "program-changed":
    case "approval-limit":
    case "git-command":
    case "git-flag":
    case "git-rev":
    case "git-path":
    case "git-drift":
    case "git-unavailable":
    case "body-not-reviewable":
    case "content-not-reviewable":
    case "possibly-written":
    case "temp-left":
      return new FilesRefusal("E_UNAVAILABLE");
    default: {
      const unmapped: never = reason;
      return unmapped;
    }
  }
}

/** Any failure of a files call as a refusal: admission's own, the broker's by its reason, everything else unavailable. */
export function toFilesRefusal(e: unknown): FilesRefusal {
  if (e instanceof FilesRefusal) return e;
  if (e instanceof AdmissionRefusal) return e.code === "E_NOT_FOUND" ? new FilesRefusal("E_NOT_FOUND", "not_found") : new FilesRefusal("E_UNAVAILABLE");
  if (e instanceof BrokerError) return wireOfReason(e.reason);
  return new FilesRefusal("E_UNAVAILABLE");
}

const STORE_DIRS = new Set([".ssh", ".gnupg", ".aws", ".kube", ".docker"]);
const KEY_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"];
const KEY_PREFIXES = ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
const CREDENTIAL_NAMES = new Set(["credentials", ".netrc", ".pgpass", ".npmrc", ".pypirc", ".git-credentials"]);
const SECRET_NAMES = new Set(["secrets.yml", "secrets.yaml", "secrets.json"]);

/** The sensitive rule label of a path (section 3.5), over `foldSegment` forms, or undefined. Best effort: a closed name set. */
export function matchSensitive(segments: readonly string[]): string | undefined {
  const folded = segments.map(foldSegment);
  const base = folded[folded.length - 1];
  if (base === undefined) return undefined;
  if (base === ".env" || base.startsWith(".env.") || base === ".envrc") return "env-file";
  if (KEY_SUFFIXES.some((s) => base.endsWith(s)) || KEY_PREFIXES.some((p) => base.startsWith(p))) return "private-key";
  if (CREDENTIAL_NAMES.has(base)) return "credentials-file";
  if (SECRET_NAMES.has(base) || base.endsWith(".tfvars") || base.endsWith(".tfstate")) return "secrets-file";
  if (base.endsWith(".kdbx")) return "password-store";
  if (folded.slice(0, -1).some((s) => STORE_DIRS.has(s))) return "secret-store-dir";
  return undefined;
}

/** Section 3.7: which listing a cursor belongs to (not keyed, not a secret). */
export const cursorBinding = (kind: "workspace" | "project", id: string, path: string): string =>
  sha256(JSON.stringify(["axis.files.cursor/1", kind, id, path])).slice(0, 32);
/** Which directory object was listed: an opaque freshness hint over its `dev:ino`. */
export const cursorIncarnation = (dirId: string): string => sha256(dirId).slice(0, 16);

export const encodeCursor = (binding: string, incarnation: string, key: Buffer): string => `f1.${binding}.${incarnation}.${key.toString("base64url")}`;

export interface Cursor {
  readonly binding: string;
  readonly incarnation: string;
  readonly key: Buffer;
}
/** Strict decoding: the shape, canonical base64url (no `1 mod 4` length, no stray trailing bits) and the key bound. */
export function decodeCursor(text: string): Cursor | undefined {
  if (!FILES_CURSOR_RE.test(text)) return undefined;
  const [, binding, incarnation, k] = text.split(".") as [string, string, string, string];
  if (k.length % 4 === 1) return undefined;
  const key = Buffer.from(k, "base64url");
  if (key.toString("base64url") !== k || key.length > MAX_FILES_KEY_BYTES) return undefined;
  return { binding, incarnation, key };
}

/**
 * The text of the bytes inspected, or undefined for binary (a NUL, or a malformed sequence). `cut`: the read stopped
 * early, so an unfinished final sequence is dropped (streaming decode); at the true end of the file it is malformed.
 */
export function decodeText(bytes: Uint8Array, cut: boolean): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: cut });
  } catch {
    return undefined;
  }
}

/** Section 3.4: a code point of the refused set, with tab, LF, CR and one leading U+FEFF left out. A hint, never a refusal. */
export function isSuspicious(text: string): boolean {
  return CONTENT_REFUSED.test(text.replace(/^﻿/u, "").replace(/[\n\r]/g, ""));
}

/** Section 3.6: an advisory freshness token over the descriptor's identity, size and times. Never times on the wire. */
export const versionOf = (st: FileStat): string => sha256(JSON.stringify(["axis.files.version/1", st.id, st.size, st.mtime, st.ctime]));
export const contentDigestOf = (bytes: Uint8Array): string => `sha256:${sha256(bytes)}`;
export const isExecutable = (st: FileStat): boolean => st.kind === "file" && ((st.mode ?? 0) & 0o111) !== 0;

// For the files tests, which may not import the broker directly.
export { BrokerError, type Reason } from "@axis/broker";
