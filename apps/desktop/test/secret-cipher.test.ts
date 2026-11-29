// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// main/secret-cipher.ts, `safeStorage` as the secret store's cipher (PV-N0c-2, docs/design/secret-broker-main.md §2.1), against a
// fake asynchronous `safeStorage`, plus the source pins: no synchronous `safeStorage` call, and no renderer, preload or IPC path
// to the store or the cipher.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { safeStorageCipher, type SafeStorageLike } from "../main/safe-storage.js";
import { MAX_PLAIN_CHARS, safeStorageSecretCipher } from "../main/secret-cipher.js";

const LEAK = "native-error-canary-0051";
const APP = fileURLToPath(new URL("../../../", import.meta.url)); // dist/tsc/test -> apps/desktop
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

function fake(over: Partial<SafeStorageLike> = {}) {
  const calls: string[] = [];
  const s: SafeStorageLike & { calls: string[]; last?: unknown } = {
    calls,
    isAsyncEncryptionAvailable: async () => (calls.push("available"), true),
    getSelectedStorageBackend: () => (calls.push("backend"), "gnome_libsecret"),
    encryptStringAsync: async (p) => (calls.push("encrypt"), bytes(`v11${p}`)),
    decryptStringAsync: async (d) => {
      calls.push("decrypt");
      s.last = d;
      return { result: new TextDecoder().decode(d).slice(3) };
    },
    ...over,
  };
  return s;
}

const message = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  assert.fail("expected a rejection");
};

test("status: availability from the async call; on Linux the selected backend, any string kept for the store to map", async () => {
  assert.deepEqual(await safeStorageSecretCipher(fake(), "linux").status(), { available: true, backend: "gnome_libsecret" });
  assert.deepEqual(await safeStorageSecretCipher(fake({ getSelectedStorageBackend: () => "something_new" }), "linux").status(), { available: true, backend: "something_new" });
  assert.deepEqual(await safeStorageSecretCipher(fake({ isAsyncEncryptionAvailable: async () => false }), "linux").status(), { available: false, backend: "gnome_libsecret" });
  assert.deepEqual(await safeStorageSecretCipher(fake({ isAsyncEncryptionAvailable: async () => "yes" as never }), "linux").status(), { available: false, backend: "gnome_libsecret" }, "only true is available");
});

test("status: a backend call that throws, answers no string or is absent is unknown; off Linux it is never asked", async () => {
  for (const over of [{ getSelectedStorageBackend: () => { throw new Error(LEAK); } }, { getSelectedStorageBackend: () => 7 as never }, { getSelectedStorageBackend: undefined }]) assert.equal((await safeStorageSecretCipher(fake(over as Partial<SafeStorageLike>), "linux").status()).backend, "unknown");
  for (const platform of ["darwin", "win32"] as const) {
    const s = fake();
    assert.deepEqual(await safeStorageSecretCipher(s, platform).status(), { available: true, backend: "unknown" });
    assert.deepEqual(s.calls, ["available"], `${platform}: the backend is the platform's`);
  }
});

test("status, encrypt and decrypt failures are one fixed error each, never the native text", async () => {
  const boom = async () => Promise.reject(new Error(LEAK));
  const c = safeStorageSecretCipher(fake({ isAsyncEncryptionAvailable: boom, encryptStringAsync: boom, decryptStringAsync: boom }), "linux");
  assert.equal(await message(c.status()), "secret cipher status failed");
  assert.equal(await message(c.encrypt("x")), "secret cipher encrypt failed");
  assert.equal(await message(c.decrypt(bytes("v11x"))), "secret cipher decrypt failed");
});

test("encrypt: a fresh Uint8Array copy of the native bytes; anything else fails", async () => {
  const native = bytes("v11abc");
  const out = await safeStorageSecretCipher(fake({ encryptStringAsync: async () => native }), "linux").encrypt("abc");
  assert.deepEqual(out, bytes("v11abc"));
  native[3] = 0;
  assert.equal(out[3], 0x61, "a copy, not the native buffer");
  assert.equal(await message(safeStorageSecretCipher(fake({ encryptStringAsync: async () => "v11abc" as never }), "linux").encrypt("abc")), "secret cipher encrypt failed");
  // A value that passes the type check but whose reads throw (a Proxy around a Uint8Array) fails with the fixed error too.
  const hostile = new Proxy(bytes("v11abc"), { get: (t, k) => (k === "length" ? (() => { throw new Error(LEAK); })() : Reflect.get(t, k)) });
  assert.equal(await message(safeStorageSecretCipher(fake({ encryptStringAsync: async () => hostile }), "linux").encrypt("abc")), "secret cipher encrypt failed");
});

