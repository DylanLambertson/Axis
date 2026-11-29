// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The asynchronous cipher in main's secret store (docs/design/secret-broker-main.md §2.1): the one shared readiness outside the
// running slots, its bounded waiters, the probe that decides protection and is then discarded, a late encrypt that writes
// nothing, and a started file write that is awaited, never abandoned. Driven by injected timers and deferreds, never a delay.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_READY_WAITERS, READINESS_PROBE, createReadiness } from "../src/main/secret-readiness.js";
import { createSecretStore, fileOf, type SecretAnswer, type SecretCipher, type SecretFiles, type SecretRequest, type SecretTimers } from "../src/main/secret-store.js";

const SECRET = "test-credential-value-0002";
const meta = (protection = "os_protected") => ({ storedAt: 1, backend: "gnome_libsecret", protection, weakConsent: false });
const put = (name: string): SecretRequest => ({ type: "secrets.put", name, secret: SECRET, meta: meta() });
const err = (a: SecretAnswer): string => (a.ok ? "ok" : a.error);
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const deferred = <T>(): { promise: Promise<T>; resolve: (v: T) => void } => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

/** Timers the test fires by hand. */
function fakeTimers() {
  let next = 0;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  const t: SecretTimers & { fire(): void; fireOldest(): void; count(): number } = {
    setTimeout: (fn, ms) => (pending.set(++next, { fn, ms }), next),
    clearTimeout: (h) => void pending.delete(h as number),
    /** Fires only the earliest timer still pending (one request's budget). */
    fireOldest: () => {
      const first = [...pending.keys()][0];
      if (first === undefined) return;
      const p = pending.get(first) as { fn: () => void };
      pending.delete(first);
      p.fn();
    },
    fire: () => {
      const now = [...pending.values()];
      pending.clear();
      for (const p of now) p.fn();
    },
    count: () => pending.size,
  };
  return t;
}

/** A v11 cipher whose status, encrypt and decrypt can each be held; it counts its calls and remembers every input. */
function heldCipher() {
  const c = {
    status: deferred<{ available: boolean; backend: string }>(),
    holdEncrypt: undefined as Promise<void> | undefined,
    statusCalls: 0,
    encryptCalls: 0,
    inputs: [] as string[],
    prefix: "v11",
    backend: "gnome_libsecret",
  };
  const seal = (plain: string) => Uint8Array.from([...[...c.prefix].map((ch) => ch.charCodeAt(0)), ...[...plain].map((ch) => (ch.charCodeAt(0) + 1) & 255)]);
  const cipher: SecretCipher = {
    status: () => (c.statusCalls++, c.status.promise),
    encrypt: async (plain) => {
      c.encryptCalls++;
      c.inputs.push(plain);
      if (c.holdEncrypt !== undefined && plain !== READINESS_PROBE) await c.holdEncrypt;
      return seal(plain);
    },
    decrypt: async (data) => ({ plain: String.fromCharCode(...[...data.slice(3)].map((b) => (b - 1) & 255)), reencrypt: true }),
  };
  return { c, cipher, ready: () => c.status.resolve({ available: true, backend: c.backend }) };
}

function memFiles() {
  const store = new Map<string, Uint8Array>();
  const f = {
    store,
    writes: 0,
    calls: [] as string[],
    holdWrite: undefined as Promise<void> | undefined,
    holdCheck: undefined as Promise<void> | undefined,
    holdRead: undefined as Promise<void> | undefined,
    holdRemove: undefined as Promise<void> | undefined,
    check: async () => (f.calls.push("check"), f.holdCheck ? await f.holdCheck : undefined),
    read: async (file: string) => (f.calls.push("read"), f.holdRead ? await f.holdRead : undefined, store.get(file) ?? null),
    write: async (file: string, data: Uint8Array) => {
      f.calls.push("write");
      f.writes++;
      if (f.holdWrite !== undefined) await f.holdWrite;
      store.set(file, data);
    },
    remove: async (file: string) => (f.calls.push("remove"), f.holdRemove ? await f.holdRemove : undefined, store.delete(file)),
    names: async () => (f.calls.push("names"), [...store.keys()]),
    cleanup: () => Promise.resolve(0),
  };
  return f satisfies SecretFiles;
}

