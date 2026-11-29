// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-3b (terminal-data-broker.md sections 4.3 and 5): the pty process's name budget at its edges. The budget is an integer, clamped
// to what one `conns` report can list; at a full budget retirement still holds (a closed name and an unseen name both void a late
// grant, so it cannot take the terminal from its live viewer); a disposed service serves nothing; and dropping one viewer's name
// leaves the viewer that holds the latest grant working.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { connReply, createPtyProcessPort, createPtyService, MAX_REPORTED_CONNS } from "../src/index.js";
import { channelPair, counterRandom, FakeChild, FakeProcs, ManualClock, settle } from "../testing/helpers.js";
import { SPEC } from "../testing/rig.js";

const reports = (sent: unknown[]): unknown[] => sent.filter((m) => connReply.safeParse(m).success);

/** The real service and client over an in-memory control channel, with a small name budget. */
function wired(t: TestContext, maxConnNames: number) {
  const pair = channelPair();
  const procs = new FakeProcs();
  const children: FakeChild[] = [];
  let pid = 100;
  const service = createPtyService({
    spawn: () => {
      const c = new FakeChild(++pid);
      procs.live.add(c.pid);
      children.push(c);
      return c;
    },
    ops: procs,
    randomBytes: counterRandom(),
    maxConnNames,
  });
  service.serveControl(pair.b);
  const port = createPtyProcessPort({ channel: pair.a, ops: procs, clock: new ManualClock(), leaderPresent: () => false });
  t.after(() => (port.dispose(), service.dispose()));
  return { pair, service, port, children };
}

/** Serves `conn`, grants it the terminal and attaches: the live viewer. */
async function viewer(r: ReturnType<typeof wired>, term: string, conn: string) {
  const v = channelPair();
  r.service.serveData(v.b, conn);
  r.port.grantTerminal(term, conn);
  await settle();
  v.a.send({ t: "attach", term });
  await settle();
  assert.ok(v.sent.b.some((m) => (m as { t?: string }).t === "attached"), `baseline: ${conn} attached`);
  return v;
}

test("the budget is clamped to one conns report: the 65537th name is refused exhausted and conns lists every open channel", () => {
  const svc = createPtyService({ spawn: () => new FakeChild(101), ops: new FakeProcs(), randomBytes: counterRandom(), maxConnNames: MAX_REPORTED_CONNS + 5 });
  const c0 = channelPair();
  svc.serveControl(c0.b);
  for (let i = 0; i < MAX_REPORTED_CONNS; i++) svc.serveData(channelPair().b, `n${i}`);
  svc.serveData(channelPair().b, "one-more");
  assert.deepEqual(c0.sent.b.at(-1), { t: "conn-refused", conn: "one-more", code: "exhausted" });
  const control = channelPair();
  svc.serveControl(control.b);
  const first = control.sent.b[0] as { t: string; live: string[] };
  assert.equal(first.t, "conns");
  assert.equal(first.live.length, MAX_REPORTED_CONNS);
  assert.equal(connReply.safeParse(first).success, true, "the report parses at the client");
  svc.dispose();
});

test("the budget must be a non-negative integer: NaN, a fraction, a negative or an infinite budget is refused; 0 serves nothing", () => {
  for (const bad of [Number.NaN, 1.5, -1, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createPtyService({ spawn: () => new FakeChild(101), ops: new FakeProcs(), maxConnNames: bad }), RangeError, String(bad));
  }
  const svc = createPtyService({ spawn: () => new FakeChild(101), ops: new FakeProcs(), maxConnNames: 0 });
  const control = channelPair();
  svc.serveControl(control.b);
  svc.serveData(channelPair().b, "a");
  assert.deepEqual(reports(control.sent.b), [{ t: "conns", live: [] }, { t: "conn-refused", conn: "a", code: "exhausted" }]);
  svc.dispose();
});

test("at a full budget, a served channel that closes on its own is still retired: a late grant does not take the terminal", async (t) => {
  const r = wired(t, 2);
  const h = await r.port.spawn(SPEC);
  const child = r.children[0] as FakeChild;
  const shut = channelPair();
  const live = await viewer(r, h.terminalId, "live");
  r.service.serveData(shut.b, "shut"); // the budget (2) is now full
  await settle();
  shut.a.close(); // closes on its own; a grant for it is still in flight
  await settle();
  r.port.grantTerminal(h.terminalId, "shut");
  await settle();
  live.a.send({ t: "write", term: h.terminalId, data: "mine" });
  await settle();
  assert.deepEqual(child.written, ["mine"]);
});

test("at a full budget, a grant for an unseen name (refused exhausted if it ever arrives) does not take the terminal", async (t) => {
  const r = wired(t, 1);
  const h = await r.port.spawn(SPEC);
  const child = r.children[0] as FakeChild;
  const live = await viewer(r, h.terminalId, "live");
  r.port.grantTerminal(h.terminalId, "unseen");
  await settle();
  live.a.send({ t: "write", term: h.terminalId, data: "mine" });
  await settle();
  assert.deepEqual(child.written, ["mine"]);
});

test("at a full budget, a spent name is refused by what it is (reused or retired) before the budget (exhausted)", async () => {
  const svc = createPtyService({ spawn: () => new FakeChild(101), ops: new FakeProcs(), randomBytes: counterRandom(), maxConnNames: 2 });
  const control = channelPair();
  svc.serveControl(control.b);
  svc.serveData(channelPair().b, "a");
  control.a.send({ t: "drop-conn", conn: "r" });
  await settle(); // full: a (served) and r (retired)
  svc.serveData(channelPair().b, "a");
  svc.serveData(channelPair().b, "r");
  svc.serveData(channelPair().b, "new");
  assert.deepEqual(reports(control.sent.b).slice(-3), [
    { t: "conn-refused", conn: "a", code: "reused" },
    { t: "conn-refused", conn: "r", code: "retired" },
    { t: "conn-refused", conn: "new", code: "exhausted" },
  ]);
  svc.dispose();
});

test("a disposed service serves no data port: it is closed at once and nothing is reported", async () => {
  const svc = createPtyService({ spawn: () => new FakeChild(101), ops: new FakeProcs(), randomBytes: counterRandom() });
  const control = channelPair();
  svc.serveControl(control.b);
  svc.dispose();
  const late = channelPair();
  svc.serveData(late.b, "late");
  await settle();
  assert.throws(() => late.a.send({}), /closed/, "the port is closed");
  assert.ok(!reports(control.sent.b).some((m) => (m as { conn?: string }).conn === "late"));
});

test("ownership: the latest grant owns the terminal; dropping the earlier viewer's name leaves the new viewer working", async (t) => {
  const r = wired(t, 16);
  const h = await r.port.spawn(SPEC);
  const child = r.children[0] as FakeChild;
  const a = await viewer(r, h.terminalId, "A");
  const b = await viewer(r, h.terminalId, "B");
  a.a.send({ t: "write", term: h.terminalId, data: "from A" });
  await settle();
  assert.deepEqual(child.written, [], "the earlier viewer lost the terminal to the latest grant");
  r.port.dropConn("A");
  await settle();
  b.a.send({ t: "write", term: h.terminalId, data: "from B" });
  child.emit("to B");
  await settle();
  assert.deepEqual(child.written, ["from B"]);
  assert.ok(b.sent.b.some((m) => (m as { t?: string }).t === "data"), "B still receives output");
});