test("encrypt passes any prefix through: the probe and the per-put check in the store judge it", async () => {
  assert.deepEqual(await safeStorageSecretCipher(fake({ encryptStringAsync: async () => bytes("v10abc") }), "linux").encrypt("abc"), bytes("v10abc"));
});

test("decrypt: a Buffer in; the plain text out; shouldReEncrypt becomes the closed reencrypt flag; a non-string result fails", async () => {
  const s = fake();
  assert.deepEqual(await safeStorageSecretCipher(s, "linux").decrypt(bytes("v11hello")), { plain: "hello" });
  assert.ok(Buffer.isBuffer(s.last));
  assert.deepEqual(await safeStorageSecretCipher(fake({ decryptStringAsync: async () => ({ result: "x", shouldReEncrypt: true }) }), "linux").decrypt(bytes("v11x")), { plain: "x", reencrypt: true });
  assert.deepEqual(await safeStorageSecretCipher(fake({ decryptStringAsync: async () => ({ result: "x", shouldReEncrypt: "yes" as never }) }), "linux").decrypt(bytes("v11x")), { plain: "x" });
  const throwing = { get result(): string { throw new Error(LEAK); } };
  for (const answer of [{ result: 1 }, null, {}, throwing, { result: "x".repeat(MAX_PLAIN_CHARS + 1) }]) assert.equal(await message(safeStorageSecretCipher(fake({ decryptStringAsync: async () => answer as never }), "linux").decrypt(bytes("v11x"))), "secret cipher decrypt failed");
});

test("a v10 record is decrypted here (the store reads it as none and the vault refuses it), unlike the anchor cipher, which refuses it", async () => {
  const s = fake();
  assert.deepEqual(await safeStorageSecretCipher(s, "linux").decrypt(bytes("v10hello")), { plain: "hello" });
  const anchor = fake();
  await assert.rejects(async () => safeStorageCipher(anchor, "linux").decrypt(bytes("v10hello")));
  assert.deepEqual(anchor.calls, [], "the anchor never decrypts it");
});

const SYNC = /\bisEncryptionAvailable\b|\bencryptString\b|\bdecryptString\b|\bsetUsePlainTextEncryption\b/;

test("source pin: the secret cipher names no synchronous safeStorage call", () => {
  const text = readFileSync(join(APP, "main", "secret-cipher.ts"), "utf8");
  assert.equal(SYNC.test(text), false);
  assert.ok(text.includes("encryptStringAsync") && text.includes("decryptStringAsync") && text.includes("isAsyncEncryptionAvailable"));
});

test("source pin: main hands the store safeStorage only through the asynchronous adapter, and the seam is the only place a store is made", () => {
  const main = readFileSync(join(APP, "main", "main.ts"), "utf8");
  assert.match(main, /secretCipher: safeStorageSecretCipher\(safeStorage, PLATFORM\)/);
  assert.equal(/secretFiles/.test(main), false, "the product derives the record folder; the override is for tests");
  const makers = readdirSync(join(APP, "main")).filter((f) => f.endsWith(".ts") && readFileSync(join(APP, "main", f), "utf8").includes("createMainSecrets("));
  assert.deepEqual(makers, ["seam.ts"]);
});

test("source pin: no renderer, preload or renderer IPC file reaches the secret store or safeStorage", () => {
  const files: string[] = [join(APP, "preload", "preload.ts"), join(APP, "main", "renderer-ipc.ts")];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (/\.(ts|tsx)$/.test(e.name)) files.push(join(dir, e.name));
    }
  };
  walk(join(APP, "renderer"));
  assert.ok(files.length > 3);
  for (const f of files) assert.equal(/secret|safeStorage/i.test(readFileSync(f, "utf8")), false, f);
});