function rig(platform = "linux") {
  const h = heldCipher();
  const files = memFiles();
  const timers = fakeTimers();
  const events: string[] = [];
  const store = createSecretStore({ cipher: h.cipher, files, platform, timers, onEvent: (e) => events.push(e) });
  return { ...h, files, timers, events, store };
}

test("a hung readiness: meta, list and remove stay served; info, put and get fail at their budgets; nothing takes a running slot", async () => {
  const r = rig();
  r.files.store.set(fileOf("c1"), Uint8Array.from([0]));
  const waiting = [r.store.handle({ type: "secrets.info" }), r.store.handle(put("a1")), r.store.handle({ type: "secrets.get", name: "a2" })];
  assert.equal(err(await r.store.handle({ type: "secrets.remove", name: "c1" })), "ok", "a file-only request is served meanwhile");
  assert.equal(err(await r.store.handle({ type: "secrets.list" })), "ok");
  assert.equal(err(await r.store.handle({ type: "secrets.meta", name: "zz" })), "not_found");
  r.timers.fire();
  assert.deepEqual((await Promise.all(waiting)).map(err), ["failed", "failed", "failed"]);
  assert.deepEqual([r.c.statusCalls, r.files.writes], [1, 0]);
});

test("at most MAX_READY_WAITERS wait for readiness; the next is refused at once, not queued", async () => {
  const r = rig();
  const waiting = Array.from({ length: MAX_READY_WAITERS }, (_, i) => r.store.handle({ type: "secrets.get", name: `w${i}` }));
  assert.equal(err(await r.store.handle({ type: "secrets.info" })), "failed");
  assert.ok(r.events.includes("secret_overloaded"));
  r.ready();
  assert.deepEqual((await Promise.all(waiting)).map(err), Array(MAX_READY_WAITERS).fill("not_found"));
});

test("readiness is ONE step: repeated batches of waiters that time out keep nothing, one status and one probe ever, and a late settle wakes only current waiters", async () => {
  const h = heldCipher();
  const readiness = createReadiness(h.cipher, "linux");
  let woken = 0;
  for (let batch = 0; batch < 50; batch++) {
    const wakes = Array.from({ length: MAX_READY_WAITERS }, () => () => void (woken += 1));
    for (const w of wakes) assert.equal(readiness.join(w), true, `batch ${batch}`);
    assert.equal(readiness.join(() => undefined), false, "the cap holds in every batch");
    for (const w of wakes) readiness.leave(w);
  }
  const current = () => void (woken += 100);
  assert.equal(readiness.join(current), true);
  h.ready();
  await flush();
  assert.equal(woken, 100, "only the waiter still registered was woken");
  assert.deepEqual([h.c.statusCalls, h.c.encryptCalls, h.c.inputs], [1, 1, [READINESS_PROBE]]);
  assert.deepEqual(readiness.settled(), { backend: "gnome_libsecret", protection: "os_protected", available: true, strong: true });
});

test("readiness that settles late: the next requests succeed", async () => {
  const r = rig();
  const first = r.store.handle(put("a1"));
  r.timers.fire();
  assert.equal(err(await first), "failed");
  r.ready();
  await flush();
  assert.equal(err(await r.store.handle(put("a1"))), "ok");
});

