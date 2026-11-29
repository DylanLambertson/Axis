// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// axis.integrations/1.disconnect in the service (docs/design/integrations-disconnect.md §2, §3, §5) over the real vault (memory
// backend whose remove and get can be held), the real redactor and a fake sender: the closed answers, the audit order and its
// allowed fields, every removal outcome (removed, absent, threw before or after deleting, false with the entry left, hung), the
// request-scoped key mark, and reads racing the disconnect. Every schedule is held at its point by a deferred, never a delay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Redactor, type AuditEventInput } from "@axis/audit";
import { integrationsVault } from "../../src/bindings/integrations.js";
import { testBackend, type TestBackend } from "../../testing/integrations-backend.js";
import { CountingLifecycle } from "../../testing/integrations-lifecycle.js";
import { EgressError } from "../../src/net/egress-errors.js";
import { takeAuthorization } from "../../src/net/url-pattern.js";
import { integrationsMethods } from "@axis/protocol";
import { DISCONNECT_BOUND_MS } from "../../src/integrations/disconnect.js";
import { INTEGRATIONS_PAYLOAD_ALLOWLIST, createIntegrationsService, type IntegrationsSender } from "../../src/integrations/service.js";
import { IntegrationRefusal } from "../../src/integrations/wire.js";

const TOKEN = String.raw`canary"T0k3n\x+y/z=Q9w-synthetic-0003`;
const ENTRY = "integration:github";
const READ = { projectId: "p1", integrationId: "github", operation: "pulls_list", args: { owner: "octo", repo: "hello", perPage: 5 } };
type Res = Awaited<ReturnType<IntegrationsSender["sendAuthorized"]>>;
const OK: Res = { status: 200, headers: {}, body: Buffer.from(JSON.stringify([{ number: 7, title: "Fix", state: "open", user: { login: "octo" } }])) };

const deferred = <T = void>(): { promise: Promise<T>; resolve: (v: T) => void } => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
};
const until = async (cond: () => boolean): Promise<void> => {
  while (!cond()) await new Promise((res) => setImmediate(res));
};

interface Rig {
  backend: TestBackend;
  lifecycle: CountingLifecycle;
  rows: AuditEventInput[];
  ops: string[];
  sent: number;
  /** When set, every remove runs this instead. */
  remove: ((name: string) => Promise<boolean>) | undefined;
  /** The memory backend's own remove. */
  realRemove: (name: string) => Promise<boolean>;
  holdGet: Promise<void> | undefined;
  /** The second metadata read after a removal (the reconciliation, after the vault's own check inside `remove`) fails once. */
  failMetaAfterRemove: boolean;
  failRow: (e: AuditEventInput) => boolean;
  reply: (signal: AbortSignal | undefined) => Promise<Res>;
  invalidated: string[];
  service: ReturnType<typeof createIntegrationsService>;
}

function rig(opts: { seed?: boolean; vault?: boolean; boundMs?: number } = {}): Rig {
  const backend = testBackend();
  if (opts.seed !== false) backend.seed(ENTRY, TOKEN);
  const original = { remove: backend.remove.bind(backend), get: backend.get.bind(backend), meta: backend.meta.bind(backend) };
  const lifecycle = new CountingLifecycle();
  const r: Rig = { backend, lifecycle, rows: [], ops: [], sent: 0, remove: undefined, realRemove: original.remove, holdGet: undefined, failMetaAfterRemove: false, failRow: () => false, reply: async () => OK, invalidated: [], service: undefined as never };
  const invalidate = lifecycle.invalidate.bind(lifecycle);
  lifecycle.invalidate = (id: string) => (r.invalidated.push(id), invalidate(id));
  backend.remove = async (name) => (r.ops.push(`remove:${name}`), r.remove ? r.remove(name) : original.remove(name));
  backend.get = async (name) => (r.ops.push(`get:${name}`), r.holdGet ? await r.holdGet : undefined, original.get(name));
  backend.meta = async (name) => {
    r.ops.push(`meta:${name}`);
    const afterRemove = r.ops.slice(r.ops.findIndex((o) => o.startsWith("remove"))).filter((o) => o.startsWith("meta")).length;
    if (r.failMetaAfterRemove && r.ops.some((o) => o.startsWith("remove")) && afterRemove === 2) {
      r.failMetaAfterRemove = false;
      throw new Error("transient broker text");
    }
    return original.meta(name);
  };
  let t = 1000;
  r.service = createIntegrationsService({
    vault: opts.vault === false ? undefined : integrationsVault(backend),
    sender: { sendAuthorized: async (req, extra) => (takeAuthorization(req), (r.sent += 1), r.reply(extra?.signal)) },
    redactor: new Redactor(),
    audit: { append: (e) => {
      if (r.failRow(e)) throw new Error("audit down");
      r.rows.push(e);
    } },
    now: () => (t += 5),
    lifecycle,
    ...(opts.boundMs === undefined ? {} : { disconnectBoundMs: opts.boundMs }),
  });
  return r;
}

