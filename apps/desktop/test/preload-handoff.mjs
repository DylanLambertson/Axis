// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The private port handoff, checked on a BUILT preload (preload-behaviour.mjs loads it; each scenario is a fresh document).
// Main's answers never travel as window messages: before the page hands the preload its port they wait (at most
// PRIVATE_WAITING_MAX; the ports of any beyond are closed), and after it they go on that port only, with their ports. The port
// is adopted once, only from the page's own window and origin, with exactly one port, on PRIVATE_CHANNEL, for the nonce
// `private()` gave. The page going away closes the port and every waiting port, and nothing is delivered after it.
import { IPC_REPLY_CHANNELS, PRIVATE_CHANNEL, PRIVATE_READY_CHANNEL, PRIVATE_WAITING_MAX } from "@axis/desktop-main";
import { FakePort, loadPreload, PAGE_ORIGIN } from "./preload-behaviour.mjs";

const CHANNELS = Object.values(IPC_REPLY_CHANNELS);

/** A message event (trusted, as `window.postMessage` makes it), recording whether a listener stopped it from going further. */
const messageEvent = (fields) => {
  const e = { isTrusted: true, stopped: 0, ...fields };
  e.stopImmediatePropagation = () => void e.stopped++;
  return e;
};
/** A handoff message event as the page posts it (`over` changes any part of it). */
const handoff = (p, nonce, ports, over = {}) => messageEvent({ source: p.window, origin: PAGE_ORIGIN, data: { channel: PRIVATE_CHANNEL, nonce }, ports, ...over });
/** A trusted `pagehide` (the browser's), or a script's synthetic one. */
const pagehide = (trusted = true) => ({ isTrusted: trusted });

/** Every instance the scenarios load: what each found itself (an event member read, a throw) is reported too. */
let instances = [];
const load = (code) => {
  const p = loadPreload(code);
  instances.push(p);
  return p;
};

/** The api and a fresh nonce of a fresh instance. */
async function fresh(code) {
  const p = load(code);
  await p.settle();
  const api = p.exposed[0]?.[1];
  const nonce = typeof api?.private === "function" ? api.private() : undefined;
  return { p, nonce };
}

/** What a port received after the preload's acknowledgement, as [channel, data, transferred ports] triples. */
const got = (port) => port.posted.filter((x) => x.message?.channel !== PRIVATE_READY_CHANNEL).map((x) => [x.message?.channel, x.message?.data, x.transfer]);
/** Whether the port got exactly one acknowledgement, first, carrying no port. */
const acked = (port) => port.posted.filter((x) => x.message?.channel === PRIVATE_READY_CHANNEL).length === 1 && port.posted[0]?.message?.channel === PRIVATE_READY_CHANNEL && port.posted[0]?.message?.data === null && Array.isArray(port.posted[0]?.transfer) && port.posted[0].transfer.length === 0;
const exactly = (message) => typeof message === "object" && message !== null && JSON.stringify(Object.keys(message).sort()) === '["channel","data"]';