test("the probe decides protection: a v10 probe under gnome_libsecret is none; an unrecognised backend name is unknown; a failed probe is none", async () => {
  for (const [prefix, backend, expected] of [["v10", "gnome_libsecret", { backend: "gnome_libsecret", protection: "none", strong: false }], ["v11", "mystery_store", { backend: "unknown", protection: "none", strong: false }]] as const) {
    const h = heldCipher();
    h.c.prefix = prefix;
    h.c.backend = backend;
    const readiness = createReadiness(h.cipher, "linux");
    readiness.settled();
    h.ready();
    await flush();
    const s = readiness.settled();
    assert.deepEqual(s && { backend: s.backend, protection: s.protection, strong: s.strong }, expected, `${prefix} ${backend}`);
  }
  const h = heldCipher();
  h.cipher.encrypt = async () => Promise.reject(new Error("keyring text"));
  const readiness = createReadiness(h.cipher, "linux");
  readiness.settled();
  h.ready();
  await flush();
  assert.equal(readiness.settled()?.protection, "none");
});

test("the probe's ciphertext and text are discarded: never in a file, an answer or an event", async () => {
  const r = rig();
  const answers: SecretAnswer[] = [];
  const all = [r.store.handle({ type: "secrets.info" }), r.store.handle(put("a1"))];
  r.ready();
  answers.push(...(await Promise.all(all)), await r.store.handle({ type: "secrets.get", name: "a1" }), await r.store.handle({ type: "secrets.list" }));
  const probeBytes = Buffer.from([...READINESS_PROBE].map((ch) => (ch.charCodeAt(0) + 1) & 255)).toString("latin1");
  const everything = JSON.stringify(answers) + JSON.stringify(r.events) + [...r.files.store.values()].map((b) => Buffer.from(b).toString("latin1")).join("");
  assert.equal(everything.includes(READINESS_PROBE), false);
  assert.equal(everything.includes(probeBytes), false);
  assert.equal(Buffer.from(JSON.stringify([...r.files.store.values()].map((b) => [...b]))).includes(Buffer.from(probeBytes, "latin1")), false);
  assert.ok(r.events.includes("secret_reencrypt_advised"), "a rotated key is one closed event");
});

test("a late encrypt writes nothing: the put answers failed at its budget, and a get for that name waits for it, then finds nothing", async () => {
  const r = rig();
  r.ready();
  await r.store.handle({ type: "secrets.info" });
  const hold = deferred<void>();
  r.c.holdEncrypt = hold.promise;
  const p = r.store.handle(put("a1"));
  await flush();
  r.timers.fire();
  assert.equal(err(await p), "failed");
  const g = r.store.handle({ type: "secrets.get", name: "a1" });
  await flush();
  let done = false;
  void g.then(() => (done = true));
  await flush();
  assert.equal(done, false, "the name is held until the encrypt settles");
  hold.resolve();
  assert.equal(err(await g), "not_found");
  assert.equal(r.files.writes, 0, "the late ciphertext was dropped");
});

test("a started file write is never abandoned: the put answers failed at its budget, the write lands, and a later get sees it", async () => {
  const r = rig();
  r.ready();
  await r.store.handle({ type: "secrets.info" });
  const hold = deferred<void>();
  r.files.holdWrite = hold.promise;
  const p = r.store.handle(put("a1"));
  await flush();
  assert.equal(r.files.writes, 1, "the write has started");
  r.timers.fire();
  assert.equal(err(await p), "failed");
  const g = r.store.handle({ type: "secrets.get", name: "a1" });
  await flush();
  r.files.holdWrite = undefined;
  hold.resolve();
  const got = await g;
  assert.equal(got.ok && got.value.op === "get" && got.value.secret, SECRET, "the reconciling read sees the landed record");
});

test("info has its own (fast) budget while readiness hangs", async () => {
  const h = heldCipher();
  const timers = fakeTimers();
  const budgets: number[] = [];
  const store = createSecretStore({ cipher: h.cipher, files: memFiles(), platform: "linux", timers: { setTimeout: (fn, ms) => (budgets.push(ms), timers.setTimeout(fn, ms)), clearTimeout: timers.clearTimeout }, budgets: { slowMs: 60_000, fastMs: 5_000 } });
  const i = store.handle({ type: "secrets.info" });
  const g = store.handle({ type: "secrets.get", name: "a1" });
  assert.deepEqual(budgets, [5_000, 60_000]);
  timers.fire();
  assert.deepEqual((await Promise.all([i, g])).map(err), ["failed", "failed"]);
});

