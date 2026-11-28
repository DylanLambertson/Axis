// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The audit anchor's cipher over Electron's async safeStorage API. Mutants: K1 an unavailable async encryptor read as secure;
// K2 basic_text or unknown on Linux read as secure; K3 a backend check on Linux skipped; K4 the sync API used (deprecated in
// Electron 45); K5 a decrypt answer without a string result accepted; K6 a non-byte ciphertext accepted; review B1: K7 Chromium's
// fixed key (v10) reported secure; K8 a v10 ciphertext written; K9 a stored v10 record trusted; K10 the v11 rule applied off Linux;
// review L1: K11 a deny-list (an unrecognised backend name secure); review L2: K12 a throwing backend lookup read as a real backend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { anchorRecordText, createAnchorStore } from "@axis/daemon-host/main";
import { safeStorageCipher, type SafeStorageLike } from "../main/safe-storage.js";

const H = "ab".repeat(32);
function fake(over: Partial<SafeStorageLike> & { backend?: string; available?: boolean; prefix?: string } = {}): SafeStorageLike {
  const { backend = "gnome_libsecret", available = true, prefix = "v11", ...rest } = over;
  return {
    isAsyncEncryptionAvailable: async () => available,
    getSelectedStorageBackend: () => backend,
    // Like Chromium under a keyring key: "v11", then the body.
    encryptStringAsync: async (s) => new Uint8Array([...Buffer.from(prefix), ...Buffer.from(s, "utf8").map((b) => b ^ 0x33)]),
    decryptStringAsync: async (d) => ({ result: Buffer.from(Buffer.from(d).subarray(3).map((b) => b ^ 0x33)).toString("utf8") }),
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

test("K4: only the async API is called (the synchronous one is deprecated in Electron 45)", async () => {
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
  await assert.rejects(notBytes.write({ seq: 10, hash: H }), /not secure/, "K6: the status probe already refuses it");
  await assert.rejects(Promise.resolve(safeStorageCipher(fake({ encryptStringAsync: async () => "x" as never }), "darwin").encrypt("p")), /encrypt failed/, "K6: and encrypt itself, off Linux too");
  const rejecting = createAnchorStore(safeStorageCipher(fake({ isAsyncEncryptionAvailable: () => Promise.reject(new Error("dbus gone")) }), "linux"), file);
  assert.deepEqual(await rejecting.read(), { kind: "unavailable", reason: "insecure_backend" }, "a rejecting availability check is refused");
});

test("B1: on Linux, Chromium's fixed key (v10) is never secure, never written and never trusted", async () => {
  const v10 = fake({ prefix: "v10" });
  assert.equal(await safeStorageCipher(v10, "linux").status(), "insecure", "K7: the key probe must be v11");
  const writes: Uint8Array[] = [];
  const storeFile = { read: async () => writes.at(-1) ?? null, write: async (d: Uint8Array) => void writes.push(d) };
  await assert.rejects(Promise.resolve(safeStorageCipher(v10, "linux").encrypt("x")), /encrypt failed/, "K8");
  await assert.rejects(createAnchorStore(safeStorageCipher(v10, "linux"), storeFile).write({ seq: 1, hash: H }), /not secure/, "K8: nothing written");
  assert.deepEqual(writes, []);
  // A record written under v10 by a weak session, read by a session whose key is good: refused.
  const v10Record = await fake({ prefix: "v10" }).encryptStringAsync(anchorRecordText({ seq: 4, hash: H }));
  const reader = createAnchorStore(safeStorageCipher(fake(), "linux"), { read: async () => v10Record, write: async () => undefined });
  assert.deepEqual(await reader.read(), { kind: "unavailable", reason: "decrypt_failed" }, "K9");
  assert.equal(await safeStorageCipher(v10, "darwin").status(), "secure", "K10: off Linux v10 is the Keychain key's prefix");
});

test("L1/L2: only the known keyring backends; a throwing lookup is insecure", async () => {
  for (const backend of ["", "not_used", "BASIC_TEXT", "Gnome_libsecret", "gnome_any", "kwallet7"]) assert.equal(await safeStorageCipher(fake({ backend }), "linux").status(), "insecure", `K11: ${JSON.stringify(backend)}`);
  const throwing = fake({ getSelectedStorageBackend: () => { throw new Error("x"); } });
  assert.equal(await safeStorageCipher(throwing, "linux").status(), "insecure", "K12");
});

// Review 2 LOW 1: off Linux the v11 rules never apply. Mutant K13: the Linux rules on win32 (the anchor would be permanently
// insecure there).
test("K10/K13: on win32 and darwin a v10 ciphertext is secure, written and read", async () => {
  for (const platform of ["win32", "darwin"] as const) {
    const c = safeStorageCipher(fake({ prefix: "v10" }), platform);
    assert.equal(await c.status(), "secure", `${platform}: status`);
    let stored: Uint8Array | null = null;
    const store = createAnchorStore(c, { read: async () => stored, write: async (d: Uint8Array) => void (stored = d) });
    await store.write({ seq: 3, hash: H });
    assert.deepEqual(await store.read(), { kind: "anchor", head: { seq: 3, hash: H } }, `${platform}: round trip`);
  }
});
