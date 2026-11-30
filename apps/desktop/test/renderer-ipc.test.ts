// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's channels to main (OS-3.2, own-shell-main-seam.md §5). Mutants each test kills:
//   I1 a payload parsed before the sender check; I2 a bad sender (unknown window, wrong URL, subframe, destroyed, an old document,
//   no frame) answered at all; I3 the connect answered to anything but the sending frame; I4 the connect's epoch taken from
//   anywhere but the registry, or the broker reached for a bad nonce; I5 a refusal leaking for a silent reason, or the refusal's
//   shape changed; I6 the pty field missing or read from the request; I7 a reply that fails leaving the renderer end open;
//   I8 projectAction or terminalPort answered anything but not_available, or answered for a malformed request; I9 the broker's
//   bucket not pruned on close.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APP_URL, IPC_CHANNELS, IPC_REPLY_CHANNELS, WindowRegistry } from "@axis/desktop-main";
import type { ConnectOutcome } from "@axis/daemon-host/main";
import { registerRendererIpc, type PtyStatus } from "../main/renderer-ipc.js";

interface Frame {
  url: string;
  parent: unknown;
  processId: number;
  frameToken: string;
  posted: Array<{ channel: string; message: unknown; transfer?: unknown[] }>;
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
}

function frame(over: Partial<Frame> = {}): Frame {
  const f: Frame = {
    url: APP_URL,
    parent: null,
    processId: 4,
    frameToken: "doc1",
    posted: [],
    postMessage(channel, message, transfer) {
      f.posted.push(transfer === undefined ? { channel, message } : { channel, message, transfer });
    },
    ...over,
  };
  return f;
}

function rig(outcome: (id: number, epoch: number) => ConnectOutcome<string> = () => ({ ok: true, port: "renderer-end", windowId: "w1" }), pty: PtyStatus = "ok", projects?: { act(id: number, request: unknown): Promise<unknown> }, clock?: { now: () => number; events: unknown[][] }) {
  const registry = new WindowRegistry();
  const entry = registry.add(7)!;
  registry.setDocument(entry.id, "4:doc1");
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => void>();
  const calls: Array<{ id: number; epoch: number; nonce: unknown }> = [];
  const closedPorts: string[] = [];
  const pruned: number[] = [];
  const order: string[] = [];
  const check = registry.checkAppSender.bind(registry);
  registry.checkAppSender = (s) => (order.push("check"), check(s));
  registerRendererIpc<string, never>({
    ipcMain: { on: (c, h) => void handlers.set(c, h as never) },
    registry,
    broker: {
      connectApp: (id, epoch, nonce) => (calls.push({ id, epoch, nonce }), outcome(id, epoch)),
      windowClosed: (id) => void pruned.push(id),
    },
    closePort: (p) => void closedPorts.push(p),
    ptyStatus: () => pty,
    ...(projects === undefined ? {} : { projects }),
    ...(clock === undefined ? {} : { now: clock.now, onEvent: (...e: unknown[]) => void clock.events.push(e) }),
  });
  const send = (channel: string, f: Frame | null, ...args: unknown[]): void => handlers.get(channel)!({ sender: { id: 7, isDestroyed: () => false }, senderFrame: f }, ...args);
  return { registry, id: entry.id, handlers, calls, closedPorts, pruned, order, send };
}

/** A payload whose every inspection is recorded: proves when the parser first touched it. */
function spyPayload(order: string[], value: object): object {
  return new Proxy(value, {
    getPrototypeOf: (t) => (order.push("parse"), Reflect.getPrototypeOf(t)),
    ownKeys: (t) => (order.push("parse"), Reflect.ownKeys(t)),
    get: (t, k) => (order.push("parse"), Reflect.get(t, k)),
    getOwnPropertyDescriptor: (t, k) => (order.push("parse"), Reflect.getOwnPropertyDescriptor(t, k)),
  });
}

const BAD_SENDERS = (): Array<[string, Frame | null, number?, boolean?]> => [
  ["unknown window", frame(), 8],
  ["wrong URL", frame({ url: "axis-app://shell/other.html" })],
  ["subframe", frame({ parent: {} })],
  ["destroyed", frame(), 7, true],
  ["an old document", frame({ frameToken: "doc0" })],
  ["no frame", null],
];

