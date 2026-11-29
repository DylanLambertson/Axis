// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The conformance list of main's secret store (PV-N0c-2, docs/design/secret-broker-main.md §4) against FakeSecretsMain, the
// model the daemon side is tested against: both harnesses, raw and end to end. apps/desktop runs the same list against the real
// store (test/secrets-conformance.test.ts there); a scenario the model cannot express is skipped here with its reason.
import { test } from "node:test";
import type { SecretMeta } from "../src/control/secrets-messages.js";
import { END_TO_END_SCENARIOS, RAW_SCENARIOS, type HeldStep, type Hold, type MainFactory } from "../testing/secrets-conformance.js";
import { FakeSecretsMain, type SecretsOp } from "../testing/secrets-main.js";

const fakeFactory: MainFactory = {
  label: "fake",
  real: false,
  async create({ timers, slowMs, fastMs, holdReady }) {
    const main = new FakeSecretsMain({ timers, budgetMs: { put: slowMs, get: slowMs, info: fastMs, meta: fastMs, remove: fastMs, list: fastMs } });
    const releaseReady = holdReady === true ? main.holdReadiness() : () => undefined;
    const holds: Array<{ step: HeldStep; name: string; start: () => void; gate: Promise<void> }> = [];
    // The model has one work step: a held write holds a put's work; a held cipher step holds a put's or a get's.
    main.workGate = (op: SecretsOp, name) => {
      const i = holds.findIndex((h) => h.name === name && (op === "put" || (h.step === "cipher" && op === "get")));
      if (i < 0) return undefined;
      const [h] = holds.splice(i, 1);
      h!.start();
      return h!.gate;
    };
    const failAfter = new Set<string>();
    main.rawAnswer = (m) => {
      const name = m["name"] as string;
      if (m.type !== "secrets.put" || !failAfter.delete(name)) return undefined;
      return { type: "secrets.result", requestId: m.requestId, ok: false, error: "failed" }; // the write already happened
    };
    const weak = new Set<string>();
    main.readProtection = (name) => (weak.has(name) ? "none" : undefined);
    let writes = 0;
    const set = main.entries.set.bind(main.entries);
    main.entries.set = (k, v) => ((writes += 1), set(k, v));
    return {
      handle: (m, reply) => main.handle(m as never, reply),
      hold(step, name): Hold {
        let started = false;
        let markStarted: () => void = () => undefined;
        let release: () => void = () => undefined;
        const startedP = new Promise<void>((r) => (markStarted = r));
        const gate = new Promise<void>((r) => (release = r));
        holds.push({ step, name, gate, start: () => ((started = true), markStarted()) });
        return { started: startedP, isStarted: () => started, release };
      },
      snapshot: async (name) => {
        const e = main.entries.get(name);
        return e === undefined ? null : JSON.stringify(e);
      },
      writes: () => writes,
      placeWeak: async (name, secret, meta: SecretMeta) => {
        set(name, { secret, meta: { ...meta } });
        weak.add(name);
      },
      failAfterWrite: (name) => void failAfter.add(name),
      releaseReady,
      quiet: () => true, // the model does no I/O: its promise chains settle within the harness's ticks
    };
  },
};

for (const s of RAW_SCENARIOS) test(`raw ${s.row}: ${s.title}`, { skip: s.realOnly ?? false, timeout: 20_000 }, () => s.run(fakeFactory));
for (const s of END_TO_END_SCENARIOS) test(`end to end ${s.row}: ${s.title}`, { skip: s.realOnly ?? false, timeout: 20_000 }, () => s.run(fakeFactory));
