// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-3b (terminal-data-broker.md section 5): retirement is monotonic in the pty process. `drop-conn` retires a name whether or not
// its port has arrived: a later `pty-data` under it is refused, a later grant naming it is ignored, and its served channel is closed.
// The daemon's control channel and main's hand-over arrive on independent channels, so the drop can come first. Every
// hand-over is answered on the control channel (`conn-served` or `conn-refused`), a served channel that closes on its own is reported
// (`conn-closed`), and a new control channel first hears the open channels' names (`conns`). The late hand-over tests use a real
// Node MessagePort for the data channel and send the control `grant` directly, so no daemon-side check can mask the schedule.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { adaptMessagePort, connReply, controlRequest, createPtyService, dataRequest } from "../src/index.js";
import { channelPair, counterRandom, FakeChild, FakeProcs, settle } from "../testing/helpers.js";
import { nodePair, nodeShaped } from "../testing/ports.js";
import { rig, SPEC } from "../testing/rig.js";

const reports = (sent: unknown[]): unknown[] => sent.filter((m) => connReply.safeParse(m).success);

/** A real Node port pair: `peer` is the renderer's end; the service is handed the other as a `pty-data` channel. */
function realData(t: TestContext) {
  const { a: peer, b: mine } = nodePair();
  t.after(() => peer.close()); // a failing assertion must not leave a live port holding the file open
  const got: unknown[] = [];
  let closed = false;
  peer.on("message", (m) => void got.push(m));
  peer.on("close", () => void (closed = true));
  return { peer, channel: adaptMessagePort(nodeShaped(mine), { shape: "node" }), got, closed: () => closed };
}

async function lateHandover(t: TestContext, order: "grant-drop" | "drop-grant") {
  const r = rig();
  t.after(() => (r.port.dispose(), r.service.dispose()));
  const h = await r.port.spawn(SPEC);
  const child = r.children[0] as FakeChild;
  const send = (m: unknown): void => void r.pair.a.send(m); // the daemon's control channel, raw
  if (order === "grant-drop") {
    send({ t: "grant", term: h.terminalId, conn: "c_late" });
    send({ t: "drop-conn", conn: "c_late" });
  } else {
    send({ t: "drop-conn", conn: "c_late" });
    send({ t: "grant", term: h.terminalId, conn: "c_late" });
  }
  await settle();
  const d = realData(t);
  r.service.serveData(d.channel, "c_late"); // main's delayed pty-data, after the drop
  d.peer.postMessage({ t: "attach", term: h.terminalId });
  d.peer.postMessage({ t: "write", term: h.terminalId, data: "after the drop" });
  child.emit("output after the drop");
  await settle(60);
  assert.deepEqual(child.written, [], `${order}: no write reaches the terminal`);
  assert.ok(!d.got.some((m) => (m as { t?: string }).t === "attached" || (m as { t?: string }).t === "data"), `${order}: no attach, no output`);
  assert.equal(d.closed(), true, `${order}: the late port is closed`);
  assert.deepEqual(reports(r.pair.sent.b).at(-1), { t: "conn-refused", conn: "c_late", code: "retired" });
  d.peer.close();
  r.port.dispose();
  r.service.dispose();
}

test("the schemas: drop-conn on the control channel only; the four reports are strict", () => {
  assert.equal(controlRequest.safeParse({ t: "drop-conn", conn: "c_1" }).success, true);
  assert.equal(controlRequest.safeParse({ t: "drop-conn", conn: "c_1", term: "x" }).success, false);
  assert.equal(controlRequest.safeParse({ t: "drop-conn", conn: "" }).success, false);
  assert.equal(dataRequest.safeParse({ t: "drop-conn", conn: "c_1" }).success, false, "never on a data channel");
  assert.equal(connReply.safeParse({ t: "conn-refused", conn: "c", code: "retired" }).success, true);
  assert.equal(connReply.safeParse({ t: "conn-refused", conn: "c", code: "other" }).success, false);
  assert.equal(connReply.safeParse({ t: "conns", live: ["a", "b"], extra: 1 }).success, false);
});

test("late hand-over: grant, then drop, then the delayed pty-data: the late port is refused, gets no attach, no output and no write", async (t) => {
  await lateHandover(t, "grant-drop");
});

test("late hand-over: drop before the grant, then the delayed pty-data: refused the same way", async (t) => {
  await lateHandover(t, "drop-grant");
});

