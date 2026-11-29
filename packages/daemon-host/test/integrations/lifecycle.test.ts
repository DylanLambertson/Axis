// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The read fences of docs/design/integrations-disconnect.md §3.2 over the real vault (memory backend), the real redactor and a
// fake sender, driven through the TEST ONLY lifecycle seam before disconnect is served: each schedule is held at its exact
// point by a deferred backend read or a sender that waits for its signal, never by a delay. An invalidation is `not_connected`;
// the caller's cancellation keeps its established `cancelled` rows; every ticket is released on every exit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Redactor, type AuditEventInput } from "@axis/audit";
import { integrationsVault } from "../../src/bindings/integrations.js";
import { testBackend, type TestBackend } from "../../testing/integrations-backend.js";
import { EgressError } from "../../src/net/egress-errors.js";
import { takeAuthorization } from "../../src/net/url-pattern.js";
import { CountingLifecycle } from "../../testing/integrations-lifecycle.js";
import { createIntegrationsService, type IntegrationsSender } from "../../src/integrations/service.js";
import { IntegrationRefusal } from "../../src/integrations/wire.js";

const TOKEN = String.raw`canary"T0k3n\x+y/z=Q9w-synthetic-0002`;
const INPUT = { projectId: "p1", integrationId: "github", operation: "pulls_list", args: { owner: "octo", repo: "hello", perPage: 5 } };
type Res = Awaited<ReturnType<IntegrationsSender["sendAuthorized"]>>;
const OK: Res = { status: 200, headers: {}, body: Buffer.from(JSON.stringify([{ number: 7, title: "Fix", state: "open", user: { login: "octo" } }])) };

interface Rig {
  backend: TestBackend;
  lifecycle: CountingLifecycle;
  redactor: Redactor;
  rows: AuditEventInput[];
  sent: number;
  gets: number;
  /** While set, every backend read waits for it. */
  holdGet: Promise<void> | undefined;
  onRow: (e: AuditEventInput) => void;
  reply: (signal: AbortSignal | undefined) => Promise<Res>;
  service: ReturnType<typeof createIntegrationsService>;
}

function rig(): Rig {
  const backend = testBackend();
  backend.seed("integration:github", TOKEN);
  const get = backend.get.bind(backend);
  const r: Rig = { backend, lifecycle: new CountingLifecycle(), redactor: new Redactor(), rows: [], sent: 0, gets: 0, holdGet: undefined, onRow: () => undefined, reply: async () => OK, service: undefined as never };
  backend.get = async (name) => {
    r.gets += 1;
    if (r.holdGet !== undefined) await r.holdGet;
    return get(name);
  };
  let t = 1000;
  r.service = createIntegrationsService({
    vault: integrationsVault(backend),
    sender: { sendAuthorized: async (req, extra) => (takeAuthorization(req), (r.sent += 1), r.reply(extra?.signal)) },
    redactor: r.redactor,
    audit: { append: (e) => (r.rows.push(e), r.onRow(e)) },
    now: () => (t += 5),
    lifecycle: r.lifecycle,
  });
  return r;
}

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => (resolve = res));
  return { promise, resolve };
};
const reason = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof IntegrationRefusal, String(e));
    return e.reason;
  }
  return "ok";
};
const rowsOf = (r: Rig): Array<[string, string, unknown, unknown]> =>
  r.rows.map((x) => [x.action, x.outcome, (x.payload as Record<string, unknown>)["reason"], (x.payload as Record<string, unknown>)["bytesOut"]]);
const until = async (cond: () => boolean): Promise<void> => {
  while (!cond()) await new Promise((res) => setImmediate(res));
};
const live = (): AbortSignal => new AbortController().signal;
const clean = (r: Rig): void => {
  assert.equal(r.lifecycle.admitted("github"), 0, "every ticket released");
  assert.equal(JSON.stringify(r.rows).includes(TOKEN), false, "no row holds the token");
};

test("baseline: an admitted read is served and releases its ticket", async () => {
  const r = rig();
  assert.equal(await reason(r.service.read(INPUT, live())), "ok");
  assert.equal(r.sent, 1);
  clean(r);
});