test("connect: the sender check first; a good sender gets the renderer end on its own frame, with the pty status", () => {
  const r = rig(undefined, "handover_failed");
  assert.deepEqual([...r.handlers.keys()].sort(), [IPC_CHANNELS.connect, IPC_CHANNELS.projectAction, IPC_CHANNELS.terminalPort].sort());
  const f = frame();
  r.send(IPC_CHANNELS.connect, f, "nonce-1");
  assert.deepEqual(r.calls, [{ id: r.id, epoch: 1, nonce: "nonce-1" }], "I4: the registry's epoch");
  assert.deepEqual(f.posted, [{ channel: IPC_REPLY_CHANNELS.connect, message: { nonce: "nonce-1", pty: "handover_failed" }, transfer: ["renderer-end"] }], "I3/I6");
  r.registry.endEpoch(r.id);
  r.registry.setDocument(r.id, "4:doc2");
  const f2 = frame({ frameToken: "doc2" });
  r.send(IPC_CHANNELS.connect, f2, "nonce-2");
  assert.equal(r.calls.at(-1)!.epoch, 2, "I4: the new document's epoch");
});

test("every channel: a bad sender gets nothing, and its payload is never parsed", () => {
  for (const channel of [IPC_CHANNELS.connect, IPC_CHANNELS.projectAction, IPC_CHANNELS.terminalPort]) {
    for (const [name, f, wc, destroyed] of BAD_SENDERS()) {
      const r = rig();
      const payload = channel === IPC_CHANNELS.connect ? "nonce-1" : spyPayload(r.order, { nonce: "n1", action: "add", terminalId: "t1" });
      r.handlers.get(channel)!({ sender: { id: wc ?? 7, isDestroyed: () => destroyed === true }, senderFrame: f }, payload);
      assert.deepEqual(f?.posted ?? [], [], `I2: ${channel} ${name}`);
      assert.deepEqual(r.calls, [], `I2: ${channel} ${name}: the broker was not reached`);
      assert.deepEqual(r.order, ["check"], `I1: ${channel} ${name}: never parsed`);
    }
  }
});

test("projectAction and terminalPort: the sender check comes before the parse", () => {
  for (const [channel, value] of [[IPC_CHANNELS.projectAction, { nonce: "n1", action: "add" }], [IPC_CHANNELS.terminalPort, { nonce: "n1", terminalId: "t1" }]] as const) {
    const r = rig();
    r.send(channel, frame(), spyPayload(r.order, value));
    assert.equal(r.order[0], "check", `I1: ${channel}`);
    assert.ok(r.order.includes("parse"));
  }
});

test("connect: a bad nonce or extra arguments get nothing and never reach the broker", () => {
  const r = rig();
  for (const args of [[undefined], [""], ["a b"], ["x".repeat(65)], [{ nonce: "n" }], ["n1", "extra"], []]) {
    const f = frame();
    r.send(IPC_CHANNELS.connect, f, ...args);
    assert.deepEqual(f.posted, [], `I4: ${JSON.stringify(args)}`);
  }
  assert.deepEqual(r.calls, []);
});

test("connect refusals: the closed reason to the sending frame, except the silent ones", () => {
  for (const reason of ["rate_limited", "not_ready", "stopped_lock_held", "stopped_pty_unavailable", "not_code_window"] as const) {
    const r = rig(() => ({ ok: false, reason }));
    const f = frame();
    r.send(IPC_CHANNELS.connect, f, "n1");
    assert.deepEqual(f.posted, [{ channel: IPC_REPLY_CHANNELS.connect, message: { nonce: "n1", error: reason } }], `I5: ${reason}`);
  }
  for (const reason of ["bad_nonce", "destroyed"] as const) {
    const r = rig(() => ({ ok: false, reason }));
    const f = frame();
    r.send(IPC_CHANNELS.connect, f, "n1");
    assert.deepEqual(f.posted, [], `I5: ${reason} is silent`);
  }
});

