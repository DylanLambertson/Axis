// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Main's secret broker store (ticket PV-N0a, docs/design/secret-broker.md §3): a fake cipher and in-memory files.
import assert from "node:assert/strict";
import { test } from "node:test";
import { secretsResultSchema } from "../src/control/secrets-messages.js";
import { base64, createSecretStore, fileOf, nameOf, unbase64, type CipherBackend, type SecretAnswer, type SecretCipher, type SecretFiles, type SecretRequest, type SecretTimers } from "../src/main/secret-store.js";

const SECRET = "test-credential-value-0001";

/** A reversible fake: `prefix` + the plain bytes with every byte + 1. */
function fakeCipher(backend: CipherBackend = "gnome_libsecret", prefix = "v11", available = true) {
  const c = {
    backend,
    prefix,
    available,
    decrypts: 0,
    status: async () => ({ available: c.available, backend: c.backend as string }),
    /** The same transform, synchronous: for records a test places by hand. */
    seal(plain: string): Uint8Array {
      const body = [...plain].map((ch) => (ch.charCodeAt(0) + 1) & 255);
      return Uint8Array.from([...[...c.prefix].map((ch) => ch.charCodeAt(0)), ...body]);
    },
    encrypt: async (plain: string): Promise<Uint8Array> => c.seal(plain),
    decrypt: async (data: Uint8Array): Promise<{ plain: string }> => {
      c.decrypts += 1;
      return { plain: String.fromCharCode(...[...data.slice(3)].map((b) => (b - 1) & 255)) };
    },
  };
  return c satisfies SecretCipher;
}

function memFiles() {
  const store = new Map<string, Uint8Array>();
  const f = {
    store,
    failCheck: false,
    writes: 0,
    check: () => (f.failCheck ? Promise.reject(new Error("unusable")) : Promise.resolve()),
    read: (file: string) => Promise.resolve(store.get(file) ?? null),
    write: (file: string, data: Uint8Array) => (f.writes++, store.set(file, data), Promise.resolve()),
    remove: (file: string) => Promise.resolve(store.delete(file)),
    names: () => Promise.resolve([...store.keys()]),
    cleanup: () => Promise.resolve(0),
  };
  return f satisfies SecretFiles;
}

const realTimers: SecretTimers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
const meta = (backend = "gnome_libsecret", protection = "os_protected") => ({ storedAt: 1, backend, protection, weakConsent: false });

function rig(platform = "linux", cipher = fakeCipher(), files = memFiles()) {
  const events: string[] = [];
  const store = createSecretStore({ cipher, files, platform, timers: realTimers, onEvent: (e) => events.push(e) });
  return { store, cipher, files, events };
}

const put = (name: string, secret = SECRET, m = meta()): SecretRequest => ({ type: "secrets.put", name, secret, meta: m });
const err = (a: SecretAnswer): string => (a.ok ? "ok" : a.error);

test("file names are the canonical lower-case hex of the name, and only that form maps back", () => {
  assert.equal(fileOf("c1"), "6331.v1");
  assert.equal(nameOf("6331.v1"), "c1");
  assert.equal(nameOf(fileOf("integration:github")), "integration:github");
  for (const bad of ["6331.V1", "6331.v2", "6G31.v1", "63.31.v1", "4331.v1", ".6331.v1.tmp-0123456789ab", "6331", "2e2e2f78.v1"]) assert.equal(nameOf(bad), null, bad);
  assert.equal(nameOf("6331.v1".toUpperCase()), null);
  assert.equal(fileOf("x".repeat(100)).length, 203, "a 100-character name is a 203-character file name");
});

test("base64 round-trips and refuses anything not canonical", () => {
  for (let n = 0; n < 40; n++) {
    const b = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
    assert.deepEqual(unbase64(base64(b)), b);
    assert.equal(base64(b), Buffer.from(b).toString("base64"));
  }
  for (const bad of ["a", "ab=c", "a===", "YQ", "YR==", "Y Q==", "YQ==\n"]) assert.equal(unbase64(bad), null, bad);
});

