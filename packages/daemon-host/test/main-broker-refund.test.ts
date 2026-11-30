// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b: a connect that passed every check and found no host yet (`not_ready`) gives its rate token back, from a bounded
// free-refusal bucket per window (20, then 1 a second). Earlier refusals, a stop and a success still spend; the order of the
// checks is unchanged; a refund never lifts the bucket past its burst; a hostile loop is bounded in main's work.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { ConnectBroker, type ConnectBrokerOptions, type ConnectSender } from "../src/main/connect-broker.js";

const WB = "vscode-file://vscode-app/opt/axis/resources/app/out/vs/code/electron-browser/workbench/workbench.html";
const good: ConnectSender = { codeWindowId: 3, frameUrl: WB, isMainFrame: true, destroyed: false };

function rig(over: Partial<ConnectBrokerOptions<{ closed: boolean }>> = {}) {
  let now = 0;
  let channels = 0;
  let host: "none" | "up" | "stopped" = "none";
  const broker = new ConnectBroker<{ closed: boolean }>({
    supervisor: { connect: () => host === "up", state: () => (host === "stopped" ? "failed" : "running"), failure: () => "crash_loop" },
    createChannel: () => (channels++, { daemonEnd: { closed: false }, rendererEnd: { closed: false } }),
    closePort: (p) => void (p.closed = true),
    randomBytes: (n) => randomBytes(n),
    workbenchUrls: [WB],
    now: () => now,
    ...over,
  });
  return { broker, tick: (ms: number) => void (now += ms), set: (h: typeof host) => void (host = h), channels: () => channels };
}
const reason = (o: { ok: boolean; reason?: string }) => (o.ok ? "ok" : o.reason);

test("not_ready while the daemon starts gives the token back: the page's start-up retries leave the burst for the real connect", () => {
  const { broker, set } = rig();
  for (let i = 0; i < 12; i++) assert.equal(reason(broker.connectApp(1, 1, `n${i}`)), "not_ready", `attempt ${i}`);
  set("up");
  for (let i = 0; i < 5; i++) assert.equal(reason(broker.connectApp(1, 1, `u${i}`)), "ok", "the whole burst is still there");
  assert.equal(reason(broker.connectApp(1, 1, "u5")), "rate_limited", "a success spends");
  // The Code OSS path refunds the same way, after its own sender checks.
  const other = rig();
  for (let i = 0; i < 8; i++) assert.equal(reason(other.broker.connect(good, `n${i}`)), "not_ready");
  other.set("up");
  assert.equal(reason(other.broker.connect(good, "u")), "ok");
});

test("a stop, an earlier refusal and a success still spend; the check order is unchanged", () => {
  const stopped = rig();
  stopped.set("stopped");
  const reasons = Array.from({ length: 6 }, (_, i) => reason(stopped.broker.connectApp(1, 1, `s${i}`)));
  assert.deepEqual(reasons, ["stopped_crash_loop", "stopped_crash_loop", "stopped_crash_loop", "stopped_crash_loop", "stopped_crash_loop", "rate_limited"], "a stop is not refunded");
  // A failing sender while the host is not ready: refused for the sender, before the limit, with nothing taken or given back.
  const s = rig();
  for (let i = 0; i < 10; i++) assert.equal(reason(s.broker.connect({ ...good, isMainFrame: false }, `x${i}`)), "not_main_frame");
  for (let i = 0; i < 10; i++) assert.equal(reason(s.broker.connect(good, "bad nonce!")), "bad_nonce");
  for (let i = 0; i < 10; i++) assert.equal(reason(s.broker.connectApp(-1, 1, `y${i}`)), "not_code_window");
  assert.equal(s.channels(), 0, "no channel was made for a refused sender");
  // A refused sender gives nothing back either: a window that spent its burst stays limited however many bad senders follow.
  const spent = rig();
  spent.set("up");
  for (let i = 0; i < 5; i++) assert.equal(reason(spent.broker.connect(good, `g${i}`)), "ok");
  for (let i = 0; i < 10; i++) assert.equal(reason(spent.broker.connect({ ...good, isMainFrame: false }, `z${i}`)), "not_main_frame");
  spent.set("none");
  assert.equal(reason(spent.broker.connect(good, "after")), "rate_limited", "no refund from the refused senders");
  // The limit still comes first once the bucket is empty: no refund can be reached past it.
  const limited = rig({ freeBurst: 1, freeRefillPerSecond: 1 });
  limited.set("up");
  for (let i = 0; i < 5; i++) assert.equal(reason(limited.broker.connectApp(1, 1, `a${i}`)), "ok");
  limited.set("none");
  assert.equal(reason(limited.broker.connectApp(1, 1, "b")), "rate_limited", "rate_limited before not_ready: nothing refunded");
  assert.equal(limited.channels(), 5);
  // A rate_limited refusal gives nothing back: with the host up, the next attempt is still limited (the app path and Code OSS's).
  limited.set("up");
  assert.equal(reason(limited.broker.connectApp(1, 1, "c")), "rate_limited", "no refund from a rate_limited refusal");
  const oss = rig();
  oss.set("up");
  for (let i = 0; i < 5; i++) assert.equal(reason(oss.broker.connect(good, `o${i}`)), "ok");
  assert.equal(reason(oss.broker.connect(good, "o5")), "rate_limited");
  assert.equal(reason(oss.broker.connect(good, "o6")), "rate_limited", "still limited after a rate_limited");
});