test("connect: a reply that cannot be posted closes the renderer end; a throwing pty status reads unavailable", () => {
  const r = rig();
  const f = frame({ postMessage: () => { throw new Error("frame gone"); } });
  r.send(IPC_CHANNELS.connect, f, "n1");
  assert.deepEqual(r.closedPorts, ["renderer-end"], "I7");
  const pty = { get value(): PtyStatus { throw new Error("x"); } };
  const f2 = frame();
  const r3 = (() => {
    const reg = new WindowRegistry();
    const e = reg.add(7)!;
    reg.setDocument(e.id, "4:doc1");
    let h: ((event: unknown, ...a: unknown[]) => void) | undefined;
    registerRendererIpc<string, never>({ ipcMain: { on: (c, l) => void (c === IPC_CHANNELS.connect && (h = l as never)) }, registry: reg, broker: { connectApp: () => ({ ok: true, port: "p", windowId: "w1" }), windowClosed: () => {} }, closePort: () => {}, ptyStatus: () => pty.value });
    return h!;
  })();
  r3({ sender: { id: 7, isDestroyed: () => false }, senderFrame: f2 }, "n1");
  assert.deepEqual((f2.posted[0]!.message as { pty: string }).pty, "unavailable", "I6");
});

test("projectAction and terminalPort: not_available for a good sender and a well-formed request, nothing otherwise", () => {
  const r = rig();
  const cases: Array<[string, string, unknown]> = [
    [IPC_CHANNELS.projectAction, IPC_REPLY_CHANNELS.projectAction, { nonce: "p1", action: "add" }],
    [IPC_CHANNELS.projectAction, IPC_REPLY_CHANNELS.projectAction, { nonce: "p2", action: "open", projectId: "proj-1" }],
    [IPC_CHANNELS.terminalPort, IPC_REPLY_CHANNELS.terminalPort, { nonce: "t1", terminalId: "term-1" }],
  ];
  for (const [channel, reply, payload] of cases) {
    const f = frame();
    r.send(channel, f, payload);
    assert.deepEqual(f.posted, [{ channel: reply, message: { nonce: (payload as { nonce: string }).nonce, error: "not_available" } }], `I8: ${channel}`);
  }
  for (const [channel, payload] of [
    [IPC_CHANNELS.projectAction, { nonce: "p1", action: "delete" }],
    [IPC_CHANNELS.projectAction, { nonce: "p1", action: "add", projectId: "x" }],
    [IPC_CHANNELS.terminalPort, { nonce: "t1" }],
    [IPC_CHANNELS.terminalPort, "t1"],
  ] as const) {
    const f = frame();
    r.send(channel, f, payload);
    assert.deepEqual(f.posted, [], `I8: malformed ${channel} ${JSON.stringify(payload)}`);
  }
  assert.deepEqual(r.calls, [], "never the broker");
});

test("a closed window's broker state is pruned", () => {
  const r = rig();
  r.registry.close(r.id);
  assert.deepEqual(r.pruned, [r.id], "I9");
});

// Review S3: a WebFrameMain follows the frame, not the document. Mutants: I10 the reply posted without re-checking the frame's
// document at post time; I11 posted although the window's current document changed; I12 the port left open when not posted.
test("S3: no answer reaches a document other than the sender's; the port is closed instead", () => {
  const f = frame();
  const r = rig(() => {
    f.frameToken = "doc2"; // the frame committed a new document while the request was handled
    return { ok: true, port: "renderer-end", windowId: "w1" };
  });
  r.send(IPC_CHANNELS.connect, f, "n1");
  assert.deepEqual(f.posted, [], "I10");
  assert.deepEqual(r.closedPorts, ["renderer-end"], "I12");
  let r2: ReturnType<typeof rig> | undefined;
  const g = frame();
  r2 = rig(() => {
    r2!.registry.endEpoch(r2!.id); // the window's epoch ended while the request was handled
    return { ok: true, port: "renderer-end", windowId: "w1" };
  });
  r2.send(IPC_CHANNELS.connect, g, "n1");
  assert.deepEqual(g.posted, [], "I11");
  assert.deepEqual(r2.closedPorts, ["renderer-end"]);
});

