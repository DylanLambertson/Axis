// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-8: the renderer's daemon data under races (renderer/data/useDaemon.ts, `driveDaemonData`): a load that settles after
// a status change never publishes, no rows cross a connection, and nothing is asked after the driver is disposed. Driven
// with the fake daemon and real latency; every published value is recorded with the client's status at that moment. The
// tests wait on conditions (a call sent, a value published), never on a fixed time alone, so a loaded host only slows them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { isUsable, type AxisDaemonStatus } from "@axis/shell-core";
import { AxisFakeDaemonClient, DEMO_SCENARIO } from "@axis/shell-core/testing";
import { driveDaemonData, type IDaemonData } from "../renderer/data/useDaemon.js";

let epoch = 1;
const scenario = { ...DEMO_SCENARIO, "axis.projects/1 list": () => ({ projects: [{ id: "proj-billing", name: `billing-epoch-${epoch}`, trusted: true }] }) };

interface Seen {
  readonly at: number;
  readonly data: IDaemonData;
  readonly client: AxisDaemonStatus;
}

function drive(latencyMs: number, pollMs = 60_000) {
  const fake = new AxisFakeDaemonClient(scenario, { latencyMs });
  const seen: Seen[] = [];
  const stop = driveDaemonData(fake, (data) => seen.push({ at: performance.now(), data, client: fake.status }), pollMs);
  return { fake, seen, stop, end: () => (stop(), fake.dispose()) };
}

/** Waits until `ok()` holds, failing after `ms` (a bound for a stuck driver, not a timing assumption). */
async function until(ok: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!ok()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(2);
  }
}

/** Runs `body` with a driver and always disposes it, so a failed assertion never leaves a poll running. */
async function withDriver(latencyMs: number, pollMs: number, body: (d: ReturnType<typeof drive>) => Promise<void>): Promise<void> {
  const d = drive(latencyMs, pollMs);
  try {
    await body(d);
  } finally {
    d.end();
  }
}
const after = (seen: readonly Seen[], at: number) => seen.filter((s) => s.at >= at);
const SETTLE_MS = 60; // longer than a cancelled load takes to settle, so a late publish would have happened
const names = (d: IDaemonData) => d.snapshot?.projects.map((p) => p.name) ?? [];

const T = { timeout: 30_000 };

test("down during the first load: the late reply never puts a usable status back while the client is down", T, () =>
  withDriver(15, 60_000, async ({ fake, seen }) => {
    epoch = 1;
    await until(() => fake.calls.length >= 1, "the first call");
    assert.equal(seen.length, 0, "the first load is still in flight");
    fake.setStatus({ kind: "down" });
    const downAt = performance.now();
    await until(() => after(seen, downAt).some((s) => s.data.snapshot !== undefined), "the down read");
    await sleep(SETTLE_MS);
    assert.deepEqual(after(seen, downAt).filter((s) => isUsable(s.data.status)), []);
    assert.equal(seen.at(-1)!.data.status.kind, "down");
  }));

test("down during a later poll, rows already shown: the old rows never come back under a usable status", T, () =>
  withDriver(10, 30, async ({ fake, seen }) => {
    epoch = 1;
    await until(() => names(seen.at(-1)?.data ?? { status: { kind: "down" }, snapshot: undefined }).length > 0, "the first rows");
    const firstLoad = fake.calls.length;
    await until(() => fake.calls.length > firstLoad, "the second poll's first call");
    fake.setStatus({ kind: "down" });
    const downAt = performance.now();
    await until(() => after(seen, downAt).some((s) => s.data.snapshot !== undefined), "the down read");
    await sleep(SETTLE_MS);
    assert.deepEqual(after(seen, downAt).filter((s) => isUsable(s.data.status) || names(s.data).length > 0), []);
  }));

test("ready, down, ready during one poll: a fresh home after the reconnect holds only rows read after it", T, () =>
  withDriver(15, 60_000, async ({ fake, seen }) => {
    epoch = 1;
    await until(() => fake.calls.length >= 1, "the first call");
    fake.setStatus({ kind: "down" });
    epoch = 2;
    fake.setStatus({ kind: "ready" });
    const reconnectAt = performance.now();
    await until(() => after(seen, reconnectAt).some((s) => s.data.snapshot !== undefined && s.data.snapshot.staleError === undefined), "a fresh read of the new connection");
    await sleep(SETTLE_MS);
    for (const s of after(seen, reconnectAt).filter((x) => x.data.snapshot !== undefined)) assert.deepEqual(names(s.data), ["billing-epoch-2"]);
  }));

test("a reconnect whose first read fails does not bring back the previous connection's rows, stale or not", T, () =>
  withDriver(2, 60_000, async ({ fake, seen }) => {
    epoch = 1;
    await until(() => names(seen.at(-1)?.data ?? { status: { kind: "down" }, snapshot: undefined }).includes("billing-epoch-1"), "the first rows");
    fake.setStatus({ kind: "down" });
    epoch = 2;
    fake.setFailure("axis.projects/1 list", "E_TIMEOUT");
    fake.setStatus({ kind: "ready" });
    const at = performance.now();
    await until(() => after(seen, at).some((s) => s.data.snapshot?.staleError === "E_TIMEOUT"), "the failed read");
    const last = seen.at(-1)!.data;
    assert.equal(last.snapshot?.staleError, "E_TIMEOUT");
    assert.deepEqual(names(last), []);
  }));

