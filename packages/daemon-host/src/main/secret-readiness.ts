// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import type { CipherBackend, Protection, SecretCipher } from "./secret-store-types.js";

/**
 * The cipher's readiness (docs/design/secret-broker-main.md §2.1): ONE shared step per process, started on first use (main
 * builds the store after `ready`). It asks the cipher's status once and, on Linux with a keyring backend, encrypts one fixed
 * non-secret probe: the probe's first bytes decide the protection (`v11` is `os_protected`; `v10`, anything else or a failed
 * probe is `none`), because availability and the backend name alone do not prove a keyring key. The probe's ciphertext is
 * dropped at once: never stored, written, answered or logged.
 *
 * Bounded: the native work is one status call and one probe per process, never repeated; at most `MAX_READY_WAITERS` requests
 * wait for it at once, each leaving at its own deadline (the caller's budget timer calls `leave`). NOT bounded: the step itself,
 * which the native API cannot cancel, so one process-level subscription on it may stay until it settles or main restarts
 * (RR-107); it holds no request, secret or growing list, and wakes only the waiters still registered.
 */
export interface Ready {
  readonly backend: CipherBackend;
  readonly protection: Protection;
  readonly available: boolean;
  /** A store may happen at all: available, not a weak backend, and (Linux) a proven keyring key. */
  readonly strong: boolean;
}

export interface Readiness {
  /** The settled answer, or undefined while the step is pending. Starts the step on first call. */
  settled(): Ready | undefined;
  /** The settled answer without starting the step (file-only paths never start it). */
  peek(): Ready | undefined;
  /** Registers `wake` until the step settles; false when the waiter cap is reached (the caller answers `failed` at once). */
  join(wake: () => void): boolean;
  /** Unregisters a waiter whose own deadline passed; idempotent. */
  leave(wake: () => void): void;
}

export const MAX_READY_WAITERS = 4;
/** The fixed, non-secret probe text. */
export const READINESS_PROBE = "axis.secret/1 key-probe";
const CLOSED_BACKENDS: ReadonlySet<string> = new Set(["macos_keychain", "windows_dpapi", "gnome_libsecret", "kwallet", "kwallet5", "kwallet6", "basic_text", "unknown"]);
const WEAK: Ready = Object.freeze({ backend: "unknown", protection: "none", available: false, strong: false });

/** Linux only: what a ciphertext says about its key. `null` for a prefix that is neither. */
export function keyProtection(ct: Uint8Array): Protection | null {
  if (ct.length >= 3 && ct[0] === 0x76 && ct[1] === 0x31 && ct[2] === 0x31) return "os_protected"; // "v11"
  if (ct.length >= 3 && ct[0] === 0x76 && ct[1] === 0x31 && ct[2] === 0x30) return "none"; // "v10"
  return null;
}

async function probe(cipher: SecretCipher, platform: string): Promise<Ready> {
  const s = await cipher.status();
  const raw = platform === "darwin" ? "macos_keychain" : platform === "win32" ? "windows_dpapi" : typeof s?.backend === "string" ? s.backend : "unknown";
  const backend = (CLOSED_BACKENDS.has(raw) ? raw : "unknown") as CipherBackend; // an unknown name is never cast into the list
  const available = s?.available === true;
  if (!available || backend === "basic_text" || backend === "unknown") return { backend, protection: "none", available, strong: false };
  if (platform !== "linux") return { backend, protection: "os_protected", available, strong: true };
  let protection: Protection = "none";
  try {
    const ct = await cipher.encrypt(READINESS_PROBE);
    protection = ct instanceof Uint8Array && keyProtection(ct) === "os_protected" ? "os_protected" : "none";
  } catch {
    protection = "none";
  }
  return { backend, protection, available, strong: protection === "os_protected" };
}

export function createReadiness(cipher: SecretCipher, platform: string): Readiness {
  let value: Ready | undefined;
  let begun = false;
  const waiters = new Set<() => void>();
  const begin = (): void => {
    if (begun) return;
    begun = true;
    // The one subscription: it outlives no waiter it was not given, and keeps nothing of the probe but its verdict.
    probe(cipher, platform).then(
      (r) => settle(r),
      () => settle(WEAK),
    );
  };
  const settle = (r: Ready): void => {
    value = Object.freeze({ ...r });
    const now = [...waiters];
    waiters.clear();
    for (const w of now) w();
  };
  return {
    settled() {
      begin();
      return value;
    },
    peek() {
      return value;
    },
    join(wake) {
      begin();
      if (value !== undefined) {
        wake();
        return true;
      }
      if (waiters.size >= MAX_READY_WAITERS) return false;
      waiters.add(wake);
      return true;
    },
    leave(wake) {
      waiters.delete(wake);
    },
  };
}