// Review M1: R1, the parser itself is never called for a bad sender (connect's parser reads only typeof, which a Proxy cannot see).
test("R1: no parser runs for a bad sender, on any channel", () => {
  for (const channel of [IPC_CHANNELS.connect, IPC_CHANNELS.projectAction, IPC_CHANNELS.terminalPort]) {
    for (const [name, f, wc, destroyed] of BAD_SENDERS()) {
      const called: string[] = [];
      const registry = new WindowRegistry();
      registry.setDocument(registry.add(7)!.id, "4:doc1");
      const handlers = new Map<string, (event: unknown, ...args: unknown[]) => void>();
      registerRendererIpc<string, never>({
        ipcMain: { on: (c, h) => void handlers.set(c, h as never) },
        registry,
        broker: { connectApp: () => ({ ok: false, reason: "not_ready" }), windowClosed: () => {} },
        closePort: () => {},
        ptyStatus: () => "ok",
        parsers: { connect: () => (called.push("connect"), "n1"), projectAction: () => (called.push("projectAction"), { nonce: "n1" }), terminalPort: () => (called.push("terminalPort"), { nonce: "n1" }) },
      });
      handlers.get(channel)!({ sender: { id: wc ?? 7, isDestroyed: () => destroyed === true }, senderFrame: f }, "n1");
      assert.deepEqual(called, [], `R1: ${channel} ${name}`);
    }
  }
});

// Review M1: R11, the epoch and the window are the SENDER's, with two windows whose epochs differ.
test("R11: each window's connect carries its own id and epoch", () => {
  const r = rig();
  const second = r.registry.add(8)!;
  r.registry.endEpoch(second.id);
  r.registry.endEpoch(second.id);
  r.registry.setDocument(second.id, "5:doc9");
  r.handlers.get(IPC_CHANNELS.connect)!({ sender: { id: 8, isDestroyed: () => false }, senderFrame: frame({ processId: 5, frameToken: "doc9" }) }, "n2");
  r.send(IPC_CHANNELS.connect, frame(), "n1");
  assert.deepEqual(r.calls.map((c) => [c.id, c.epoch]), [[second.id, 3], [r.id, 1]], "R11");
});

// Review 2 N2: refusals and not_available answer through reply() too. Mutants: X5 a connect refusal posted directly; X6 a
// not_available answer posted directly.
test("S3: a refusal and a not_available answer never reach a document other than the sender's", () => {
  const f = frame();
  const r = rig(() => {
    f.frameToken = "doc2";
    return { ok: false, reason: "rate_limited" };
  });
  r.send(IPC_CHANNELS.connect, f, "n1");
  assert.deepEqual(f.posted, [], "X5");
  for (const [channel, key] of [[IPC_CHANNELS.projectAction, "projectAction"], [IPC_CHANNELS.terminalPort, "terminalPort"]] as const) {
    const g = frame();
    const registry = new WindowRegistry();
    registry.setDocument(registry.add(7)!.id, "4:doc1");
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => void>();
    const parse = () => ((g.frameToken = "doc2"), { nonce: "n1" });
    registerRendererIpc<string, never>({
      ipcMain: { on: (c, h) => void handlers.set(c, h as never) },
      registry,
      broker: { connectApp: () => ({ ok: false, reason: "not_ready" }), windowClosed: () => {} },
      closePort: () => {},
      ptyStatus: () => "ok",
      parsers: { connect: () => undefined, projectAction: key === "projectAction" ? parse : () => undefined, terminalPort: key === "terminalPort" ? parse : () => undefined },
    });
    handlers.get(channel)!({ sender: { id: 7, isDestroyed: () => false }, senderFrame: g }, {});
    assert.deepEqual(g.posted, [], `X6: ${channel}`);
  }
});