test("S1: an invalidation that settled, then the entry gone: a later read is admitted and finds nothing (not_connected, one failure row)", async () => {
  const r = rig();
  r.lifecycle.invalidate("github");
  await r.backend.remove("integration:github");
  r.lifecycle.settle("github");
  assert.equal(await reason(r.service.read(INPUT, live())), "not_connected");
  assert.deepEqual([r.sent, rowsOf(r)], [0, [["integration.credential", "failure", "not_connected", undefined]]]);
  clean(r);
});

test("S2: a reveal in flight across an invalidation that already settled: fence 2, one failure credential row, the token never registered or sent", async () => {
  const r = rig();
  const hold = deferred();
  r.holdGet = hold.promise;
  const read = r.service.read(INPUT, live());
  await until(() => r.gets === 1);
  r.lifecycle.invalidate("github");
  r.lifecycle.settle("github"); // so only the generation and the aborted ticket can stop it
  hold.resolve();
  assert.equal(await reason(read), "not_connected");
  assert.deepEqual([r.sent, rowsOf(r)], [0, [["integration.credential", "failure", "not_connected", undefined]]]);
  assert.equal(r.redactor.registeredForms, 0, "the token was dropped unregistered");
  clean(r);
});

test("S3: a NEW read while an invalidation is pending is refused at once: no reveal, no row, nothing sent; once settled, reads work again", async () => {
  const r = rig();
  r.lifecycle.invalidate("github");
  assert.equal(await reason(r.service.read(INPUT, live())), "not_connected");
  assert.deepEqual([r.gets, r.sent, r.rows.length], [0, 0, 0]);
  r.lifecycle.settle("github");
  assert.equal(await reason(r.service.read(INPUT, live())), "ok");
  assert.equal(r.sent, 1);
  clean(r);
});

test("fence 3: an invalidation after the success credential row, before the send: the request row not_connected with bytesOut 0, nothing sent", async () => {
  const r = rig();
  r.onRow = (e) => (e.action === "integration.credential" ? r.lifecycle.invalidate("github") : undefined);
  assert.equal(await reason(r.service.read(INPUT, live())), "not_connected");
  assert.equal(r.sent, 0);
  assert.deepEqual(rowsOf(r), [["integration.credential", "success", "ok", undefined], ["integration.request", "failure", "not_connected", 0]]);
  clean(r);
});

test("S4: an invalidation while the server holds the response aborts the send: not_connected, the server saw exactly one request", { timeout: 10_000 }, async () => {
  const r = rig();
  r.reply = (signal) => new Promise((_res, rej) => signal?.addEventListener("abort", () => rej(new EgressError("aborted")), { once: true }));
  const read = r.service.read(INPUT, live());
  await until(() => r.sent === 1);
  r.lifecycle.invalidate("github");
  assert.equal(await reason(read), "not_connected");
  assert.equal(r.sent, 1);
  assert.equal((r.rows.at(-1)?.payload as Record<string, unknown>)["reason"], "not_connected");
  clean(r);
});

test("another integration's invalidation touches nothing of this one: its read in flight completes", { timeout: 10_000 }, async () => {
  const r = rig();
  const answer = deferred();
  // A sender that honours its signal, as the egress client does: an abort of this read would fail it.
  r.reply = (signal) => new Promise((res, rej) => {
    void answer.promise.then(() => res(OK));
    signal?.addEventListener("abort", () => rej(new EgressError("aborted")), { once: true });
  });
  const read = r.service.read(INPUT, live());
  await until(() => r.sent === 1);
  r.lifecycle.invalidate("gitlab");
  answer.resolve();
  assert.equal(await reason(read), "ok");
  assert.equal(r.lifecycle.admitted("gitlab"), 0);
  clean(r);
});

