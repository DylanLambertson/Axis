// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The audit anchor's cipher over Electron's async safeStorage API. Mutants: K1 an unavailable async encryptor read as secure;
// K2 basic_text or unknown on Linux read as secure; K3 a backend check on Linux skipped; K4 the sync API used (the measured
// Electron 45 failure); K5 a decrypt answer without a string result accepted; K6 a non-byte ciphertext accepted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { anchorRecordText, createAnchorStore } from "@axis/daemon-host/main";
import { safeStorageCipher, type SafeStorageLike } from "../main/safe-storage.js";

const H = "ab".repeat(32);
function fake(over: Partial<SafeStorageLike> & { backend?: string; available?: boolean } = {}): SafeStorageLike {
  const { backend = "gnome_libsecret", available = true, ...rest } = over;
  return {
    isAsyncEncryptionAvailable: async () => available,
    getSelectedStorageBackend: () => backend,
    encryptStringAsync: async (s) => new Uint8Array(Buffer.from(s, "utf8").map((b) => b ^ 0x33)),
    decryptStringAsync: async (d) => ({ result: Buffer.from(Buffer.from(d).map((b) => b ^ 0x33)).toString("utf8") }),
    ...rest,
  };
}

test("status: secure only with the async encryptor available and, on Linux, a real OS backend", async () => {
  assert.equal(await safeStorageCipher(fake(), "linux").status(), "secure");
  for (const backend of ["kwallet", "kwallet5", "kwallet6"]) assert.equal(await safeStorageCipher(fake({ backend }), "linux").status(), "secure", backend);
  for (const backend of ["basic_text", "unknown"]) assert.equal(await safeStorageCipher(fake({ backend }), "linux").status(), "insecure", `K2/K3: ${backend}`);
  const { getSelectedStorageBackend: _drop, ...noBackend } = fake();
  assert.equal(await safeStorageCipher(noBackend, "linux").status(), "insecure", "K3: no backend answer");
  for (const platform of ["linux", "darwin", "win32"] as const) assert.equal(await safeStorageCipher(fake({ available: false }), platform).status(), "unavailable", `K1: ${platform}`);
  assert.equal(await safeStorageCipher(fake({ backend: "basic_text" }), "darwin").status(), "secure", "the backend is a Linux question only");
});

test("K4: only the async API is called (the synchronous one fails on Linux under Electron 45)", async () => {
  const calls: string[] = [];
  const syncTrap = { isEncryptionAvailable: () => (calls.push("sync"), true), encryptString: () => (calls.push("sync"), new Uint8Array()), decryptString: () => (calls.push("sync"), "") };
  const c = safeStorageCipher({ ...syncTrap, ...fake() } as SafeStorageLike, "linux");
  const store = createAnchorStore(c, { read: async () => null, write: async () => undefined });
  await store.read();
  await store.write({ seq: 1, hash: H });
  assert.deepEqual(calls, [], "K4");
});

test("the anchor round-trips through the store; a malformed answer is a failure, never a record", async () => {
  let stored: Uint8Array | null = null;
  const file = { read: async () => stored, write: async (d: Uint8Array) => void (stored = d) };
  const store = createAnchorStore(safeStorageCipher(fake(), "linux"), file);
  await store.write({ seq: 9, hash: H });
  assert.equal(Buffer.from(stored!).toString("utf8").includes(anchorRecordText({ seq: 9, hash: H })), false, "encrypted at rest");
  assert.deepEqual(await store.read(), { kind: "anchor", head: { seq: 9, hash: H } });
  const noResult = createAnchorStore(safeStorageCipher(fake({ decryptStringAsync: async () => ({}) as never }), "linux"), file);
  assert.deepEqual(await noResult.read(), { kind: "unavailable", reason: "decrypt_failed" }, "K5");
  const notBytes = createAnchorStore(safeStorageCipher(fake({ encryptStringAsync: async () => "x" as never }), "linux"), file);
  await assert.rejects(notBytes.write({ seq: 10, hash: H }), /anchor encrypt failed/, "K6");
  const rejecting = createAnchorStore(safeStorageCipher(fake({ isAsyncEncryptionAvailable: () => Promise.reject(new Error("dbus gone")) }), "linux"), file);
  assert.deepEqual(await rejecting.read(), { kind: "unavailable", reason: "insecure_backend" }, "a rejecting availability check is refused");
});