test("start() asks the cipher nothing: it resolves while the keyring hangs, so it can never hold main's startup", async () => {
  const r = rig();
  await r.store.start();
  assert.deepEqual([r.c.statusCalls, r.c.encryptCalls], [0, 0]);
});

test("expired readiness waiters leave the store's set: batch after batch of timed-out puts never fill the cap, and none starts after the settle", async () => {
  const r = rig();
  for (let batch = 0; batch < 5; batch++) {
    const puts = Array.from({ length: MAX_READY_WAITERS }, (_, i) => r.store.handle(put(`b${batch}x${i}`)));
    r.timers.fire();
    assert.deepEqual((await Promise.all(puts)).map(err), Array(MAX_READY_WAITERS).fill("failed"), `batch ${batch}`);
  }
  assert.equal(r.events.includes("secret_overloaded"), false, "every expired waiter left: the cap was never reached");
  r.ready();
  await flush();
  assert.deepEqual([r.c.inputs, r.files.writes], [[READINESS_PROBE], 0], "no expired put started after the settle");
});

test("macOS and Windows: a stored protected record reads os_protected while readiness is pending, and a file-only read never starts it", async () => {
  for (const platform of ["darwin", "win32"]) {
    const first = rig(platform);
    first.ready();
    const backend = platform === "darwin" ? "macos_keychain" : "windows_dpapi";
    assert.equal(err(await first.store.handle({ type: "secrets.put", name: "c1", secret: SECRET, meta: { ...meta(), backend } })), "ok");
    const r = rig(platform);
    for (const [k, v] of first.files.store) r.files.store.set(k, v);
    const m = await r.store.handle({ type: "secrets.meta", name: "c1" });
    const l = await r.store.handle({ type: "secrets.list" });
    assert.equal(m.ok && m.value.op === "meta" && m.value.meta.protection, "os_protected", platform);
    assert.equal(l.ok && l.value.op === "list" && l.value.entries[0]?.meta.protection, "os_protected", platform);
    assert.equal(r.c.statusCalls, 0, "meta and list did not start the readiness");
  }
});

test("per name, arrival order holds across the readiness wait: a remove sent after a put still waiting for readiness runs after it", { timeout: 10_000 }, async () => {
  const r = rig();
  const p = r.store.handle(put("x1"));
  const rm = r.store.handle({ type: "secrets.remove", name: "x1" });
  await flush();
  assert.deepEqual(r.files.calls, [], "the remove waits behind the put");
  r.ready();
  assert.equal(err(await p), "ok");
  const removed = await rm;
  assert.equal(removed.ok && removed.value.op === "remove" && removed.value.removed, true, "the remove saw the put's record");
  assert.equal(r.files.store.size, 0, "the later remove is never undone");
});

test("an EARLIER request for the name is never held by a later one waiting for readiness", async () => {
  const r = rig();
  const hold = deferred<void>();
  r.files.holdRemove = hold.promise;
  const a1 = r.store.handle({ type: "secrets.remove", name: "x1" });
  const a2 = r.store.handle({ type: "secrets.remove", name: "x1" }); // queued behind a1
  await flush();
  const p = r.store.handle(put("x1")); // arrives later, waits for readiness
  r.files.holdRemove = undefined;
  hold.resolve();
  assert.deepEqual([err(await a1), err(await a2)], ["ok", "ok"], "both earlier removes ran while the put still waits");
  r.ready();
  assert.equal(err(await p), "ok");
});