const marks = (): { effectPossible(): void; calls: number } => {
  const m = { calls: 0, effectPossible: () => void (m.calls += 1) };
  return m;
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
const disc = (r: Rig, m = marks()) => r.service.disconnect("p1", "github", m);
const discRows = (r: Rig) => r.rows.filter((x) => x.action === "integration.disconnect").map((x) => [x.actor, x.target, x.outcome, x.payload]);
const REQUESTED = ["user", ENTRY, "success", { integrationId: "github", projectId: "p1", actorKind: "user", phase: "requested" }];
const done = (reasonOf: string, changed?: boolean) => ["user", ENTRY, reasonOf === "ok" ? "success" : "failure", { integrationId: "github", projectId: "p1", actorKind: "user", phase: "done", reason: reasonOf, ...(changed === undefined ? {} : { changed }) }];
const stored = async (r: Rig): Promise<boolean> => (await r.backend.meta(ENTRY)) !== undefined;

test("a stored entry is removed: changed true, available; the rows are the requested and done pair, in that order", async () => {
  const r = rig();
  const m = marks();
  const out = await disc(r, m);
  assert.deepEqual([out.changed, out.integration.state], [true, "available"]);
  assert.deepEqual(discRows(r), [REQUESTED, done("ok", true)]);
  assert.equal(await stored(r), false);
  assert.equal(m.calls, 1);
  for (const row of r.rows) assert.deepEqual(Object.keys(row.payload as object).filter((k) => !(INTEGRATIONS_PAYLOAD_ALLOWLIST[row.action] ?? []).includes(k)), [], row.action);
  assert.equal(JSON.stringify(r.rows).includes(TOKEN), false);
});

test("never connected and already disconnected answer the same bytes: changed false, available", async () => {
  const never = rig({ seed: false });
  const twice = rig();
  await disc(twice);
  const a = await disc(never);
  const b = await disc(twice);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.changed, false);
  assert.deepEqual(discRows(twice).slice(2), [REQUESTED, done("ok", false)]);
});

test("only the asked entry is touched; an unknown id is not_found before any row, lock or lifecycle record", async () => {
  const r = rig();
  r.backend.seed("integration:other", "test-other-token-0004");
  await disc(r);
  assert.ok(r.ops.every((o) => o.endsWith(`:${ENTRY}`)), r.ops.join(" "));
  const u = rig();
  const m = marks();
  assert.equal(await reason(u.service.disconnect("p1", "gitlab", m)), "not_found");
  assert.deepEqual([u.rows.length, u.ops.length, u.invalidated.length, m.calls], [0, 0, 0, 0]);
});

test("no backend: changed false, available, and no disconnect row", async () => {
  const r = rig({ vault: false });
  const m = marks();
  const out = await disc(r, m);
  assert.deepEqual([out.changed, out.integration.state, r.rows.length, m.calls], [false, "available", 0, 0]);
});

test("an unwritable request row changes nothing: no mark, no invalidation, no removal", async () => {
  const r = rig();
  r.failRow = (e) => e.action === "integration.disconnect";
  const m = marks();
  assert.equal(await reason(disc(r, m)), "audit_unavailable");
  assert.deepEqual([m.calls, r.invalidated.length, r.ops.filter((o) => o.startsWith("remove")).length, await stored(r)], [0, 0, 0, true]);
});

test("the request row is written before the removal starts, and the mark is set before it too", async () => {
  const r = rig();
  const m = marks();
  let seen: [number, number] | undefined;
  r.remove = async (name) => ((seen = [r.rows.length, m.calls]), r.realRemove(name));
  assert.equal(await reason(disc(r, m)), "ok");
  assert.deepEqual(seen, [1, 1]);
});

test("an unwritable result row answers audit_unavailable; the removal stands", async () => {
  const r = rig();
  r.failRow = (e) => e.action === "integration.disconnect" && (e.payload as { phase: string }).phase === "done";
  const m = marks();
  assert.equal(await reason(disc(r, m)), "audit_unavailable");
  assert.deepEqual([await stored(r), m.calls], [false, 1]);
});

test("remove throwing before or after it deleted the record: internal, a done row without changed, the key marked", async () => {
  for (const deleted of [false, true]) {
    const r = rig();
    r.remove = async (name) => {
      if (deleted) await r.realRemove(name);
      throw new Error("disk text that must not cross");
    };
    const m = marks();
    assert.equal(await reason(disc(r, m)), "internal", `deleted ${deleted}`);
    assert.deepEqual(discRows(r), [REQUESTED, done("internal")]);
    assert.equal(m.calls, 1);
    assert.equal(await stored(r), !deleted);
    assert.equal(JSON.stringify(r.rows).includes("text"), false);
  }
});

test("remove returning false while the entry is still there: internal, never available", async () => {
  const r = rig();
  r.remove = async () => false;
  assert.equal(await reason(disc(r)), "internal");
  assert.deepEqual(discRows(r), [REQUESTED, done("internal")]);
  assert.equal(await stored(r), true);
});