test("a refund never lifts the bucket past its burst", () => {
  const { broker, set } = rig({ burst: 2 });
  for (let i = 0; i < 10; i++) assert.equal(reason(broker.connectApp(1, 1, `n${i}`)), "not_ready"); // ten refunds, each at a full bucket
  set("up");
  assert.deepEqual([0, 1, 2].map((i) => reason(broker.connectApp(1, 1, `u${i}`))), ["ok", "ok", "rate_limited"], "still a burst of 2");
});

test("the free path is bounded: 20 refunds, then 1 a second; past it a not_ready spends and rate_limited applies", () => {
  const { broker, tick, channels } = rig();
  const seen: string[] = [];
  for (let i = 0; i < 26; i++) seen.push(reason(broker.connectApp(1, 1, `n${i}`))!);
  assert.deepEqual(seen.slice(0, 20), Array(20).fill("not_ready"), "20 free");
  assert.deepEqual(seen.slice(20), ["not_ready", "not_ready", "not_ready", "not_ready", "not_ready", "rate_limited"], "then the burst of 5 is spent");
  tick(1000);
  assert.equal(reason(broker.connectApp(1, 1, "later")), "rate_limited", "one second refills a sixth of a rate token: still limited");
  tick(6000);
  assert.equal(reason(broker.connectApp(1, 1, "later2")), "not_ready", "a rate token back after 6 s");
  assert.equal(channels(), 26, "main's work: one channel per admitted attempt only");
});

test("a hostile loop: 10,000 attempts over ten simulated minutes cost main a bounded number of channels", () => {
  const { broker, tick, channels } = rig();
  let admitted = 0;
  for (let i = 0; i < 10_000; i++) {
    if (reason(broker.connectApp(1, 1, `h${i}`)) !== "rate_limited") admitted++;
    tick(60);
  }
  // 600 s: the free bucket gives 20 + 600; the rate bucket 5 + 100. Nothing past that.
  assert.ok(admitted <= 20 + 600 + 5 + 100, `${admitted} admitted`);
  assert.equal(channels(), admitted);
  assert.ok(admitted < 10_000 / 10, "most of the flood is refused before any work");
});

test("the free bucket never holds more than 20, however long the window was idle; it refills in fractions; a clock going back gives nothing", () => {
  const idle = rig();
  idle.broker.connectApp(1, 1, "first"); // the window's buckets exist
  idle.tick(3_600_000); // an hour idle
  let free = 0;
  while (reason(idle.broker.connectApp(1, 1, `f${free}`)) === "not_ready") free++;
  assert.equal(free, 25, "20 free refunds (the first attempt's refund came back in the hour) and the burst of 5, never 3,600");
  // Retries faster than one a second still refill the free bucket in fractions.
  const quick = rig({ freeBurst: 1, freeRefillPerSecond: 1 });
  assert.equal(reason(quick.broker.connectApp(1, 1, "q0")), "not_ready"); // uses the one free refund
  const seen: string[] = [];
  for (let i = 0; i < 10; i++) {
    quick.tick(250);
    seen.push(reason(quick.broker.connectApp(1, 1, `q${i + 1}`))!);
  }
  assert.ok(seen.filter((s) => s === "not_ready").length >= 3, `fractions add up: ${seen}`);
  // A clock that goes back adds nothing to either bucket.
  let now = 10_000;
  const back = rig({ now: () => now, freeBurst: 1 });
  back.set("up");
  for (let i = 0; i < 5; i++) assert.equal(reason(back.broker.connectApp(1, 1, `b${i}`)), "ok");
  now = 0;
  assert.equal(reason(back.broker.connectApp(1, 1, "b5")), "rate_limited", "no tokens from a clock going back");
  now = 5_000;
  assert.equal(reason(back.broker.connectApp(1, 1, "b6")), "rate_limited", "nor on its way forward again before the last time seen");
});

test("the bucket table drops only windows whose both buckets are full (256 windows)", () => {
  const { broker, tick, set } = rig();
  for (let w = 0; w < 256; w++) broker.connectApp(w, 1, `w${w}`); // 256 windows, each with a refunded (free bucket spent by one)
  assert.equal(reason(broker.connectApp(999, 1, "new")), "rate_limited", "no window can be dropped yet: each one's free bucket is not full");
  tick(1000); // one second: every free bucket refills its one
  assert.equal(reason(broker.connectApp(999, 1, "new2")), "not_ready", "now a full window is dropped for the new one");
  set("up");
});
