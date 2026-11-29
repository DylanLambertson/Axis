// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Main's answers to `secrets.*` (PV-N0c-2, docs/design/secret-broker-main.md §2.2) over the real store: the bounded start, the
// routing, one fresh answer per request with its `requestId`, silence for what the daemon would refuse, and no secret, name or
// exception text in any event.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectMessage } from "@axis/protocol";
import { secretsResultSchema } from "../src/control/secrets-messages.js";
import { SECRET_START_BOUND_MS, createMainSecrets, type MainSecretsEvent } from "../src/main/secret-answers.js";
import { ANCHOR_FIRST_BOUND_MS } from "../src/main/anchor-store.js";
import type { SecretCipher, SecretFiles } from "../src/main/secret-store.js";

const SECRET = "canary-secret-value-0042";
const LEAK = "native-error-canary-0043";
const PROBE_CT = "v11PROBE-CIPHERTEXT-0044";

/** A timer queue the test drives. */
function fakeTimers() {
  let now = 0;
  let id = 0;
  const q = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: { set: (fn: () => void, ms: number) => (q.set(++id, { at: now + ms, fn }), id), clear: (h: unknown) => void q.delete(h as number) },
    advance(ms: number) {
      now += ms;
      for (const [k, t] of [...q].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at > now) break;
        q.delete(k);
        t.fn();
      }
    },
    count: () => q.size,
  };
}

function cipher(over: Partial<SecretCipher> = {}): SecretCipher {
  return {
    status: async () => ({ available: true, backend: "gnome_libsecret" }),
    encrypt: async (plain) => Uint8Array.from([0x76, 0x31, 0x31, ...[...plain].map((c) => c.charCodeAt(0) ^ 0x5a)]),
    decrypt: async (data) => ({ plain: String.fromCharCode(...[...data.slice(3)].map((b) => b ^ 0x5a)) }),
    ...over,
  };
}

function memFiles(over: Partial<SecretFiles> = {}): SecretFiles {
  const m = new Map<string, Uint8Array>();
  return {
    check: async () => undefined,
    read: async (f) => m.get(f) ?? null,
    write: async (f, d) => void m.set(f, d),
    remove: async (f) => m.delete(f),
    names: async () => [...m.keys()],
    cleanup: async () => 0,
    ...over,
  };
}

function rig(opts: { cipher?: SecretCipher; files?: SecretFiles; platform?: string } = {}) {
  const clock = fakeTimers();
  const events: MainSecretsEvent[] = [];
  const secrets = createMainSecrets({ cipher: opts.cipher ?? cipher(), files: opts.files ?? memFiles(), platform: opts.platform ?? "linux", timers: clock.timers, onEvent: (e) => events.push(e) });
  const replies: unknown[] = [];
  const ask = (message: Record<string, unknown>): boolean => secrets.onRequest(message as never, (m) => void replies.push(m));
  return { secrets, clock, events, replies, ask };
}

const settle = () => new Promise((r) => setImmediate(r));
const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 200 && !cond(); i++) await settle();
  assert.ok(cond(), what);
};
const META = { storedAt: 1, backend: "gnome_libsecret", protection: "os_protected", weakConsent: false };

test("the start bound is the anchor's first-operation bound, 120 s", () => {
  assert.equal(SECRET_START_BOUND_MS, 120_000);
  assert.equal(SECRET_START_BOUND_MS, ANCHOR_FIRST_BOUND_MS);
});

test("a hung folder check holds start() exactly to its bound, then start resolves and is reported once", async () => {
  const r = rig({ files: memFiles({ check: () => new Promise<void>(() => undefined) }) });
  let done = false;
  void r.secrets.start().then(() => (done = true));
  r.clock.advance(SECRET_START_BOUND_MS - 1);
  await settle();
  assert.equal(done, false, "not before the bound");
  r.clock.advance(1);
  await settle();
  assert.equal(done, true, "resolved at the bound");
  assert.deepEqual(r.events, ["secret_start_timeout"]);
  assert.equal(r.secrets.start(), r.secrets.start(), "asked once");
});

test("a start that settles clears its bound and reports nothing; a failing one resolves too (the store reports it)", async () => {
  const ok = rig();
  await ok.secrets.start();
  assert.equal(ok.clock.count(), 0, "the bound's timer is cleared");
  ok.clock.advance(SECRET_START_BOUND_MS);
  assert.deepEqual(ok.events, []);
  const bad = rig({ files: memFiles({ check: () => Promise.reject(new Error(LEAK)) }) });
  await bad.secrets.start();
  assert.deepEqual(bad.events, ["secret_failed"]);
});

test("start() asks the cipher nothing", async () => {
  let asked = 0;
  const r = rig({ cipher: cipher({ status: async () => (asked++, { available: true, backend: "gnome_libsecret" }), encrypt: async () => (asked++, new Uint8Array()) }) });
  await r.secrets.start();
  assert.equal(asked, 0);
});

