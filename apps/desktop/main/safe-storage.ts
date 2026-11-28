// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `safeStorage` as the audit anchor's cipher (OS-3.1), through Electron's ASYNC API. Measured on Electron 45.3.2 on Linux with an
// unlocked GNOME keyring (gnome_libsecret selected): the synchronous `isEncryptionAvailable()` answers false and `encryptString`
// throws, so the anchor was never available there; only `isAsyncEncryptionAvailable`, `encryptStringAsync` and
// `decryptStringAsync` work (the synchronous calls are deprecated in Electron 45). Electron's own documentation says data written
// by `encryptString` is read by `decryptStringAsync`, so a record a macOS or Windows build wrote before this change is still read;
// Linux never wrote one (it always ran degraded), so there is nothing to migrate. macOS and Windows were not measured.
//
// Fail closed, unchanged: `secure` only when the async encryptor is available AND, on Linux, the backend is a real OS store (never
// `basic_text` or `unknown`). Structural, so test/seam.test.ts and test/safe-storage.test.ts run it without Electron.
import type { AnchorCipher } from "@axis/daemon-host/main";

export interface SafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  getSelectedStorageBackend?(): string;
  encryptStringAsync(plain: string): Promise<Uint8Array>;
  decryptStringAsync(data: Buffer): Promise<{ readonly result: string; readonly shouldReEncrypt?: boolean }>;
}

export function safeStorageCipher(safeStorage: SafeStorageLike, platform: "darwin" | "linux" | "win32"): AnchorCipher {
  return {
    status: async () => {
      if ((await safeStorage.isAsyncEncryptionAvailable()) !== true) return "unavailable";
      if (platform === "linux") {
        const backend = safeStorage.getSelectedStorageBackend?.() ?? "unknown";
        return backend === "basic_text" || backend === "unknown" ? "insecure" : "secure";
      }
      return "secure";
    },
    encrypt: async (plain) => {
      const data: unknown = await safeStorage.encryptStringAsync(plain);
      if (!(data instanceof Uint8Array)) throw new Error("encrypt failed");
      return new Uint8Array(data);
    },
    // `shouldReEncrypt` (a rotated key) needs nothing here: the next anchor put writes the record again with the current key.
    decrypt: async (data) => {
      const answer: unknown = await safeStorage.decryptStringAsync(Buffer.from(data));
      const result = (answer as { result?: unknown } | null)?.result;
      if (typeof result !== "string") throw new Error("decrypt failed");
      return result;
    },
  };
}
