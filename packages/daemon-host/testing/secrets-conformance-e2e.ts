// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
/**
 * TEST ONLY: the end-to-end half of the conformance list (`secrets-conformance.ts`, `docs/design/secret-broker-main.md` §4):
 * each scenario through the daemon's REAL backend, control client and mux over an in-memory channel, against the supplied main,
 * on real timers with short budgets (main answers `get` and `put` at 150 ms; the daemon waits 600 ms, so main answers or gives
 * up first, as with the product's 60 s and 65 s).
 */
import assert from "node:assert/strict";
import { ControlClient } from "../src/control/client.js";
import { createBrokerSecretBackendForTest, type BrokerEvent } from "../src/secrets-backend.js";
import { ChannelMux } from "../src/transport/mux.js";
import { memoryChannelPair } from "./memory-channel.js";
import { META, SECRET, until, type MainFactory, type Scenario } from "./secrets-conformance.js";

const MAIN_MS = 150;
const DAEMON_MS = 600;
const realTimers = { set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms), clear: (h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>) };

async function e2eSession(factory: MainFactory) {
  const main = await factory.create({ timers: realTimers, slowMs: MAIN_MS, fastMs: MAIN_MS });
  const { a, b } = memoryChannelPair();
  const client = new ControlClient({ mux: new ChannelMux(a) });
  const seen: string[] = [];
  b.onMessage((m) => {
    const msg = m as { type?: unknown; name?: unknown };
    if (typeof msg.type !== "string" || !msg.type.startsWith("secrets.")) return;
    seen.push(`${msg.type}${typeof msg.name === "string" ? `:${msg.name}` : ""}`);
    main.handle(m as Record<string, unknown>, (answer) => b.send(answer));
  });
  const events: BrokerEvent[] = [];
  const backend = createBrokerSecretBackendForTest({ client, onEvent: (e) => void events.push(e) }, { slow: DAEMON_MS, fast: DAEMON_MS });
  assert.deepEqual(await backend.info(), { id: "gnome_libsecret", protection: "os_protected", label: "GNOME libsecret" }, "main is ready");
  return { main, backend, events, seen, dispose: () => client.dispose() };
}

const reason = (e: unknown): unknown => (e as { detail?: Record<string, unknown> }).detail?.["reason"];

export const END_TO_END_SCENARIOS: readonly Scenario[] = [
  {
    row: "1a",
    title: "a timed-out put and the daemon's reconciling get: the get may arrive before the write settles, runs after it, and sees the record",
    async run(f) {
      const s = await e2eSession(f);
      const h = s.main.hold("write", "c1");
      const put = s.backend.put("c1", SECRET, META);
      await h.started;
      await until(() => s.seen.includes("secrets.get:c1"), "the reconciling get arrived while the write is held");
      h.release();
      assert.deepEqual(await put, { id: "gnome_libsecret", protection: "os_protected" });
      assert.deepEqual(s.events, [{ event: "secrets.put_landed_late" }]);
      assert.notEqual(await s.main.snapshot("c1"), null);
      s.dispose();
    },
  },
  {
    row: "1b",
    title: "a timed-out encrypt writes nothing: the reconciling get answers not_found and the daemon reports the put as not stored",
    realOnly: "the model has one work step per operation; a cipher step before the write is the real store's",
    async run(f) {
      const s = await e2eSession(f);
      const h = s.main.hold("cipher", "c1");
      const put = s.backend.put("c1", SECRET, META);
      put.catch(() => undefined);
      await h.started;
      await until(() => s.seen.includes("secrets.get:c1"), "the reconciling get arrived while the encrypt is held");
      h.release();
      await assert.rejects(put, { code: "E_UNAVAILABLE" });
      assert.deepEqual(s.events, [{ event: "secrets.put_absent" }]);
      assert.deepEqual([s.main.writes(), await s.main.snapshot("c1")], [0, null]);
      s.dispose();
    },
  },
  {
    row: "3",
    title: "a write that lands and then fails: main answers failed, and the backend's get reads the landed record",
    async run(f) {
      const s = await e2eSession(f);
      s.main.failAfterWrite("c1");
      assert.deepEqual(await s.backend.put("c1", SECRET, META), { id: "gnome_libsecret", protection: "os_protected" });
      assert.deepEqual(s.events, [{ event: "secrets.put_landed_late" }]);
      assert.equal((await s.backend.get("c1"))?.secret, SECRET);
      s.dispose();
    },
  },
  {
    row: "4",
    title: "a put whose metadata is not where main would write is refused through the backend, and no record exists",
    async run(f) {
      const s = await e2eSession(f);
      for (const meta of [{ ...META, backend: "kwallet6" as const }, { ...META, protection: "none" as const }]) await assert.rejects(s.backend.put("c1", SECRET, meta), (e) => reason(e) === "refused", JSON.stringify(meta));
      assert.deepEqual([s.main.writes(), await s.main.snapshot("c1")], [0, null]);
      s.dispose();
    },
  },
  {
    row: "5",
    title: "a hung get fails within its budget while another name stays usable",
    async run(f) {
      const s = await e2eSession(f);
      for (const n of ["c1", "c2"]) await s.backend.put(n, SECRET, META);
      const h = s.main.hold("cipher", "c1");
      const t0 = Date.now();
      const hung = s.backend.get("c1");
      hung.catch(() => undefined);
      await h.started;
      assert.equal((await s.backend.get("c2"))?.secret, SECRET, "another name is served while one slot is held");
      await assert.rejects(hung, (e) => reason(e) === "failed", "main's own failed answer, not the daemon's timeout");
      assert.ok(Date.now() - t0 < DAEMON_MS, "answered at main's budget, before the daemon's");
      h.release();
      s.dispose();
    },
  },
  {
    row: "6",
    title: "a v10 record reaches the daemon as protection none (the vault then refuses its reveal)",
    async run(f) {
      const s = await e2eSession(f);
      await s.main.placeWeak("c1", SECRET, META);
      assert.equal((await s.backend.get("c1"))?.meta.protection, "none");
      assert.equal((await s.backend.meta("c1"))?.protection, "none");
      s.dispose();
    },
  },
];