test("only secrets.* requests are taken; every other request is handed on untouched", () => {
  const r = rig();
  for (const type of ["anchor.get", "trust.check", "settings.get", "native.confirm", "secrets.result", "secrets"]) assert.equal(r.ask({ type, requestId: "q1" }), false, type);
  assert.equal(r.ask(null as never), false);
  assert.deepEqual(r.replies, []);
  for (const type of ["secrets.info", "secrets.list"]) assert.equal(r.ask({ type, requestId: "q2" }), true, type);
});

test("each request is answered once with its own requestId, in the daemon's schema; put then get round-trips", async () => {
  const r = rig();
  r.ask({ type: "secrets.put", requestId: "p1", name: "anthropic", secret: SECRET, meta: META });
  await until(() => r.replies.length === 1, "put answered");
  r.ask({ type: "secrets.get", requestId: "g1", name: "anthropic" });
  r.ask({ type: "secrets.meta", requestId: "m1", name: "anthropic" });
  r.ask({ type: "secrets.info", requestId: "i1" });
  r.ask({ type: "secrets.get", requestId: "g2", name: "absent" });
  await until(() => r.replies.length === 5, "all answered");
  await settle();
  assert.equal(r.replies.length, 5, "one answer each");
  const by = new Map(r.replies.map((m) => [(m as { requestId: string }).requestId, m as Record<string, unknown>]));
  assert.deepEqual(by.get("p1"), { type: "secrets.result", requestId: "p1", ok: true, value: { op: "put", landedOn: { backend: "gnome_libsecret", protection: "os_protected" } } });
  assert.deepEqual(by.get("g1"), { type: "secrets.result", requestId: "g1", ok: true, value: { op: "get", secret: SECRET, meta: META } });
  assert.deepEqual(by.get("i1"), { type: "secrets.result", requestId: "i1", ok: true, value: { op: "info", backend: "gnome_libsecret", protection: "os_protected", available: true } });
  assert.deepEqual(by.get("g2"), { type: "secrets.result", requestId: "g2", ok: false, error: "not_found" });
  for (const m of r.replies) {
    assert.equal(secretsResultSchema.safeParse(m).success, true);
    assert.deepEqual(inspectMessage(m), { ok: true }, "through the control boundary");
  }
});

test("a put's metadata reaches the store with its label, and without one when it has none", async () => {
  const r = rig();
  r.ask({ type: "secrets.put", requestId: "p1", name: "a1", secret: SECRET, meta: { ...META, label: "Work key" } });
  r.ask({ type: "secrets.put", requestId: "p2", name: "a2", secret: SECRET, meta: META });
  await until(() => r.replies.length === 2, "puts answered");
  r.ask({ type: "secrets.meta", requestId: "m1", name: "a1" });
  r.ask({ type: "secrets.meta", requestId: "m2", name: "a2" });
  await until(() => r.replies.length === 4, "metas answered");
  const by = new Map(r.replies.map((m) => [(m as { requestId: string }).requestId, m as { value?: { meta?: unknown } }]));
  assert.deepEqual(by.get("m1")?.value?.meta, { ...META, label: "Work key" });
  assert.deepEqual(by.get("m2")?.value?.meta, META);
  assert.equal(Object.hasOwn(by.get("m2")?.value?.meta as object, "label"), false);
});

test("a list answer shares no object with another answer or within itself", async () => {
  const r = rig();
  for (const n of ["a1", "a2"]) r.ask({ type: "secrets.put", requestId: `p-${n}`, name: n, secret: SECRET, meta: META });
  await until(() => r.replies.length === 2, "puts answered");
  r.ask({ type: "secrets.list", requestId: "l1" });
  r.ask({ type: "secrets.list", requestId: "l2" });
  await until(() => r.replies.length === 4, "lists answered");
  const [l1, l2] = r.replies.slice(2) as Array<{ value: { entries: Array<{ meta: object }> } }>;
  assert.equal(l1!.value.entries.length, 2);
  assert.notEqual(l1!.value.entries[0]!.meta, l1!.value.entries[1]!.meta);
  assert.notEqual(l1!.value.entries[0]!.meta, l2!.value.entries[0]!.meta);
  assert.deepEqual(inspectMessage(l1), { ok: true });
});

test("a request that fails its schema gets no answer and is reported by a closed name", async () => {
  const r = rig();
  for (const bad of [
    { type: "secrets.get", requestId: "g1", name: "Not A Name" },
    { type: "secrets.get", requestId: "bad id!", name: "a1" },
    { type: "secrets.put", requestId: "p1", name: "a1", secret: "short", meta: META },
    { type: "secrets.info", requestId: "i1", extra: true },
  ]) assert.equal(r.ask(bad), true);
  await settle();
  await settle();
  assert.deepEqual(r.replies, []);
  assert.deepEqual(r.events, ["secret_unanswered", "secret_unanswered", "secret_unanswered", "secret_unanswered"]);
});

test("a throwing reply and a throwing log never throw into the caller", async () => {
  const clock = fakeTimers();
  const secrets = createMainSecrets({ cipher: cipher(), files: memFiles({ check: () => new Promise<void>(() => undefined) }), platform: "linux", timers: clock.timers, onEvent: () => { throw new Error("log down"); } });
  assert.equal(secrets.onRequest({ type: "secrets.info", requestId: "i1" } as never, () => { throw new Error("closed"); }), true);
  const s = secrets.start();
  clock.advance(SECRET_START_BOUND_MS);
  await s;
  await settle();
});