// OS-3b: the project channel served by main's project actions. Mutants: P1 the window id taken from the payload (or anything but
// the sender check); P2 a bad sender or a malformed payload reaching the actions; P3 an answer posted after the sending document
// ended; P4 an action refusing (undefined) left unanswered or answered with its result; P5 a failure left unanswered or echoed.
test("projectAction (OS-3b): a good sender's request reaches main's project actions with main's own window id; the outcome goes back through reply", async () => {
  const acts: Array<{ id: number; request: unknown }> = [];
  let answer: unknown = { nonce: "p1", outcome: "no_folder" };
  const r = rig(undefined, "ok", { act: async (id, request) => (acts.push({ id, request }), answer) });
  const f = frame();
  r.send(IPC_CHANNELS.projectAction, f, { nonce: "p1", action: "status" });
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(acts, [{ id: r.id, request: { nonce: "p1", action: "status" } }], "P1: the sender's window");
  assert.deepEqual(f.posted, [{ channel: IPC_REPLY_CHANNELS.projectAction, message: { nonce: "p1", outcome: "no_folder" } }]);
  // P2: a bad sender and a malformed payload reach nothing.
  for (const [, bad, wc, destroyed] of BAD_SENDERS()) {
    r.handlers.get(IPC_CHANNELS.projectAction)!({ sender: { id: wc ?? 7, isDestroyed: () => destroyed === true }, senderFrame: bad }, { nonce: "p2", action: "add" });
  }
  r.send(IPC_CHANNELS.projectAction, frame(), { nonce: "p3", action: "add", path: "/etc" });
  r.send(IPC_CHANNELS.projectAction, frame(), { nonce: "p4", action: "open" });
  r.send(IPC_CHANNELS.projectAction, frame(), { nonce: "p5", action: "add" }, "extra");
  await new Promise((res) => setImmediate(res));
  assert.equal(acts.length, 1, "P2: nothing else reached the actions");
  // P4: a refused request (undefined) is answered the closed `unavailable`, never left to wait out the renderer's bound.
  answer = undefined;
  const g = frame();
  r.send(IPC_CHANNELS.projectAction, g, { nonce: "p6", action: "status" });
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(g.posted, [{ channel: IPC_REPLY_CHANNELS.projectAction, message: { nonce: "p6", outcome: "unavailable" } }]);
});

test("projectAction (OS-3b): an outcome that arrives after the sending document ended is never posted (P3)", async () => {
  let release: (v: unknown) => void = () => undefined;
  const r = rig(undefined, "ok", { act: () => new Promise((res) => (release = res)) });
  const f = frame();
  r.send(IPC_CHANNELS.projectAction, f, { nonce: "p1", action: "add" });
  await new Promise((res) => setImmediate(res));
  r.registry.endEpoch(r.id);
  r.registry.setDocument(r.id, "4:doc2");
  f.frameToken = "doc2"; // the same WebFrameMain now holds the new document
  release({ nonce: "p1", outcome: "added" });
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(f.posted, [], "the old document's answer never reaches the new one");
});

test("projectAction (OS-3b): an action that throws or rejects is answered the closed `unavailable` (P5)", async () => {
  for (const act of [async () => Promise.reject(new Error("boom /home/u/secret")), () => { throw new Error("boom"); }]) {
    const r = rig(undefined, "ok", { act: act as never });
    const f = frame();
    r.send(IPC_CHANNELS.projectAction, f, { nonce: "p7", action: "add" });
    await new Promise((res) => setImmediate(res));
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(f.posted, [{ channel: IPC_REPLY_CHANNELS.projectAction, message: { nonce: "p7", outcome: "unavailable" } }], "no error text, just the closed outcome");
  }
});

test("OS-3.2b: a refused connect is logged once a second per window and reason, with the count; a flood costs a bounded log", () => {
  let now = 0;
  let reasonNow = "not_ready";
  const events: unknown[][] = [];
  const r = rig(() => ({ ok: false, reason: reasonNow as never }), "ok", undefined, { now: () => now, events });
  const doc = frame();
  for (let i = 0; i < 10_000; i++) {
    r.send("axis:connect", doc, `n${i}`);
    now += 1; // 10,000 attempts in 10 simulated seconds
  }
  const lines = () => events.filter((e) => e[0] === "refused");
  assert.equal(lines().length, 10, "one line a second");
  assert.deepEqual(lines()[0], ["refused", "axis:connect", "not_ready", 1], "the first is logged at once");
  assert.deepEqual(lines().slice(1).map((e) => e[3]), Array(9).fill(1000), "each later line stands for the second before it");
  // Another reason has its own line at once, whatever the first reason's last line was.
  reasonNow = "stopped_crash_loop";
  r.send("axis:connect", doc, "s1");
  assert.deepEqual(lines().at(-1), ["refused", "axis:connect", "stopped_crash_loop", 1]);
  // The window closes: its carried counts are written, and its entries go (a new one would log at once).
  r.registry.close(r.id);
  const closing = lines().slice(11);
  assert.deepEqual(closing.map((e) => [e[2], e[3]]), [["not_ready", 999]], "the leftover 999 written at close; nothing left for the other reason");
  const total = lines().filter((e) => e[2] === "not_ready").reduce((n, e) => n + (e[3] as number), 0);
  assert.equal(total, 10_000, "every refusal is counted in exactly one line");
  assert.equal(r.calls.length, 10_001, "every attempt still reaches the broker (its own limits bound the work)");
});
