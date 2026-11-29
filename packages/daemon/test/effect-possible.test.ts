// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The request-scoped "effect possible" flag (HandlerContext.effectPossible; docs/design/integrations-disconnect.md §2.1)
// through the pipeline and the REAL journal-backed idempotency store: a side-effecting handler that says its effect may have
// happened and then fails keeps its key unknown, so the same-key retry never runs it again; every other failure frees the key
// exactly as before. The flag belongs to one request: a shared rejection marks each request that said so, and nothing else.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import type { MethodSpec } from "@axis/protocol";
import { AuditLog, Redactor, openDatabase } from "@axis/audit";
import { JournalIdempotencyStore } from "@axis/journal";
import type { ContractRegistry, HandlerContext } from "../src/index.js";
import { DaemonError } from "../src/index.js";
import { KEY1, KEY2, drain as settle, req, rig, testMethods, untilTrue } from "./harness.js";

/** The test contract plus a read that takes an optional key, to show the flag is ignored where nothing is side-effecting. */
const peek: MethodSpec = { request: z.strictObject({ n: z.number() }), response: z.strictObject({ n: z.number() }), sideEffect: "read", tier: 0, idempotency: "optional", timeoutMs: 1000 };
const methods: Record<string, MethodSpec> = { ...testMethods, peek };
const registry: ContractRegistry = {
  lookup: (c, v, m) => (c === "axis.test" && (v === 1 || v === 2) && Object.hasOwn(methods, m) ? methods[m] : undefined),
  versions: (c) => (c === "axis.test" ? [1, 2] : []),
};

async function ready(t: TestContext) {
  const db = openDatabase(":memory:");
  const r = rig({ idempotency: JournalIdempotencyStore.open(db, { audit: new AuditLog(db), redactor: new Redactor() }), registry });
  t.after(() => r.cleanup());
  await r.handshake();
  return r;
}
type R = Awaited<ReturnType<typeof ready>>;

async function call(r: R, id: string, method: string, key: string) {
  r.send(req(id, method, { n: 1 }, { idempotencyKey: key }));
  const res = await r.inbox.response(id);
  await settle();
  return res;
}
const failed = (): Promise<never> => Promise.reject(new DaemonError("E_INTERNAL", "Internal error"));

test("a failure after effectPossible() keeps the key unknown: the same-key retry is refused and the handler runs once", async (t) => {
  const r = await ready(t);
  const runs = { n: 0 };
  r.daemon.register("axis.test", 1, { write: (c: HandlerContext) => (runs.n++, c.effectPossible!(), failed()) });
  assert.equal((await call(r, "a1", "write", KEY1)).error?.code, "E_INTERNAL");
  const retry = await call(r, "a2", "write", KEY1);
  assert.equal(retry.error?.code, "E_CONFLICT");
  assert.equal(retry.error?.details?.reason, "outcome-unknown");
  assert.equal(retry.error?.details?.cause, "failed-after-start");
  assert.equal(runs.n, 1);
});

test("a failure without it frees the key exactly as before: the same-key retry runs the handler again", async (t) => {
  const r = await ready(t);
  const runs = { n: 0 };
  r.daemon.register("axis.test", 1, { write: () => (runs.n++, Promise.reject(new DaemonError("E_CONFLICT", "Busy", { reason: "busy" }))) });
  assert.equal((await call(r, "b1", "write", KEY1)).error?.code, "E_CONFLICT");
  assert.equal((await call(r, "b2", "write", KEY1)).error?.code, "E_CONFLICT");
  assert.equal(runs.n, 2, "the key was freed");
});

test("one shared rejection: each request that said effectPossible() keeps ITS key unknown; one that did not is freed", async (t) => {
  const r = await ready(t);
  let fail!: (e: unknown) => void;
  const shared = new Promise<never>((_res, rej) => (fail = rej));
  shared.catch(() => undefined);
  const started = { n: 0 };
  const runs = { n: 0 };
  r.daemon.register("axis.test", 1, {
    write: (c: HandlerContext, p: { n: number }) => {
      runs.n++;
      started.n++;
      if (p.n === 1) c.effectPossible!(); // the single-flight caller that began the effect
      return shared;
    },
  });
  r.send(req("s1", "write", { n: 1 }, { idempotencyKey: KEY1 }));
  r.send(req("s2", "write", { n: 2 }, { idempotencyKey: KEY2 }));
  await untilTrue(() => started.n === 2, 5_000, "both handlers started");
  fail(new DaemonError("E_INTERNAL", "Internal error"));
  await r.inbox.response("s1");
  await r.inbox.response("s2");
  await settle();
  assert.equal((await call(r, "s3", "write", KEY1)).error?.details?.reason, "outcome-unknown", "KEY1 kept unknown");
  assert.equal((await call(r, "s4", "write", KEY2)).error?.code, "E_INTERNAL", "KEY2 was freed and ran again");
  assert.equal(runs.n, 3);
});

test("the flag is ignored for a method that is not side-effecting: its key is freed", async (t) => {
  const r = await ready(t);
  const runs = { n: 0 };
  r.daemon.register("axis.test", 1, { peek: (c: HandlerContext) => (runs.n++, c.effectPossible!(), failed()) });
  await call(r, "q1", "peek", KEY1);
  await call(r, "q2", "peek", KEY1);
  assert.equal(runs.n, 2);
});

test("every context the pipeline builds carries its own function; it is never a payload field", async (t) => {
  const r = await ready(t);
  const seen: Array<HandlerContext["effectPossible"]> = [];
  r.daemon.register("axis.test", 1, { write: (c: HandlerContext, p: { n: number }) => (seen.push(c.effectPossible), { n: p.n }) });
  await call(r, "e1", "write", KEY1);
  await call(r, "e2", "write", KEY2);
  assert.equal(typeof seen[0], "function");
  assert.notEqual(seen[0], seen[1], "one function per request");
});
