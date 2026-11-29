// Copyright (c) 2026 Dylan Lambertson. All rights reserved.

/** The port and the request, answer and event types of main's secret store (`secret-store.ts`, which re-exports them). */

export type CipherBackend = "macos_keychain" | "windows_dpapi" | "gnome_libsecret" | "kwallet" | "kwallet5" | "kwallet6" | "basic_text" | "unknown";
export type Protection = "os_protected" | "none";

/**
 * The OS cipher, asynchronous only (docs/design/secret-broker-main.md §2.1): a call returns while the keyring works, so main's
 * budgets, `info` and other names keep running. A throw and a rejection are the same failure.
 */
export interface SecretCipher {
  /** `available` false when encryption cannot be used at all. On Linux `backend` is `getSelectedStorageBackend()` (any string). */
  status(): Promise<{ readonly available: boolean; readonly backend: string }>;
  encrypt(plain: string): Promise<Uint8Array>;
  /** `reencrypt`: the key was rotated; reported as one closed event, never acted on (a rewrite is a put nobody asked for). */
  decrypt(data: Uint8Array): Promise<{ readonly plain: string; readonly reencrypt?: boolean }>;
}

/** The record folder (`secret-files.ts`). Every method throws on anything unusual; the store turns a throw into a closed error. */
export interface SecretFiles {
  /** The folder is a real directory owned by the user, mode 0700, not a symlink; creates it when absent. Throws otherwise. */
  check(): Promise<void>;
  /** The bytes of `file`, or null when it does not exist. Throws for a symlink, a non-regular file, a wrong mode or an oversize file. */
  read(file: string): Promise<Uint8Array | null>;
  /** Durable atomic write of `file` (0600). */
  write(file: string, data: Uint8Array): Promise<void>;
  /** True when `file` was removed, false when it did not exist. */
  remove(file: string): Promise<boolean>;
  /** The names of the regular files in the folder. */
  names(): Promise<readonly string[]>;
  /** Remove leftover temporary files of interrupted writes; returns how many. */
  cleanup(): Promise<number>;
}

export interface SecretTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const SECRET_ERRORS = ["not_found", "refused", "corrupt", "failed"] as const;
export type SecretError = (typeof SECRET_ERRORS)[number];

export interface StoredMeta {
  readonly label?: string;
  readonly storedAt: number;
  readonly backend: string;
  readonly protection: string;
  readonly weakConsent: boolean;
}

export type SecretRequest =
  | { readonly type: "secrets.info" }
  | { readonly type: "secrets.put"; readonly name: string; readonly secret: string; readonly meta: StoredMeta }
  | { readonly type: "secrets.get"; readonly name: string }
  | { readonly type: "secrets.meta"; readonly name: string }
  | { readonly type: "secrets.remove"; readonly name: string }
  | { readonly type: "secrets.list" };

export type SecretValue =
  | { readonly op: "info"; readonly backend: CipherBackend; readonly protection: Protection; readonly available: boolean }
  | { readonly op: "put"; readonly landedOn: { readonly backend: CipherBackend; readonly protection: Protection } }
  | { readonly op: "get"; readonly secret: string; readonly meta: StoredMeta }
  | { readonly op: "meta"; readonly meta: StoredMeta }
  | { readonly op: "remove"; readonly removed: boolean }
  | { readonly op: "list"; readonly entries: ReadonlyArray<{ readonly name: string; readonly meta: StoredMeta }> };

export type SecretAnswer = { readonly ok: true; readonly value: SecretValue } | { readonly ok: false; readonly error: SecretError };

/** Closed event names only: never a name, a secret or a path. */
export type SecretEvent = "secret_reencrypt_advised" | "secret_refused_weak" | "secret_refused_elsewhere" | "secret_refused_prefix" | "secret_refused_full" | "secret_corrupt" | "secret_failed" | "secret_timeout" | "secret_overloaded" | "secret_jammed" | "secret_name_ignored";

export interface SecretStoreOptions {
  readonly cipher: SecretCipher;
  readonly files: SecretFiles;
  readonly platform: string;
  readonly timers: SecretTimers;
  readonly onEvent?: (event: SecretEvent) => void;
  /** Overrides for tests. */
  readonly budgets?: { readonly slowMs?: number; readonly fastMs?: number };
}

export interface SecretStore {
  /** At main's start, before the first request: check the folder and remove leftover temporary files. Never throws. */
  start(): Promise<void>;
  handle(request: SecretRequest): Promise<SecretAnswer>;
}