test("no secret, name, probe or native error text reaches an event, and only the authorised get carries the secret", async () => {
  let fail = false;
  const r = rig({
    cipher: cipher({
      encrypt: async (plain) => {
        if (plain.includes("key-probe")) return new TextEncoder().encode(PROBE_CT); // a printable probe ciphertext, to search for
        if (fail) throw new Error(`${LEAK} ${plain}`);
        return Uint8Array.from([0x76, 0x31, 0x31, ...[...plain].map((c) => c.charCodeAt(0) ^ 0x5a)]);
      },
    }),
    files: memFiles({ write: async () => Promise.reject(new Error(`${LEAK} /home/u/secrets`)) }),
  });
  r.ask({ type: "secrets.put", requestId: "p1", name: "anthropic", secret: SECRET, meta: META });
  await until(() => r.replies.length === 1, "put answered");
  fail = true;
  r.ask({ type: "secrets.put", requestId: "p2", name: "anthropic", secret: SECRET, meta: META });
  await until(() => r.replies.length === 2, "second put answered");
  const text = JSON.stringify([r.replies, r.events]);
  for (const s of [SECRET, LEAK, "anthropic", "/home/u", "key-probe", "PROBE-CIPHERTEXT", Buffer.from(PROBE_CT).toString("base64")]) assert.equal(text.includes(s), false, s);
  assert.deepEqual(r.replies.map((m) => (m as { error?: string }).error), ["failed", "failed"]);
});

test("remove round-trips through main's answers with its own name", async () => {
  const r = rig();
  for (const n of ["a1", "a2"]) r.ask({ type: "secrets.put", requestId: `p-${n}`, name: n, secret: SECRET, meta: META });
  await until(() => r.replies.length === 2, "puts answered");
  r.ask({ type: "secrets.remove", requestId: "r1", name: "a1" });
  await until(() => r.replies.length === 3, "remove answered");
  r.ask({ type: "secrets.remove", requestId: "r2", name: "a1" });
  r.ask({ type: "secrets.get", requestId: "g1", name: "a1" });
  r.ask({ type: "secrets.get", requestId: "g2", name: "a2" });
  await until(() => r.replies.length === 6, "all answered");
  const by = new Map(r.replies.map((m) => [(m as { requestId: string }).requestId, m]));
  assert.deepEqual(by.get("r1"), { type: "secrets.result", requestId: "r1", ok: true, value: { op: "remove", removed: true } });
  assert.deepEqual(by.get("r2"), { type: "secrets.result", requestId: "r2", ok: true, value: { op: "remove", removed: false } });
  assert.deepEqual(by.get("g1"), { type: "secrets.result", requestId: "g1", ok: false, error: "not_found" });
  assert.equal((by.get("g2") as { ok: boolean }).ok, true, "only the named entry was removed");
});

test("a put's backend, protection and consent reach the store as the daemon sent them", async () => {
  const r = rig();
  r.ask({ type: "secrets.put", requestId: "b", name: "a1", secret: SECRET, meta: { ...META, backend: "kwallet6" } });
  r.ask({ type: "secrets.put", requestId: "p", name: "a2", secret: SECRET, meta: { ...META, protection: "none" } });
  r.ask({ type: "secrets.put", requestId: "w", name: "a3", secret: SECRET, meta: { ...META, weakConsent: true } });
  await until(() => r.replies.length === 3, "puts answered");
  r.ask({ type: "secrets.meta", requestId: "m", name: "a3" });
  await until(() => r.replies.length === 4, "meta answered");
  const by = new Map(r.replies.map((m) => [(m as { requestId: string }).requestId, m as { ok: boolean; error?: string; value?: { meta?: unknown } }]));
  assert.equal(by.get("b")?.error, "refused", "a put meant for another backend is never written here");
  assert.equal(by.get("p")?.error, "refused", "a put meant for another protection is never written here");
  assert.deepEqual(by.get("m")?.value?.meta, { ...META, weakConsent: true }, "the consent is stored as sent");
});

test("a start that settles after its bound changes nothing more: one report, the same resolved start", async () => {
  let finish: () => void = () => undefined;
  const r = rig({ files: memFiles({ check: () => new Promise<void>((res) => (finish = res)) }) });
  const s = r.secrets.start();
  r.clock.advance(SECRET_START_BOUND_MS);
  await s;
  finish();
  await settle();
  await settle();
  r.clock.advance(SECRET_START_BOUND_MS);
  assert.deepEqual(r.events, ["secret_start_timeout"]);
  assert.equal(r.secrets.start(), s);
  assert.equal(r.clock.count(), 0);
});

test("a message whose type cannot be read is handed on, never thrown into the caller", () => {
  const r = rig();
  const hostile = Object.defineProperty({}, "type", { get: () => { throw new Error(LEAK); } });
  assert.equal(r.ask(hostile as never), false);
  assert.deepEqual([r.replies, r.events], [[], []]);
});