test("the caller's cancellation stays cancelled, never not_connected: during a deferred reveal, after the credential row, and with an invalidation too", { timeout: 10_000 }, async () => {
  // During a deferred reveal.
  const a = rig();
  const hold = deferred();
  a.holdGet = hold.promise;
  const ca = new AbortController();
  const readA = a.service.read(INPUT, ca.signal);
  await until(() => a.gets === 1);
  ca.abort();
  hold.resolve();
  assert.equal(await reason(readA), "cancelled");
  assert.equal(a.sent, 0);
  clean(a);
  // After the credential row: the established request row `cancelled`, bytesOut 0.
  const b = rig();
  const cb = new AbortController();
  b.onRow = (e) => (e.action === "integration.credential" ? cb.abort() : undefined);
  assert.equal(await reason(b.service.read(INPUT, cb.signal)), "cancelled");
  assert.deepEqual(rowsOf(b).at(-1), ["integration.request", "failure", "cancelled", 0]);
  clean(b);
  // During the send, the caller aborts: cancelled, even though only the combined signal reached the client.
  const c = rig();
  const cc = new AbortController();
  c.reply = (signal) => new Promise((_res, rej) => signal?.addEventListener("abort", () => rej(new EgressError("aborted")), { once: true }));
  const readC = c.service.read(INPUT, cc.signal);
  await until(() => c.sent === 1);
  cc.abort();
  assert.equal(await reason(readC), "cancelled");
  clean(c);
  // Both causes during the send, in both orders: cancelled, with the request row cancelled.
  for (const callerFirst of [true, false]) {
    const e = rig();
    const ce = new AbortController();
    e.reply = (signal) => new Promise((_res, rej) => signal?.addEventListener("abort", () => rej(new EgressError("aborted")), { once: true }));
    const readE = e.service.read(INPUT, ce.signal);
    await until(() => e.sent === 1);
    if (callerFirst) (ce.abort(), e.lifecycle.invalidate("github"));
    else (e.lifecycle.invalidate("github"), ce.abort());
    assert.equal(await reason(readE), "cancelled", `caller first: ${callerFirst}`);
    assert.deepEqual(rowsOf(e).at(-1)?.slice(0, 3), ["integration.request", "failure", "cancelled"]);
    clean(e);
  }
  // Both causes at once during the reveal: cancelled.
  const d = rig();
  const hd = deferred();
  d.holdGet = hd.promise;
  const cd = new AbortController();
  const readD = d.service.read(INPUT, cd.signal);
  await until(() => d.gets === 1);
  cd.abort();
  d.lifecycle.invalidate("github");
  hd.resolve();
  assert.equal(await reason(readD), "cancelled");
  assert.equal(d.sent, 0);
  clean(d);
});

test("a ticket is released on a refused reveal too (a weak entry), and the lifecycle records only admitted reads", async () => {
  const r = rig();
  r.backend.seed("integration:github", TOKEN, { protection: "none" });
  assert.equal(await reason(r.service.read(INPUT, live())), "needs_reconnect");
  clean(r);
});

test("the production composition never passes a lifecycle: the TEST ONLY seam is unreachable there", () => {
  const source = readFileSync(new URL("../../../src/compose-serving.ts", import.meta.url), "utf8");
  assert.equal(source.split("createIntegrationsService(").length - 1, 1, "exactly one call site");
  const call = source.slice(source.indexOf("createIntegrationsService({"), source.indexOf("}),", source.indexOf("createIntegrationsService({")));
  assert.ok(call.includes("vault: integrationsVault(backend)"), "found the production call");
  assert.equal(/\blifecycle\b/.test(call), false, "no lifecycle key in the production call");
  assert.equal(/\bconnectors\b/.test(call), false, "no test registry either");
  assert.equal(/\bdisconnectBoundMs\b/.test(call), false, "no test bound for the disconnect either");
  assert.equal(call.includes("..."), false, "no spread that could carry either");
});

test("exclusive: a rejected work never wedges the chain; the next work for that id still runs, in order", async () => {
  const l = new CountingLifecycle();
  const order: string[] = [];
  const a = l.exclusive("github", async () => (order.push("a"), Promise.reject(new Error("a failed"))));
  const b = l.exclusive("github", async () => (order.push("b"), "b"));
  await assert.rejects(a, /a failed/);
  assert.equal(await b, "b");
  assert.deepEqual(order, ["a", "b"]);
});