test("no step starts after the budget: a get whose read is held never decrypts; a put held in check or read never writes or goes on", async () => {
  const g = rig();
  g.ready();
  assert.equal(err(await g.store.handle(put("c1"))), "ok", "a real record, so only the budget can stop the decrypt");
  let decrypts = 0;
  const decrypt = g.cipher.decrypt;
  g.cipher.decrypt = async (d) => (decrypts++, decrypt(d));
  const holdRead = deferred<void>();
  g.files.holdRead = holdRead.promise;
  const get = g.store.handle({ type: "secrets.get", name: "c1" });
  await flush();
  g.timers.fire();
  assert.equal(err(await get), "failed");
  g.files.holdRead = undefined;
  holdRead.resolve();
  await flush();
  assert.equal(decrypts, 0, "no keyring call for an answered request");
  for (const held of ["holdCheck", "holdRead"] as const) {
    const r = rig();
    r.ready();
    await r.store.handle({ type: "secrets.info" });
    const h = deferred<void>();
    r.files[held] = h.promise;
    const p = r.store.handle(put("c2"));
    await flush();
    r.timers.fire();
    assert.equal(err(await p), "failed");
    const before = r.files.calls.length;
    r.files[held] = undefined;
    h.resolve();
    await flush();
    assert.deepEqual([r.files.writes, r.files.calls.length], [0, before], `${held}: no further file call after the answer`);
  }
});

test("a late encrypt makes no file call at all after its answer", async () => {
  const r = rig();
  r.ready();
  await r.store.handle({ type: "secrets.info" });
  const hold = deferred<void>();
  r.c.holdEncrypt = hold.promise;
  const p = r.store.handle(put("a1"));
  await flush();
  r.timers.fire();
  assert.equal(err(await p), "failed");
  hold.resolve();
  await flush();
  assert.deepEqual(r.files.calls, []);
});

test("a request refused at the readiness cap holds no name: a later request for that name runs at once", { timeout: 10_000 }, async () => {
  const r = rig();
  const waiters = Array.from({ length: MAX_READY_WAITERS }, (_, i) => r.store.handle({ type: "secrets.get", name: `w${i}` }));
  assert.equal(err(await r.store.handle(put("x1"))), "failed", "the fifth is refused at the cap");
  const rm = await r.store.handle({ type: "secrets.remove", name: "x1" });
  assert.equal(err(rm), "ok", "x1 is not held by the refused request: no timer had to fire");
  r.ready();
  await Promise.all(waiters);
});

test("under slot pressure a woken put keeps its place before a later remove of its name: the put writes first, the remove removes it", { timeout: 10_000 }, async () => {
  const r = rig();
  const hold = deferred<void>();
  r.files.holdRemove = hold.promise;
  const busy = [r.store.handle({ type: "secrets.remove", name: "o1" }), r.store.handle({ type: "secrets.remove", name: "o2" })]; // both slots
  await flush();
  const p = r.store.handle(put("x1")); // waits for readiness
  const rm = r.store.handle({ type: "secrets.remove", name: "x1" }); // queued behind the put's name
  r.ready();
  await flush(); // the put is woken but cannot start: both slots are held
  r.files.holdRemove = undefined;
  hold.resolve();
  await Promise.all(busy);
  assert.equal(err(await p), "ok");
  const removed = await rm;
  assert.equal(removed.ok && removed.value.op === "remove" && removed.value.removed, true, "the remove ran after the put's write");
  assert.equal(r.files.store.size, 0);
});

test("windows (equal budgets): when an earlier waiter for the name expires, the request queued behind it runs before its own budget", { timeout: 10_000 }, async () => {
  const r = rig("win32");
  const p = r.store.handle({ type: "secrets.put", name: "x1", secret: SECRET, meta: { ...meta(), backend: "windows_dpapi" } });
  const rm = r.store.handle({ type: "secrets.remove", name: "x1" });
  await flush();
  r.timers.fireOldest(); // the put's budget only
  assert.equal(err(await p), "failed");
  assert.equal(err(await rm), "ok", "the remove ran without its own timer firing");
});