test("put then get returns the secret; the record holds no plaintext and names its frame", async () => {
  const { store, files } = rig();
  assert.deepEqual(await store.handle(put("c1")), { ok: true, value: { op: "put", landedOn: { backend: "gnome_libsecret", protection: "os_protected" } } });
  const raw = Buffer.from(files.store.get("6331.v1") as Uint8Array).toString("latin1");
  assert.ok(!raw.includes(SECRET));
  assert.deepEqual(Object.keys(JSON.parse(raw)), ["v", "meta", "ct"]);
  const got = await store.handle({ type: "secrets.get", name: "c1" });
  assert.deepEqual(got, { ok: true, value: { op: "get", secret: SECRET, meta: meta() } });
  assert.equal(secretsResultSchema.safeParse({ type: "secrets.result", requestId: "r1", ...got }).success, true, "the answer fits the control schema");
});

test("weak or unavailable backends store nothing, with no consent path", async () => {
  for (const [backend, available] of [["basic_text", true], ["unknown", true], ["gnome_libsecret", false]] as const) {
    const { store, files, events } = rig("linux", fakeCipher(backend, "v11", available));
    assert.equal(err(await store.handle(put("c1", SECRET, meta(backend, "none")))), "refused", backend);
    assert.equal(err(await store.handle(put("c1"))), "refused", backend);
    assert.equal(files.writes, 0);
    assert.ok(events.includes("secret_refused_weak"));
  }
});

test("on Linux a keyring backend whose key is Chromium's fixed one (v10): readiness says none, every put is refused, nothing written", async () => {
  // The case the anchor fix found: async available, backend gnome_libsecret, yet the encryptor writes v10.
  const { store, files, events } = rig("linux", fakeCipher("gnome_libsecret", "v10"));
  const info = await store.handle({ type: "secrets.info" });
  assert.deepEqual(info.ok && info.value, { op: "info", backend: "gnome_libsecret", protection: "none", available: true });
  assert.equal(err(await store.handle(put("c1", SECRET, meta("gnome_libsecret", "os_protected")))), "refused");
  assert.equal(err(await store.handle(put("c1", SECRET, meta("gnome_libsecret", "none")))), "refused");
  assert.equal(files.writes, 0);
  assert.deepEqual(events, ["secret_refused_weak", "secret_refused_weak"]);
});

test("every put checks its own ciphertext: a probe under v11 then an encrypt under v10 is refused, nothing written", async () => {
  const cipher = fakeCipher("gnome_libsecret", "v11");
  const { store, files, events } = rig("linux", cipher);
  await store.handle({ type: "secrets.info" }); // readiness settles on the v11 probe
  cipher.prefix = "v10";
  assert.equal(err(await store.handle(put("c1"))), "refused");
  assert.equal(files.writes, 0);
  assert.deepEqual(events, ["secret_refused_prefix"]);
});

test("on Linux a v10 record placed by hand reads as unprotected; on macOS and Windows the prefix is never judged", async () => {
  const linux = rig("linux");
  await linux.store.handle(put("c1"));
  const rec = JSON.parse(Buffer.from(linux.files.store.get("6331.v1") as Uint8Array).toString("latin1"));
  const ct = unbase64(rec.ct) as Uint8Array;
  ct[2] = 0x30; // "v10"
  linux.files.store.set("6331.v1", Buffer.from(JSON.stringify({ ...rec, ct: base64(ct) })));
  const m = await linux.store.handle({ type: "secrets.meta", name: "c1" });
  assert.equal(m.ok && m.value.op === "meta" ? m.value.meta.protection : "", "none");
  for (const platform of ["darwin", "win32"]) {
    const backend = platform === "darwin" ? "macos_keychain" : "windows_dpapi";
    const r = rig(platform, fakeCipher("unknown", "v10"));
    assert.equal(err(await r.store.handle(put("c1", SECRET, meta(backend)))), "ok", platform);
    const got = await r.store.handle({ type: "secrets.meta", name: "c1" });
    assert.equal(got.ok && got.value.op === "meta" ? got.value.meta.protection : "", "os_protected", platform);
  }
});

