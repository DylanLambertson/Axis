// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-8: the renderer's daemon data under races (renderer/data/useDaemon.ts, `driveDaemonData`): a load that settles after
// a status change never publishes, no rows cross a connection, and nothing is asked after the driver is disposed. Driven
// with the fake daemon and real latency; every published value is recorded with the client's status at that moment.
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
const names = (d: IDaemonData) => d.snapshot?.projects.map((p) => p.name) ?? [];

test("down during the first load: the late reply never puts a usable status back while the client is down", async () => {
  epoch = 1;
  const { fake, seen, end } = drive(15);
  await sleep(40);
  fake.setStatus({ kind: "down" });
  const downAt = performance.now();
  await sleep(400);
  end();
  assert.ok(seen.some((s) => s.at >= downAt), "something was published after the change");
  assert.deepEqual(seen.filter((s) => s.at >= downAt && isUsable(s.data.status)), []);
  assert.equal(seen.at(-1)!.data.status.kind, "down");
});

test("down during a later poll, rows already shown: the old rows never come back under a usable status", async () => {
  epoch = 1;
  const { fake, seen, end } = drive(10, 50);
  while (seen.length < 1) await sleep(5);
  await sleep(70);
  fake.setStatus({ kind: "down" });
  const downAt = performance.now();
  await sleep(250);
  end();
  assert.deepEqual(seen.filter((s) => s.at >= downAt && (isUsable(s.data.status) || names(s.data).length > 0)), []);
});

test("ready, down, ready during one poll: a fresh home after the reconnect holds only rows read after it", async () => {
  epoch = 1;
  const { fake, seen, end } = drive(15);
  await sleep(20);
  fake.setStatus({ kind: "down" });
  epoch = 2;
  fake.setStatus({ kind: "ready" });
  const reconnectAt = performance.now();
  await sleep(400);
  end();
  const shown = seen.filter((s) => s.at >= reconnectAt && s.data.snapshot !== undefined);
  assert.ok(shown.length > 0, "the new connection was read");
  for (const s of shown) assert.deepEqual(names(s.data), ["billing-epoch-2"]);
  assert.equal(seen.at(-1)!.data.snapshot?.staleError, undefined);
});

test("a reconnect whose first read fails does not bring back the previous connection's rows, stale or not", async () => {
  epoch = 1;
  const { fake, seen, end } = drive(2);
  await sleep(150);
  assert.deepEqual(names(seen.at(-1)!.data), ["billing-epoch-1"]);
  fake.setStatus({ kind: "down" });
  epoch = 2;
  fake.setFailure("axis.projects/1 list", "E_TIMEOUT");
  fake.setStatus({ kind: "ready" });
  await sleep(150);
  end();
  const last = seen.at(-1)!.data;
  assert.equal(last.snapshot?.staleError, "E_TIMEOUT");
  assert.deepEqual(names(last), []);
});

test("disposing during a load publishes nothing afterwards and asks the daemon nothing more", async () => {
  epoch = 1;
  const { fake, seen, stop } = drive(10);
  await sleep(15);
  const published = seen.length;
  stop();
  const calls = fake.calls.length;
  await sleep(300);
  assert.equal(seen.length, published, "nothing published after dispose");
  assert.equal(fake.calls.length, calls, "no call after dispose");
  fake.dispose();
});

test("a status change cancels the old generation's load: it asks nothing more, only the new load reads", async () => {
  epoch = 1;
  const whole = drive(0);
  while (whole.seen.length < 1) await sleep(2);
  const perLoad = whole.fake.calls.length;
  whole.end();
  assert.ok(perLoad >= 6, `${perLoad} calls in one load`);
  const { fake, seen, end } = drive(15);
  await sleep(20); // the second call of the first load is in flight
  fake.setStatus({ kind: "ready" });
  const atChange = fake.calls.length;
  const published = seen.length;
  while (seen.length === published || seen.at(-1)!.data.snapshot === undefined) await sleep(5);
  const used = fake.calls.length - atChange;
  end();
  assert.equal(used, perLoad, `the calls after the change are one new load (${perLoad}), not the rest of the old one too (${used})`);
});

test("a status change publishes the new status at once with no snapshot", async () => {
  epoch = 1;
  const { fake, seen, end } = drive(2);
  await sleep(100);
  fake.setStatus({ kind: "degraded" } as AxisDaemonStatus);
  const now = seen.at(-1)!;
  assert.equal(now.data.status.kind, "degraded");
  assert.equal(now.data.snapshot, undefined);
  end();
});