test("success baseline: the same schedule without the drop attaches, writes and receives output", async (t) => {
  const r = rig();
  t.after(() => (r.port.dispose(), r.service.dispose()));
  const h = await r.port.spawn(SPEC);
  const child = r.children[0] as FakeChild;
  r.pair.a.send({ t: "grant", term: h.terminalId, conn: "c_ok" });
  await settle();
  const d = realData(t);
  r.service.serveData(d.channel, "c_ok");
  d.peer.postMessage({ t: "attach", term: h.terminalId });
  await settle(60);
  d.peer.postMessage({ t: "write", term: h.terminalId, data: "hi" });
  child.emit("out");
  await settle(60);
  assert.deepEqual(child.written, ["hi"]);
  assert.ok(d.got.some((m) => (m as { t?: string }).t === "data"));
  assert.deepEqual(reports(r.pair.sent.b).at(-1), { t: "conn-served", conn: "c_ok" });
  d.peer.close();
  r.port.dispose();
  r.service.dispose();
});

test("drop of a served, attached channel: it closes, its grant goes, no later write lands, and no conn-closed is sent back", async (t) => {
  const r = rig();
  t.after(() => (r.port.dispose(), r.service.dispose()));
  const h = await r.port.spawn(SPEC);
  const child = r.children[0] as FakeChild;
  const d = realData(t);
  r.service.serveData(d.channel, "c_v");
  r.port.grantTerminal(h.terminalId, "c_v");
  await settle();
  d.peer.postMessage({ t: "attach", term: h.terminalId });
  await settle(60);
  assert.ok(d.got.some((m) => (m as { t?: string }).t === "attached"));
  assert.equal(r.port.dropConn("c_v"), true);
  await settle(60);
  assert.equal(d.closed(), true, "the served channel is closed");
  d.peer.postMessage({ t: "write", term: h.terminalId, data: "late" });
  await settle(60);
  assert.deepEqual(child.written, []);
  assert.ok(!reports(r.pair.sent.b).some((m) => (m as { t: string }).t === "conn-closed"), "the daemon asked: nothing to report");
  r.port.grantTerminal(h.terminalId, "c_v"); // a stale grant after the drop
  const again = realData(t);
  r.service.serveData(again.channel, "c_v");
  await settle(60);
  assert.equal(again.closed(), true, "a retired name is never served again");
  again.peer.close();
  r.port.dispose();
  r.service.dispose();
});

test("a grant naming a retired name is ignored: the live viewer keeps the terminal (never served; served then dropped; served then closed)", async (t) => {
  const r = rig();
  t.after(() => (r.port.dispose(), r.service.dispose()));
  const h = await r.port.spawn(SPEC);
  const child = r.children[0] as FakeChild;
  const gone = realData(t);
  r.service.serveData(gone.channel, "c_gone");
  await settle(60);
  gone.peer.close(); // served, closed on its own, then dropped by the daemon
  await settle(60);
  r.port.dropConn("c_gone");
  r.port.dropConn("c_never"); // never served
  const shut = realData(t);
  r.service.serveData(shut.channel, "c_shut");
  await settle(60);
  shut.peer.close(); // served and closed on its own: no drop yet, a grant for it may still be in flight
  await settle(60);
  const live = realData(t);
  r.service.serveData(live.channel, "c_live");
  r.port.grantTerminal(h.terminalId, "c_live");
  await settle();
  live.peer.postMessage({ t: "attach", term: h.terminalId });
  await settle(60);
  assert.ok(live.got.some((m) => (m as { t?: string }).t === "attached"), "baseline: the live viewer attached");
  r.port.grantTerminal(h.terminalId, "c_never");
  r.port.grantTerminal(h.terminalId, "c_gone");
  r.port.grantTerminal(h.terminalId, "c_shut");
  await settle();
  live.peer.postMessage({ t: "write", term: h.terminalId, data: "still mine" });
  child.emit("still yours");
  await settle(60);
  assert.deepEqual(child.written, ["still mine"], "the stale grants took nothing");
  assert.ok(live.got.some((m) => (m as { t?: string }).t === "data"));
});

test("a repeated drop is harmless and never restores the name; a data channel sending drop-conn is refused unsupported and retires nothing", async () => {
  const r = rig();
  const data = channelPair();
  r.service.serveData(data.b, "c_keep");
  data.a.send({ t: "drop-conn", conn: "c_keep" });
  await settle();
  assert.deepEqual(data.sent.b.at(-1), { t: "refused", term: null, code: "unsupported" });
  assert.doesNotThrow(() => data.a.send({ t: "attach", term: "pty_none" }), "the channel is still open");
  r.pair.a.send({ t: "drop-conn", conn: "c_twice" });
  r.pair.a.send({ t: "drop-conn", conn: "c_twice" });
  await settle();
  const late = channelPair();
  r.service.serveData(late.b, "c_twice");
  await settle();
  assert.throws(() => late.a.send({}), /closed/);
  r.port.dispose();
  r.service.dispose();
});