test("a write that would land elsewhere than the vault decided is refused with its own event, never made", async () => {
  const { store, files, events } = rig();
  assert.equal(err(await store.handle(put("c1", SECRET, meta("kwallet")))), "refused");
  assert.equal(err(await store.handle(put("c1", SECRET, meta("gnome_libsecret", "none")))), "refused");
  assert.equal(files.writes, 0);
  assert.deepEqual(events, ["secret_refused_elsewhere", "secret_refused_elsewhere"]);
});

test("each weak backend refuses a put whose metadata matches it, even with a v11 cipher", async () => {
  for (const [backend, available] of [["basic_text", true], ["unknown", true], ["gnome_libsecret", false]] as const) {
    const { store, files, events } = rig("linux", fakeCipher(backend, "v11", available));
    assert.equal(err(await store.handle(put("c1", SECRET, meta(backend, "os_protected")))), "refused", backend);
    assert.equal(err(await store.handle(put("c1", SECRET, meta(backend, "none")))), "refused", backend);
    assert.equal(files.writes, 0, backend);
    assert.deepEqual(events, ["secret_refused_weak", "secret_refused_weak"], backend);
  }
});

test("the cleaned metadata is what is stored, not the caller's object read again", async () => {
  const { store, files } = rig();
  let reads = 0;
  const tricky = { backend: "gnome_libsecret", protection: "os_protected", weakConsent: false, get storedAt() {
    reads += 1;
    return reads === 1 ? 7 : -5;
  } };
  assert.equal(err(await store.handle({ type: "secrets.put", name: "c1", secret: SECRET, meta: tricky as never })), "ok");
  assert.equal(JSON.parse(Buffer.from(files.store.get("6331.v1") as Uint8Array).toString()).meta.storedAt, 7);
});

test("requests on one name never overlap; a later put cannot be overtaken by an earlier one", async () => {
  const files = memFiles();
  let active = 0;
  let most = 0;
  const read = files.read;
  files.read = async (file: string) => {
    active += 1;
    most = Math.max(most, active);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return read(file);
  };
  const { store } = rig("linux", fakeCipher(), files);
  const all = [store.handle(put("c1", "first-value-0001")), store.handle({ type: "secrets.get", name: "c1" }), store.handle(put("c1", "second-value-0002")), store.handle({ type: "secrets.get", name: "c1" })];
  const done = await Promise.all(all);
  assert.equal(most, 1, "one at a time on one name");
  assert.deepEqual(done.map((a) => (a.ok && a.value.op === "get" ? a.value.secret : err(a))), ["ok", "first-value-0001", "ok", "second-value-0002"]);
});

test("the entry cap holds under concurrent puts of new names", async () => {
  const { store, files } = rig();
  for (let i = 0; i < 254; i++) files.store.set(fileOf(`e${i}`), new Uint8Array([1]));
  const answers = await Promise.all(["n1", "n2", "n3", "n4"].map((n) => store.handle(put(n))));
  assert.equal(answers.filter((a) => a.ok).length, 2, "exactly the two that fit");
  assert.equal([...files.store.keys()].filter((f) => nameOf(f) !== null).length, 256);
  assert.ok(answers.every((a) => a.ok || err(a) === "refused"));
});

