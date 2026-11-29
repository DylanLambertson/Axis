// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `safeStorage` as main's secret store cipher (PV-N0c-2, docs/design/secret-broker-main.md §2.1), through Electron's ASYNCHRONOUS
// calls only: `isAsyncEncryptionAvailable`, `encryptStringAsync`, `decryptStringAsync`, and the synchronous
// `getSelectedStorageBackend`, which reads a setting and touches no keyring. No synchronous cipher call is named here (a source
// pin in test/secret-cipher.test.ts reads this file).
//
// This adapter decides nothing about protection. The store's readiness (`secret-readiness.ts`) asks `status()` once and encrypts
// ONE probe, whose prefix decides protection on Linux (`v11`, the keyring's key, is protected; Chromium's fixed `v10` key is not),
// and every Linux `put` checks its own ciphertext. Unlike the anchor cipher (safe-storage.ts), a `v10` record is DECRYPTED here:
// the store reads it as protection `none` and the vault refuses it, so the daemon sees the visible reason instead of a failed
// read (§4 guarantee 6; kept on purpose).
//
// Byte handling as in safe-storage.ts: `Buffer.from` on the way in, a fresh `Uint8Array` on the way out, methods called on the
// `safeStorage` object. A native exception's text never leaves: every failure is one fixed error the store maps to `failed`.
import type { SecretCipher } from "@axis/daemon-host/main";
import type { SafeStorageLike } from "./safe-storage.js";

const fail = (what: "status" | "encrypt" | "decrypt"): Error => new Error(`secret cipher ${what} failed`);
/** The largest plain text passed on: a record is at most 16 KiB (`MAX_RECORD_BYTES`), so a longer one is never a valid frame. */
export const MAX_PLAIN_CHARS = 16 * 1024;

export function safeStorageSecretCipher(safeStorage: SafeStorageLike, platform: "darwin" | "linux" | "win32"): SecretCipher {
  return {
    status: async () => {
      let available: unknown;
      try {
        available = await safeStorage.isAsyncEncryptionAvailable();
      } catch {
        throw fail("status");
      }
      let backend = "unknown";
      if (platform === "linux") {
        try {
          const raw: unknown = safeStorage.getSelectedStorageBackend?.();
          backend = typeof raw === "string" ? raw : "unknown";
        } catch {
          backend = "unknown";
        }
      }
      // Off Linux the store takes the backend from the platform, never from this string.
      return { available: available === true, backend };
    },
    encrypt: async (plain) => {
      try {
        const data: unknown = await safeStorage.encryptStringAsync(plain);
        if (!(data instanceof Uint8Array)) throw fail("encrypt");
        // Copied inside the guard too: a value whose reads throw must not carry its text out.
        return new Uint8Array(data);
      } catch {
        throw fail("encrypt");
      }
    },
    decrypt: async (data) => {
      let result: unknown;
      let reencrypt: unknown;
      try {
        // Read inside the guard too: an answer whose property read throws must not carry its text out.
        const answer = (await safeStorage.decryptStringAsync(Buffer.from(data))) as { result?: unknown; shouldReEncrypt?: unknown } | null;
        result = answer?.result;
        reencrypt = answer?.shouldReEncrypt;
      } catch {
        throw fail("decrypt");
      }
      if (typeof result !== "string" || result.length > MAX_PLAIN_CHARS) throw fail("decrypt");
      // `shouldReEncrypt` is reported by the store as one closed event and never acted on.
      return reencrypt === true ? { plain: result, reencrypt: true } : { plain: result };
    },
  };
}
