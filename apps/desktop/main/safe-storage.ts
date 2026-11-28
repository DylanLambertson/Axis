// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `safeStorage` as the audit anchor's cipher (OS-3.1), through Electron's ASYNC API, the documented replacement for the synchronous
// calls deprecated in Electron 45. Electron's documentation says data written by `encryptString` is read by `decryptStringAsync`,
// so a record a macOS or Windows build wrote before is still read (not measured there: OS-21).
//
// What was measured (Electron 45.3.2, Linux, a throwaway gnome-keyring 50.0 under dbus-run-session, XDG_CURRENT_DESKTOP=GNOME):
// - `isAsyncEncryptionAvailable()` answers true even when no keyring key exists (no D-Bus, a keyring daemon with no unlocked login
//   collection, or one "unlocked" with an empty password, which creates none). Then `encryptStringAsync` uses Chromium's fixed
//   built-in key and its ciphertext starts `v10`: anyone with the file could forge it. With a real unlocked login keyring the
//   ciphertext starts `v11`.
// - The synchronous API: on this rig `isEncryptionAvailable()` answered false and `encryptString` threw even with the unlocked
//   (`v11`) keyring; a reviewer's rig, with an unlocked keyring, had it working. Either way the async API is the one kept.
//
// Fail closed, so on Linux `secure` needs ALL of: the async encryptor available; a backend on the keyring allow-list (never
// `basic_text`, `unknown`, an empty or unrecognised name); and a PROVEN keyring key: a probe encrypt must start `v11`. Every
// ciphertext written must start `v11`, and a stored record that does not is refused. Off Linux the prefix is not a key signal
// (Chromium's macOS Keychain key also writes `v10`), so only availability counts there. Structural, so the tests run it without
// Electron.
import type { AnchorCipher } from "@axis/daemon-host/main";

export interface SafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  getSelectedStorageBackend?(): string;
  encryptStringAsync(plain: string): Promise<Uint8Array>;
  decryptStringAsync(data: Buffer): Promise<{ readonly result: string; readonly shouldReEncrypt?: boolean }>;
}

/** The Linux backends that hold a real OS key (an allow-list: anything else is insecure). */
export const KEYRING_BACKENDS: ReadonlySet<string> = new Set(["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"]);
/** The constant a status check encrypts to prove the key (its ciphertext is discarded). */
const PROBE = "axis.anchor/1 key-probe";

/** True for a Linux ciphertext under the keyring's key ("v11"); Chromium's fixed key writes "v10". */
export function keyringCiphertext(data: Uint8Array): boolean {
  return data.length >= 3 && data[0] === 0x76 && data[1] === 0x31 && data[2] === 0x31;
}

export function safeStorageCipher(safeStorage: SafeStorageLike, platform: "darwin" | "linux" | "win32"): AnchorCipher {
  const linux = platform === "linux";
  const encrypt = async (plain: string): Promise<Uint8Array> => {
    const data: unknown = await safeStorage.encryptStringAsync(plain);
    if (!(data instanceof Uint8Array)) throw new Error("encrypt failed");
    if (linux && !keyringCiphertext(data)) throw new Error("encrypt failed"); // Chromium's fixed key: never written
    return new Uint8Array(data);
  };
  return {
    status: async () => {
      if ((await safeStorage.isAsyncEncryptionAvailable()) !== true) return "unavailable";
      if (!linux) return "secure";
      let backend = "unknown";
      try {
        backend = safeStorage.getSelectedStorageBackend?.() ?? "unknown";
      } catch {
        backend = "unknown";
      }
      if (!KEYRING_BACKENDS.has(backend)) return "insecure";
      try {
        await encrypt(PROBE); // the key itself must be the keyring's
      } catch {
        return "insecure";
      }
      return "secure";
    },
    encrypt,
    // `shouldReEncrypt` (a rotated key) needs nothing here: the next anchor put writes the record again with the current key.
    decrypt: async (data) => {
      if (linux && !keyringCiphertext(data)) throw new Error("decrypt failed"); // a record under Chromium's fixed key is never trusted
      const answer: unknown = await safeStorage.decryptStringAsync(Buffer.from(data));
      const result = (answer as { result?: unknown } | null)?.result;
      if (typeof result !== "string") throw new Error("decrypt failed");
      return result;
    },
  };
}
