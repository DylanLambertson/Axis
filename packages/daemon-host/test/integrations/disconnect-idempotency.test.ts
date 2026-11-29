// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The disconnect's required idempotency key (docs/design/integrations-disconnect.md §2.1) through the real daemon pipeline,
// the served policy rows, the real handlers and service, and the REAL journal-backed idempotency store: a same-key retry
// replays the original answer and keeps a credential connected in between; two parallel calls with one key run once; a failure
// after the removal may have happened keeps the key unknown; and replay holds only while the row is retained and only in the
// same scope (expiry, eviction and another workspace each run the handler again).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AuditLog, Redactor, openDatabase, type AuditEventInput } from "@axis/audit";
import { Daemon, memoryPair, protocolRegistry, type Identity, type IdentityVerifier } from "@axis/daemon";
import { JournalIdempotencyStore } from "@axis/journal";
import { InMemoryTrustRegistry, RuleTablePolicy } from "../../src/index.js";
import { integrationsVault } from "../../src/bindings/integrations.js";
import { createIntegrationsHandlers } from "../../src/handlers/integrations.js";
import { createIntegrationsService } from "../../src/integrations/service.js";
import { testBackend, type TestBackend } from "../../testing/integrations-backend.js";
import { Client } from "../approvals-rig.js";

const C = "axis.integrations";
const ENTRY = "integration:github";
const A = "test-token-a-0005";
const B = "test-token-b-0006";
const DISC = { projectId: "p1", integrationId: "github" };
const KEY1 = "00000000-0000-4000-8000-0000000000e1";
const KEY2 = "00000000-0000-4000-8000-0000000000e2";

/** "user#<conn>#desktop@<workspace>" */
const verifier: IdentityVerifier = {
  verify(att) {
    const [head, workspaceId] = String(att).split("@");
    const [, conn] = (head as string).split("#");
    return { connectionId: (conn as string).padEnd(22, "_"), windowId: "win-1", actorId: "user-id", actor: "user", trusted: true, clientKind: "desktop", ...(workspaceId ? { workspaceId } : {}) } as Identity;
  },
};

interface Rig {
  backend: TestBackend;
  removes: number;
  rows: AuditEventInput[];
  failDone: boolean;
  clock: { t: number };
  connect(att?: string): Promise<Client>;
}

async function setup(t: TestContext, store: { ttlMs?: number; maxPerActor?: number } = {}): Promise<Rig> {
  const backend = testBackend();
  backend.seed(ENTRY, A);
  const remove = backend.remove.bind(backend);
  const r: Rig = { backend, removes: 0, rows: [], failDone: false, clock: { t: 0 }, connect: undefined as never };
  backend.remove = async (name) => ((r.removes += 1), remove(name));
  const db = openDatabase(":memory:");
  const idempotency = JournalIdempotencyStore.open(db, { audit: new AuditLog(db), redactor: new Redactor(), monotonic: () => r.clock.t, ...store });
  const service = createIntegrationsService({
    vault: integrationsVault(backend),
    sender: { sendAuthorized: async () => Promise.reject(new Error("no reads here")) },
    redactor: new Redactor(),
    audit: { append: (e) => {
      if (r.failDone && (e.payload as { phase?: string }).phase === "done") throw new Error("audit down");
      r.rows.push(e);
    } },
    now: () => r.clock.t,
  });
  const trust = new InMemoryTrustRegistry();
  trust.set({ windowId: "win-1" }, true);
  const daemon = new Daemon({ identity: verifier, audit: { append: () => undefined }, registry: protocolRegistry, idempotency, policy: new RuleTablePolicy(trust) });
  daemon.register(C, 1, createIntegrationsHandlers({ service, journal: { getProject: (id: string) => (id === "p1" ? ({ id } as never) : undefined) }, gate: {} as never, now: () => 1 }));
  const ports: { close(): void }[] = [];
  t.after(() => {
    daemon.stop();
    for (const p of ports) p.close();
  });
  r.connect = async (att = "user#conn-1#desktop@ws-1") => {
    const { client, server } = memoryPair();
    ports.push(client);
    const c = new Client(client);
    daemon.accept(server, att);
    client.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: C, versions: [1] }] });
    await c.until((m) => m.type !== undefined);
    return c;
  };
  return r;
}