test("a record moved to another entry's file, or with a changed frame or form, reads corrupt", async () => {
  const { store, files, cipher } = rig();
  await store.handle(put("c1"));
  files.store.set(fileOf("c2"), files.store.get("6331.v1") as Uint8Array);
  assert.equal(err(await store.handle({ type: "secrets.get", name: "c2" })), "corrupt", "moved");
  const frame = (plain: string) => Buffer.from(JSON.stringify({ v: 1, meta: meta(), ct: base64(cipher.seal(plain)) }));
  for (const plain of [`axis.secret/2\nc1\n${SECRET}`, `axis.secret/1\nc1 \n${SECRET}`, `axis.secret/1\nc1\n${SECRET}\n`, `axis.secret/1\nc1\nshort`, "nothing"]) {
    files.store.set("6331.v1", frame(plain));
    assert.equal(err(await store.handle({ type: "secrets.get", name: "c1" })), "corrupt", JSON.stringify(plain));
  }
  const good = JSON.parse(frame(`axis.secret/1\nc1\n${SECRET}`).toString());
  for (const rec of [{ ...good, v: 2 }, { ...good, extra: 1 }, { ...good, meta: { ...good.meta, backend: "x" } }, { ...good, ct: "not base64!" }, { ...good, ct: "" }, [good]]) {
    files.store.set("6331.v1", Buffer.from(JSON.stringify(rec)));
    assert.equal(err(await store.handle({ type: "secrets.get", name: "c1" })), "corrupt", JSON.stringify(rec).slice(0, 40));
  }
  files.store.set("6331.v1", Buffer.from("{ÿ}", "latin1"));
  assert.equal(err(await store.handle({ type: "secrets.get", name: "c1" })), "corrupt", "non-ASCII bytes");
  files.store.set("6331.v1", new Uint8Array(16_385).fill(0x20));
  assert.equal(err(await store.handle({ type: "secrets.get", name: "c1" })), "corrupt", "oversize");
});

test("meta never decrypts; remove and not_found; info reports the backend", async () => {
  const { store, cipher } = rig();
  await store.handle(put("c1"));
  cipher.decrypts = 0;
  assert.equal(err(await store.handle({ type: "secrets.meta", name: "c1" })), "ok");
  assert.equal(cipher.decrypts, 0);
  assert.deepEqual(await store.handle({ type: "secrets.remove", name: "c1" }), { ok: true, value: { op: "remove", removed: true } });
  assert.deepEqual(await store.handle({ type: "secrets.remove", name: "c1" }), { ok: true, value: { op: "remove", removed: false } });
  for (const type of ["secrets.get", "secrets.meta"] as const) assert.equal(err(await store.handle({ type, name: "c1" })), "not_found");
  assert.deepEqual(await store.handle({ type: "secrets.info" }), { ok: true, value: { op: "info", backend: "gnome_libsecret", protection: "os_protected", available: true } });
});

test("list keeps canonical, readable records only; other files and bad records are skipped and reported", async () => {
  const { store, files, events } = rig();
  await store.handle(put("c1"));
  await store.handle(put("integration:github"));
  files.store.set("6331.V1", new Uint8Array([1]));
  files.store.set("4331.v1", new Uint8Array([1])); // "C1": not a valid name
  files.store.set(fileOf("c9"), Buffer.from("{}"));
  files.store.set("notes.txt", new Uint8Array([1]));
  const r = await store.handle({ type: "secrets.list" });
  assert.equal(r.ok, true);
  const names = r.ok && r.value.op === "list" ? r.value.entries.map((e) => e.name).sort() : [];
  assert.deepEqual(names, ["c1", "integration:github"]);
  assert.equal(events.filter((e) => e === "secret_name_ignored").length, 2, "the bad hex name and the corrupt record");
});

test("a folder that fails its check answers failed for every request and writes nothing", async () => {
  const { store, files } = rig();
  files.failCheck = true;
  for (const r of [put("c1"), { type: "secrets.get", name: "c1" }, { type: "secrets.remove", name: "c1" }, { type: "secrets.list" }] as SecretRequest[]) {
    assert.equal(err(await store.handle(r)), "failed", r.type);
  }
  assert.equal(files.writes, 0);
});