/** Runs every scenario on `code`, each on a fresh instance. */
export async function handoffProblems(code) {
  const problems = [];
  instances = [];
  const say = (scenario, what) => problems.push(`handoff (${scenario}): ${what}`);

  // S1: answers wait, wrong handoffs adopt nothing, the right one gets the waiting answers in order, a second is ignored.
  {
    const { p, nonce } = await fresh(code);
    const waitingPorts = CHANNELS.map((c) => new FakePort(c));
    const datas = CHANNELS.map((c, i) => ({ answer: i }));
    CHANNELS.forEach((c, i) => p.reply(c, datas[i], [waitingPorts[i]], "before the handoff"));
    await p.settle();
    if (waitingPorts.some((x) => x.closed)) say("S1", "a waiting answer's port was closed");
    const wrong = {
      "another source": (b) => handoff(p, nonce, [b], { source: {} }),
      "another origin": (b) => handoff(p, nonce, [b], { origin: "https://evil.example" }),
      "a null origin": (b) => handoff(p, nonce, [b], { origin: "null" }),
      "another nonce": (b) => handoff(p, "0".repeat(32), [b]),
      "no nonce": (b) => handoff(p, undefined, [b]),
      "another channel": (b) => handoff(p, nonce, [b], { data: { channel: "axis:connectResult", nonce } }),
      "two ports": (b) => handoff(p, nonce, [b, new FakePort("second")]),
      "no port": () => handoff(p, nonce, []),
      "null data": (b) => handoff(p, nonce, [b], { data: null }),
      "a string": (b) => handoff(p, nonce, [b], { data: `${PRIVATE_CHANNEL}:${nonce}` }),
      "a script's synthetic event": (b) => handoff(p, nonce, [b], { isTrusted: false }),
    };
    const candidates = [];
    for (const [name, make] of Object.entries(wrong)) {
      const b = new FakePort(name);
      candidates.push(b);
      const e = make(b);
      p.dispatch("message", e);
      const handoffShaped = typeof e.data === "object" && e.data !== null && e.data.channel === PRIVATE_CHANNEL;
      if (handoffShaped && e.stopped !== 1) say("S1", `${name}: an axis:private message went on to the page's other listeners`);
      if (!handoffShaped && e.stopped !== 0) say("S1", `${name}: another message was stopped`);
    }
    await p.settle();
    const right = new FakePort("right");
    const rightEvent = handoff(p, nonce, [right]);
    p.dispatch("message", rightEvent);
    await p.settle();
    if (rightEvent.stopped !== 1) say("S1", "the handoff went on to the page's other listeners");
    if (!acked(right)) say("S1", "the adopted port got no acknowledgement first");
    for (const b of candidates) if (b.posted.length > 0) say("S1", `adopted a port from ${b.name}`);
    const delivered = got(right);
    if (delivered.length !== CHANNELS.length) say("S1", `the port got ${delivered.length} waiting answers, not ${CHANNELS.length}`);
    CHANNELS.forEach((c, i) => {
      const [channel, data, transfer] = delivered[i] ?? [];
      if (channel !== c || data !== datas[i]) say("S1", `waiting answer ${i} is ${JSON.stringify([channel, data])}`);
      if (!Array.isArray(transfer) || transfer.length !== 1 || transfer[0] !== waitingPorts[i]) say("S1", `waiting answer ${i} did not carry its port`);
    });
    if (!right.posted.every((x) => exactly(x.message))) say("S1", "an answer carries more than its channel and data");
    const second = new FakePort("second handoff");
    const secondEvent = handoff(p, nonce, [second]);
    p.dispatch("message", secondEvent);
    if (secondEvent.stopped !== 1) say("S1", "a second handoff went on to the page's other listeners");
    const other = messageEvent({ source: p.window, origin: PAGE_ORIGIN, data: { channel: "app:other" }, ports: [] });
    p.dispatch("message", other);
    if (other.stopped !== 0) say("S1", "a message on another channel was stopped");
    const late = new FakePort("late");
    p.reply(CHANNELS[0], { late: true }, [late], "after the handoff");
    await p.settle();
    if (second.posted.length > 0) say("S1", "a second handoff was adopted");
    const last = right.posted.at(-1);
    if (right.posted.length !== CHANNELS.length + 2 || last?.message?.channel !== CHANNELS[0] || last?.transfer?.[0] !== late) say("S1", "an answer after the handoff did not go on the port with its port");
    if (p.posts.length !== 0) say("S1", "an answer went to the window");
    if (p.calls.length !== 0) say("S1", "something was sent to main");
    if (right.closed) say("S1", "the port was closed");
  }

  // S2: before `private()` there is no nonce to match: no handoff is adopted, whatever it says.
  {
    const p = load(code);
    await p.settle();
    const early = new FakePort("early");
    p.dispatch("message", handoff(p, undefined, [early]));
    p.dispatch("message", handoff(p, "0".repeat(32), [early]));
    const api = p.exposed[0]?.[1];
    if (typeof api?.private === "function") api.private();
    p.reply(CHANNELS[0], { x: 1 }, [new FakePort("a")], "after an early handoff");
    await p.settle();
    if (early.posted.length > 0) say("S2", "a handoff before private() was adopted");
  }

  // S3: at most PRIVATE_WAITING_MAX answers wait; the ports of any beyond are closed at once, and only the first ones arrive.
  {
    const { p, nonce } = await fresh(code);
    const ports = Array.from({ length: PRIVATE_WAITING_MAX + 2 }, (_, i) => new FakePort(`w${i}`));
    ports.forEach((x, i) => p.reply(CHANNELS[i % CHANNELS.length], { i }, [x], "while waiting"));
    await p.settle();
    const closed = ports.map((x) => x.closed);
    if (closed.slice(0, PRIVATE_WAITING_MAX).some(Boolean)) say("S3", "a waiting answer within the bound had its port closed");
    if (!closed.slice(PRIVATE_WAITING_MAX).every(Boolean)) say("S3", "an answer beyond the bound kept its port");
    const right = new FakePort("right");
    p.dispatch("message", handoff(p, nonce, [right]));
    await p.settle();
    if (JSON.stringify(got(right).map((x) => x[1]?.i)) !== JSON.stringify([...Array(PRIVATE_WAITING_MAX).keys()])) say("S3", `delivered ${JSON.stringify(got(right).map((x) => x[1]?.i))}`);
  }

  // S4: the page going away closes the port; later answers have their ports closed and go nowhere.
  {
    const { p, nonce } = await fresh(code);
    const right = new FakePort("right");
    p.dispatch("message", handoff(p, nonce, [right]));
    await p.settle();
    p.dispatch("pagehide", pagehide());
    const after = new FakePort("after");
    p.reply(CHANNELS[0], { after: true }, [after], "after pagehide");
    await p.settle();
    if (!right.closed) say("S4", "pagehide left the port open");
    if (!after.closed) say("S4", "an answer after pagehide kept its port");
    if (got(right).length !== 0 || p.posts.length !== 0) say("S4", "an answer after pagehide was delivered");
  }

  // S5: waiting answers when the page goes away: their ports are closed, and a handoff after it is not adopted.
  {
    const { p, nonce } = await fresh(code);
    const waiting = new FakePort("waiting");
    p.reply(CHANNELS[0], { w: 1 }, [waiting], "before pagehide");
    await p.settle();
    p.dispatch("pagehide", pagehide());
    const right = new FakePort("right");
    p.dispatch("message", handoff(p, nonce, [right]));
    p.reply(CHANNELS[1], { w: 2 }, [new FakePort("later")], "after pagehide");
    await p.settle();
    if (!waiting.closed) say("S5", "a waiting port outlived the page");
    if (right.posted.length !== 0) say("S5", "a handoff after pagehide was adopted");
  }

  // S7: a script's synthetic `pagehide` (window.dispatchEvent(new Event("pagehide"))) changes nothing: the port stays open and
  // answers still arrive. Before and after the adoption.
  {
    const { p, nonce } = await fresh(code);
    p.dispatch("pagehide", pagehide(false));
    const right = new FakePort("right");
    p.dispatch("message", handoff(p, nonce, [right]));
    p.dispatch("pagehide", pagehide(false));
    const after = new FakePort("after");
    p.reply(CHANNELS[0], { after: true }, [after], "after a synthetic pagehide");
    await p.settle();
    if (right.closed) say("S7", "a synthetic pagehide closed the port");
    if (after.closed || got(right).length !== 1) say("S7", "an answer after a synthetic pagehide was not delivered");
  }

  // S6: a reload is a new document with a new preload: a fresh nonce and a fresh handoff; the old document's port is closed.
  {
    const a = await fresh(code);
    const b = await fresh(code);
    if (typeof a.nonce !== "string" || a.nonce === b.nonce) say("S6", "a reload did not get a fresh nonce");
    const oldPort = new FakePort("old");
    a.p.dispatch("message", handoff(a.p, a.nonce, [oldPort]));
    a.p.dispatch("pagehide", pagehide());
    const newPort = new FakePort("new");
    b.p.dispatch("message", handoff(b.p, a.nonce, [new FakePort("stale nonce")]));
    b.p.dispatch("message", handoff(b.p, b.nonce, [newPort]));
    b.p.reply(CHANNELS[0], { fresh: true }, [new FakePort("x")], "after the reload");
    await a.p.settle();
    await b.p.settle();
    if (!oldPort.closed) say("S6", "the old document's port is open");
    if (got(newPort).length !== 1 || !acked(newPort)) say("S6", "the new document's handoff did not take");
  }
  for (const p of instances) problems.push(...new Set(p.problems));
  return problems;
}