test("every hand-over is answered: served, reused, retired and exhausted; a peer close reports conn-closed", async () => {
  const control = channelPair();
  const svc = createPtyService({ spawn: () => new FakeChild(101), ops: new FakeProcs(), randomBytes: counterRandom(), maxConnNames: 3 });
  svc.serveControl(control.b);
  const a = channelPair();
  svc.serveData(a.b, "a");
  svc.serveData(channelPair().b, "a");
  control.a.send({ t: "drop-conn", conn: "r" });
  await settle();
  svc.serveData(channelPair().b, "r");
  svc.serveData(channelPair().b, "b"); // the third name: the budget (a, r, b) is now full
  control.a.send({ t: "drop-conn", conn: "unseen" }); // full: no tombstone needed, the name can never be served anyway
  await settle();
  svc.serveData(channelPair().b, "unseen");
  a.a.close();
  await settle();
  assert.deepEqual(reports(control.sent.b), [
    { t: "conns", live: [] },
    { t: "conn-served", conn: "a" },
    { t: "conn-refused", conn: "a", code: "reused" },
    { t: "conn-refused", conn: "r", code: "retired" },
    { t: "conn-served", conn: "b" },
    { t: "conn-refused", conn: "unseen", code: "exhausted" },
    { t: "conn-closed", conn: "a" },
  ]);
  svc.dispose();
});

test("every control channel hears conns first, a fresh service's first one included (empty), and a replacement with none open", async () => {
  const svc = createPtyService({ spawn: () => new FakeChild(101), ops: new FakeProcs(), randomBytes: counterRandom() });
  const first = channelPair();
  svc.serveControl(first.b);
  await settle();
  assert.deepEqual(first.sent.b, [{ t: "conns", live: [] }], "always sent: the daemon may have outlived an earlier pty process");
  const second = channelPair();
  svc.serveControl(second.b);
  await settle();
  assert.deepEqual(second.sent.b[0], { t: "conns", live: [] }, "a replacement is told, so a lost conn-closed is reconciled");
  svc.dispose();
});

test("a name served before any control channel is reported in conns on the first one", async () => {
  const svc = createPtyService({ spawn: () => new FakeChild(101), ops: new FakeProcs(), randomBytes: counterRandom() });
  const early = channelPair();
  svc.serveData(early.b, "early"); // its conn-served had no channel to go to
  const first = channelPair();
  svc.serveControl(first.b);
  await settle();
  assert.deepEqual(first.sent.b[0], { t: "conns", live: ["early"] });
  svc.dispose();
});

test("a new control channel first hears the open data channels' names (conns), so a report lost with the old one is reconciled", async () => {
  const svc = createPtyService({ spawn: () => new FakeChild(101), ops: new FakeProcs(), randomBytes: counterRandom() });
  const first = channelPair();
  svc.serveControl(first.b);
  const x = channelPair();
  const y = channelPair();
  svc.serveData(x.b, "x");
  svc.serveData(y.b, "y");
  const second = channelPair();
  svc.serveControl(second.b); // latest wins (OS-3h)
  y.a.close(); // closes after the replacement: reported on the new channel
  await settle();
  assert.deepEqual(second.sent.b[0], { t: "conns", live: ["x", "y"] }, "first, before anything else");
  assert.deepEqual(reports(second.sent.b).at(-1), { t: "conn-closed", conn: "y" });
  svc.dispose();
});

test("the client: onConn hears each report parsed strictly, and dropConn sends drop-conn (false once closed)", async () => {
  const pair = channelPair();
  const heard: unknown[] = [];
  const { createPtyProcessPort } = await import("../src/index.js");
  const port = createPtyProcessPort({ channel: pair.a, onConn: (m) => void heard.push(m) });
  pair.b.send({ t: "conn-served", conn: "c1" });
  pair.b.send({ t: "conn-served", conn: "c1", extra: true }); // not strict: ignored
  pair.b.send({ t: "conns", live: ["c1"] });
  await settle();
  assert.deepEqual(heard, [{ t: "conn-served", conn: "c1" }, { t: "conns", live: ["c1"] }]);
  assert.equal(port.dropConn("c1"), true);
  assert.deepEqual(pair.sent.a.at(-1), { t: "drop-conn", conn: "c1" });
  port.dispose();
  pair.a.close();
  await settle();
  assert.equal(port.dropConn("c2"), false);
});