test("malformed requests are failed before anything runs", async () => {
  const { store, files } = rig();
  const bad: unknown[] = [null, { type: "secrets.get", name: "C1" }, { type: "secrets.get", name: `${"a".repeat(101)}` }, put("c1", "short"), put("c1", "has space here"), { ...put("c1"), meta: { ...meta(), extra: 1 } }, { ...put("c1"), meta: { ...meta(), storedAt: -1 } }];
  for (const b of bad) assert.equal(err(await store.handle(b as SecretRequest)), "failed", JSON.stringify(b));
  assert.equal(files.writes, 0);
});

/** A store whose reads hang until released; `active` counts reads in flight, `most` the highest it reached. */
/** A store whose file reads hang until released, with the cipher's readiness already settled (as after main's first `info`). */
async function hangingRig(budget = 20) {
  const files = memFiles();
  const gates: Array<() => void> = [];
  const state = { active: 0, most: 0 };
  files.read = () =>
    new Promise((resolve) => {
      state.active += 1;
      state.most = Math.max(state.most, state.active);
      gates.push(() => {
        state.active -= 1;
        resolve(null);
      });
    });
  const events: string[] = [];
  const store = createSecretStore({ cipher: fakeCipher(), files, platform: "linux", timers: realTimers, onEvent: (e) => events.push(e), budgets: { slowMs: budget, fastMs: budget } });
  const release = () => {
    for (const g of gates.splice(0)) g();
  };
  await store.handle({ type: "secrets.info" });
  return { store, files, events, gates, state, release };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test("one request per name at a time, at most 2 file operations running and 4 waiting; more answer failed at once", async () => {
  const { store, events, gates, state, release } = await hangingRig(5000);
  const answers = ["a1", "a2", "a3", "a4", "a5", "a6"].map((n) => store.handle({ type: "secrets.get", name: n }));
  await tick();
  assert.equal(gates.length, 2, "two run; four wait");
  const overflow = await Promise.race([store.handle({ type: "secrets.get", name: "b1" }), tick(2000).then(() => ({ ok: true, value: { op: "remove", removed: false } }) as SecretAnswer)]);
  assert.equal(err(overflow), "failed", "refused at once while the queue is full, not left waiting");
  assert.ok(events.includes("secret_overloaded"));
  for (let round = 0; round < 5; round++) {
    release();
    await tick();
  }
  assert.deepEqual((await Promise.all(answers)).map(err), Array(6).fill("not_found"));
  assert.equal(state.most, 2, "never more than two at once");
});

test("info answers during a full jam, without queueing", async () => {
  const { store, release } = await hangingRig(20);
  await Promise.all(["h1", "h2"].map((n) => store.handle({ type: "secrets.get", name: n })));
  const waiting = ["w1", "w2", "w3", "w4"].map((n) => store.handle({ type: "secrets.get", name: n }));
  assert.deepEqual(await store.handle({ type: "secrets.info" }), { ok: true, value: { op: "info", backend: "gnome_libsecret", protection: "os_protected", available: true } });
  await Promise.all(waiting);
  release();
});

test("a jam is reported once per episode and again only after a settle", async () => {
  const { store, events, release } = await hangingRig(20);
  await Promise.all(["h1", "h2"].map((n) => store.handle({ type: "secrets.get", name: n })));
  assert.equal(events.filter((e) => e === "secret_jammed").length, 1, "both slots overdue: one event");
  await store.handle({ type: "secrets.get", name: "w1" }); // waits, times out: still the same episode
  assert.equal(events.filter((e) => e === "secret_jammed").length, 1, "no repeat within the episode");
  release();
  await tick(5);
  await Promise.all(["h3", "h4"].map((n) => store.handle({ type: "secrets.get", name: n })));
  assert.equal(events.filter((e) => e === "secret_jammed").length, 2, "a new episode after the slots came back");
  release();
  await tick(5);
  assert.equal(err(await store.handle({ type: "secrets.info" })), "ok");
});

test("one overdue operation is not a jam", async () => {
  const { store, events, release } = await hangingRig(20);
  await store.handle({ type: "secrets.get", name: "h1" });
  assert.equal(events.includes("secret_jammed"), false);
  release();
});

test("two hung operations: a third request answers failed at its own deadline, and a fourth runs once they settle", async () => {
  const { store, release } = await hangingRig(30);
  assert.deepEqual((await Promise.all(["h1", "h2"].map((n) => store.handle({ type: "secrets.get", name: n })))).map(err), ["failed", "failed"]);
  const started = Date.now();
  assert.equal(err(await store.handle({ type: "secrets.get", name: "x1" })), "failed", "waits behind the held slots, then answers at its own deadline");
  assert.ok(Date.now() - started < 1000);
  release();
  await tick(5);
  assert.equal(err(await store.handle({ type: "secrets.remove", name: "x2" })), "ok", "the slots are back");
});

test("while two overdue operations hold the slots and four wait, a further request is refused at once", async () => {
  const { store, events, release } = await hangingRig(20);
  await Promise.all(["h1", "h2"].map((n) => store.handle({ type: "secrets.get", name: n })));
  const waiters = ["w1", "w2", "w3", "w4"].map((n) => store.handle({ type: "secrets.get", name: n }));
  assert.equal(err(await store.handle({ type: "secrets.get", name: "x9" })), "failed");
  assert.ok(events.includes("secret_overloaded"));
  await Promise.all(waiters);
  release();
});

test("a hung request answers failed at its deadline; other names still run", async () => {
  const files = memFiles();
  files.read = () => new Promise(() => undefined); // hangs
  const cipher = fakeCipher();
  const events: string[] = [];
  const store = createSecretStore({ cipher, files, platform: "linux", timers: realTimers, onEvent: (e) => events.push(e), budgets: { slowMs: 20, fastMs: 20 } });
  assert.equal(err(await store.handle({ type: "secrets.get", name: "c1" })), "failed");
  assert.ok(events.includes("secret_timeout"));
  files.read = () => Promise.resolve(null);
  assert.equal(err(await store.handle({ type: "secrets.get", name: "c2" })), "not_found", "the slot was freed");
});

test("no answer or event ever carries the secret, the name or a path", async () => {
  const events: string[] = [];
  const files = memFiles();
  files.write = () => Promise.reject(new Error(`/home/u/secrets/6331.v1 ${SECRET}`));
  const store = createSecretStore({ cipher: fakeCipher(), files, platform: "linux", timers: realTimers, onEvent: (e) => events.push(e) });
  const a = await store.handle(put("c1"));
  assert.equal(err(a), "failed");
  assert.ok(!JSON.stringify([a, events]).includes(SECRET) && !JSON.stringify([a, events]).includes("c1"));
});

test("start checks the folder and cleans temporary files, and never throws", async () => {
  const files = memFiles();
  let cleaned = 0;
  files.cleanup = () => ((cleaned += 1), Promise.resolve(2));
  const { store } = rig("linux", fakeCipher(), files);
  await store.start();
  assert.equal(cleaned, 1);
  files.failCheck = true;
  await store.start();
});

test("a waiting put that times out never runs later, even after the held slots come back", async () => {
  const files = memFiles();
  const gates: Array<() => void> = [];
  const hold = files.read;
  files.read = (file: string) => (file === fileOf("w1") ? hold(file) : new Promise((resolve) => gates.push(() => resolve(null))));
  const store = createSecretStore({ cipher: fakeCipher(), files, platform: "linux", timers: realTimers, budgets: { slowMs: 20, fastMs: 20 } });
  await Promise.all(["h1", "h2"].map((n) => store.handle({ type: "secrets.get", name: n })));
  assert.equal(err(await store.handle(put("w1"))), "failed", "it waited and timed out");
  for (const g of gates.splice(0)) g();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(files.writes, 0, "the timed-out put never ran");
  assert.equal(files.store.has(fileOf("w1")), false);
});