const reconnect = async (r: Rig): Promise<void> => r.backend.seed(ENTRY, B); // a connect through the test seam
const holds = async (r: Rig, secret: string): Promise<boolean> => (await r.backend.get(ENTRY))?.secret === secret;
const changed = (m: { result?: unknown }): unknown => (m.result as { changed?: unknown } | undefined)?.changed;

test("a same-key retry after a lost answer replays the original result and keeps a credential connected in between", async (t) => {
  const r = await setup(t);
  const user = await r.connect();
  const first = await user.call(C, "disconnect", DISC, KEY1);
  assert.equal(changed(first), true);
  await reconnect(r);
  const retry = await user.call(C, "disconnect", DISC, KEY1);
  assert.equal(retry.ok, true);
  assert.equal(changed(retry), true, "the ORIGINAL answer, not the current state");
  assert.equal(await holds(r, B), true, "B survives the retry");
  assert.equal(r.removes, 1);
});

test("two parallel calls with one key run the removal once", async (t) => {
  const r = await setup(t);
  const [a, b] = await Promise.all([(await r.connect()).call(C, "disconnect", DISC, KEY1), (await r.connect("user#conn-2#desktop@ws-1")).call(C, "disconnect", DISC, KEY1)]);
  assert.equal(r.removes, 1);
  assert.ok([a, b].some((m) => changed(m) === true), "one call answered the removal");
});

test("a result-row failure after the removal keeps the key unknown: the same-key retry is refused and nothing runs again", async (t) => {
  const r = await setup(t);
  const user = await r.connect();
  r.failDone = true;
  const first = await user.call(C, "disconnect", DISC, KEY1);
  assert.deepEqual([first.error?.code, first.error?.details], ["E_CONFLICT", { reason: "audit_unavailable" }]);
  r.failDone = false;
  await reconnect(r);
  const retry = await user.call(C, "disconnect", DISC, KEY1);
  assert.equal(retry.error?.details?.["reason"], "outcome-unknown");
  assert.deepEqual([r.removes, await holds(r, B)], [1, true]);
});

test("replay holds only while the row is retained: after its expiry the same key runs again and removes what is stored now", async (t) => {
  const r = await setup(t, { ttlMs: 1_000 });
  const user = await r.connect();
  assert.equal(changed(await user.call(C, "disconnect", DISC, KEY1)), true);
  await reconnect(r);
  r.clock.t += 2_000;
  assert.equal(changed(await user.call(C, "disconnect", DISC, KEY1)), true);
  assert.deepEqual([r.removes, await holds(r, B)], [2, false]);
});

test("replay holds only while the row is retained: after its eviction by the per-actor quota the same key runs again", async (t) => {
  const r = await setup(t, { maxPerActor: 1 });
  const user = await r.connect();
  await user.call(C, "disconnect", DISC, KEY1);
  await user.call(C, "disconnect", DISC, KEY2); // evicts KEY1's completed row
  await reconnect(r);
  assert.equal(changed(await user.call(C, "disconnect", DISC, KEY1)), true);
  assert.deepEqual([r.removes, await holds(r, B)], [3, false]);
});

test("the key is workspace-scoped: the same key from another workspace is a new call", async (t) => {
  const r = await setup(t);
  await (await r.connect()).call(C, "disconnect", DISC, KEY1);
  await reconnect(r);
  assert.equal(changed(await (await r.connect("user#conn-3#desktop@ws-2")).call(C, "disconnect", DISC, KEY1)), true);
  assert.deepEqual([r.removes, await holds(r, B)], [2, false]);
});