test("a hung remove: internal at the bound with the key marked; reads stay refused until it settles; then reads proceed", { timeout: 10_000 }, async () => {
  const r = rig({ boundMs: 30 });
  const hang = deferred<boolean>();
  r.remove = () => hang.promise;
  const m = marks();
  assert.equal(await reason(disc(r, m)), "internal");
  assert.deepEqual([discRows(r), m.calls], [[REQUESTED, done("internal")], 1]);
  assert.equal(await reason(r.service.read(READ, new AbortController().signal)), "not_connected", "disconnecting stays set");
  assert.equal(r.sent, 0);
  hang.resolve(false); // the late removal settles without deleting: the entry remains
  await until(() => r.lifecycle.admitRead("github") !== undefined);
  assert.equal(await reason(r.service.read(READ, new AbortController().signal)), "ok", "after it settled, reads proceed against the remaining entry");
  assert.equal(discRows(r).length, 2, "nothing written again when the late removal settled");
});

test("a read in flight when disconnect runs: aborted, not_connected; the disconnect still removes", { timeout: 10_000 }, async () => {
  const r = rig();
  r.reply = (signal) => new Promise((_res, rej) => signal?.addEventListener("abort", () => rej(new EgressError("aborted")), { once: true }));
  const read = r.service.read(READ, new AbortController().signal);
  await until(() => r.sent === 1);
  const out = await disc(r);
  assert.equal(await reason(read), "not_connected");
  assert.equal(out.changed, true);
  assert.equal(r.lifecycle.admitted("github"), 0);
});

test("a read that starts while the removal is pending is refused at once, without a reveal; a read after it finds nothing", { timeout: 10_000 }, async () => {
  const r = rig();
  const hold = deferred<boolean>();
  r.remove = async (name) => (await hold.promise, r.realRemove(name));
  const d = disc(r);
  await until(() => r.ops.some((o) => o.startsWith("remove")));
  const gets = r.ops.filter((o) => o.startsWith("get")).length;
  assert.equal(await reason(r.service.read(READ, new AbortController().signal)), "not_connected");
  assert.equal(r.ops.filter((o) => o.startsWith("get")).length, gets, "no reveal");
  hold.resolve(true);
  assert.equal((await d).changed, true);
  assert.equal(await reason(r.service.read(READ, new AbortController().signal)), "not_connected");
  assert.equal(r.sent, 0);
});

test("two overlapping disconnects run one after the other: each writes its own pair and answers from its own removal", async () => {
  const r = rig();
  const [a, b] = await Promise.all([disc(r), disc(r)]);
  assert.deepEqual([a.changed, b.changed], [true, false]);
  const rows = discRows(r);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.filter((x) => (x[3] as { phase: string }).phase === "done").map((x) => (x[3] as { changed: boolean }).changed).sort(), [false, true]);
  assert.equal(r.invalidated.length, 2);
});

test("a second disconnect waits for the first one's lock: it neither invalidates nor removes until the first settled", { timeout: 10_000 }, async () => {
  const r = rig();
  const hold = deferred<boolean>();
  let first = true;
  r.remove = async (name) => (first ? ((first = false), await hold.promise) : undefined, r.realRemove(name));
  const a = disc(r);
  await until(() => r.ops.some((o) => o.startsWith("remove")));
  const b = disc(r);
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
  assert.deepEqual([r.invalidated.length, r.ops.filter((o) => o.startsWith("remove")).length], [1, 1], "the second is still waiting");
  hold.resolve(true);
  const [x, y] = await Promise.all([a, b]);
  assert.deepEqual([x.changed, y.changed, r.invalidated.length], [true, false, 2]);
});

test("the production bound answers inside the method's own timeout, so the answer is internal, never the envelope's E_TIMEOUT", () => {
  assert.ok(DISCONNECT_BOUND_MS > 0 && DISCONNECT_BOUND_MS < integrationsMethods.disconnect.timeoutMs, String(DISCONNECT_BOUND_MS));
});

test("a failed metadata read after the removal is internal, never available", async () => {
  const r = rig();
  r.remove = async () => false;
  r.failMetaAfterRemove = true;
  const m = marks();
  assert.equal(await reason(disc(r, m)), "internal");
  assert.deepEqual([discRows(r), m.calls], [[REQUESTED, done("internal")], 1]);
  assert.equal(JSON.stringify(r.rows).includes("broker text"), false);
});

test("a disconnect that gave up while waiting for the lock never starts: no invalidation and no removal once the first settles", { timeout: 10_000 }, async () => {
  const r = rig({ boundMs: 30 });
  const hold = deferred<boolean>();
  let first = true;
  r.remove = async (name) => (first ? ((first = false), await hold.promise) : undefined, r.realRemove(name));
  const a = reason(disc(r));
  await until(() => r.ops.some((o) => o.startsWith("remove")));
  assert.equal(await reason(disc(r)), "internal", "the second gave up at its bound while still queued");
  assert.equal(await a, "internal", "the first gave up at its bound while removing");
  hold.resolve(true);
  await until(() => r.lifecycle.admitRead("github") !== undefined);
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
  assert.deepEqual([r.invalidated.length, r.ops.filter((o) => o.startsWith("remove")).length], [1, 1]);
});