test("disposing during a load publishes nothing afterwards and asks the daemon nothing more", T, async () => {
  epoch = 1;
  const { fake, seen, stop } = drive(10);
  try {
    await until(() => fake.calls.length >= 1, "the first call");
    const published = seen.length;
    stop();
    const calls = fake.calls.length;
    await sleep(SETTLE_MS * 3);
    assert.equal(seen.length, published, "nothing published after dispose");
    assert.equal(fake.calls.length, calls, "no call after dispose");
  } finally {
    stop();
    fake.dispose();
  }
});

test("a status change cancels the old generation's load: it asks nothing more, only the new load reads", T, async () => {
  epoch = 1;
  let perLoad = 0;
  await withDriver(0, 60_000, async ({ fake, seen }) => {
    await until(() => seen.some((s) => s.data.snapshot !== undefined), "one whole load");
    perLoad = fake.calls.length;
  });
  assert.ok(perLoad >= 6, `${perLoad} calls in one load`);
  await withDriver(15, 60_000, async ({ fake, seen }) => {
    await until(() => fake.calls.length >= 2, "the second call of the first load");
    fake.setStatus({ kind: "ready" });
    const atChange = fake.calls.length;
    const at = performance.now();
    await until(() => after(seen, at).some((s) => s.data.snapshot !== undefined), "the new load");
    const used = fake.calls.length - atChange;
    assert.equal(used, perLoad, `the calls after the change are one new load (${perLoad}), not the rest of the old one too (${used})`);
  });
});

test("a status change publishes the new status at once with no snapshot", T, () =>
  withDriver(2, 60_000, async ({ fake, seen }) => {
    epoch = 1;
    await until(() => seen.some((s) => s.data.snapshot !== undefined), "the first read");
    fake.setStatus({ kind: "degraded" } as AxisDaemonStatus);
    const now = seen.at(-1)!;
    assert.equal(now.data.status.kind, "degraded");
    assert.equal(now.data.snapshot, undefined);
  }));

test("a load that throws publishes nothing and the polling goes on", T, async () => {
  epoch = 1;
  const fake = new AxisFakeDaemonClient(scenario, { latencyMs: 0 });
  const seen: Seen[] = [];
  let loads = 0;
  const stop = driveDaemonData(fake, (data) => seen.push({ at: performance.now(), data, client: fake.status }), 20, () => ({
    load: async () => {
      if (++loads === 1) throw new Error("loader broke");
      return { ...(await import("@axis/shell-core")).emptySnapshot(), origin: "daemon" as const };
    },
  }));
  try {
    await until(() => seen.some((s) => s.data.snapshot !== undefined), "a read after the failed one");
    assert.ok(loads >= 2, "polling continued after the throw");
  } finally {
    stop();
    fake.dispose();
  }
});

test("reload reads again now, and a reload during a load reads again right after it", T, async () => {
  epoch = 1;
  const fake = new AxisFakeDaemonClient(scenario, { latencyMs: 5 });
  const seen: Seen[] = [];
  const driver = driveDaemonData(fake, (data) => seen.push({ at: performance.now(), data, client: fake.status }), 60_000);
  try {
    await until(() => seen.some((s) => s.data.snapshot !== undefined), "the first read");
    epoch = 2;
    driver.reload();
    await until(() => names(seen.at(-1)!.data).includes("billing-epoch-2"), "the reloaded read");
    const count = seen.length;
    epoch = 3;
    const calls = fake.calls.length;
    driver.reload();
    // The fake computes a reply when it answers, so wait for the load's second call: its projects answer is already made.
    await until(() => fake.calls.length >= calls + 2, "the reload's load past its projects read");
    epoch = 4; // only a further read can see this
    driver.reload(); // during the load: one more read right after it
    await until(() => names(seen.at(-1)?.data ?? { status: { kind: "down" }, snapshot: undefined }).includes("billing-epoch-4"), "the read after the load in flight");
    await sleep(SETTLE_MS);
    assert.ok(seen.length - count <= 2, `${seen.length - count} reads for two reloads`);
  } finally {
    driver();
    fake.dispose();
  }
});

test("a reload after dispose reads nothing", T, async () => {
  epoch = 1;
  const fake = new AxisFakeDaemonClient(scenario, { latencyMs: 0 });
  const driver = driveDaemonData(fake, () => {}, 60_000);
  await until(() => fake.calls.length > 0, "the first read");
  await sleep(SETTLE_MS);
  driver();
  const calls = fake.calls.length;
  driver.reload();
  await sleep(SETTLE_MS);
  assert.equal(fake.calls.length, calls);
  fake.dispose();
});
