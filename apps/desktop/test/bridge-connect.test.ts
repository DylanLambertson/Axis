// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b: the bridge's connect path on a fake page and fake ports: the nonce, one attempt at a time, main's answer accepted
// once for its nonce with exactly one port, every other port closed, refusals as their closed reason, the welcome bound,
// the port wrapped (never handed out), the hello over it, its close reported, and the one window listener detached when idle.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONNECT_RESULT_CHANNEL, PROJECT_RESULT_CHANNEL, connectOnce, preloadDaemonClient, wrapPort } from "../renderer/data/bridge.js";

const ORIGIN = "axis-app://shell";
const WELCOME = { type: "welcome", protocolVersion: 1, contracts: [{ id: "axis.projects", version: 1 }, { id: "axis.audit", version: 1 }], limits: { maxMessageBytes: 1_048_576, maxInFlight: 16, maxTimeoutMs: 30_000 } };

/** A fake DOM MessagePort: what was posted, whether it was closed, and a way to answer or close from the far end. */
function fakePort() {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const port = {
    posted: [] as unknown[],
    closed: 0,
    started: 0,
    addEventListener: (type: string, l: (e: unknown) => void) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(l),
    start: () => void port.started++,
    postMessage: (m: unknown) => void port.posted.push(m),
    close: () => void port.closed++,
    answer: (data: unknown, ports: unknown[] = []) => listeners.get("message")?.forEach((l) => l({ data, ports })),
    farClose: () => listeners.get("close")?.forEach((l) => l({})),
  };
  return port;
}

function fakePage() {
  const nonces: string[] = [];
  const listeners = new Set<(e: unknown) => void>();
  const page: any = {
    axis: { connect: (n: string) => void nonces.push(n) },
    location: { origin: ORIGIN },
    addEventListener: (type: string, l: (e: unknown) => void) => type === "message" && listeners.add(l),
    removeEventListener: (type: string, l: (e: unknown) => void) => type === "message" && listeners.delete(l),
  };
  const post = (data: unknown, ports: unknown[] = [], source: unknown = page, origin = ORIGIN) => [...listeners].forEach((l) => l({ source, origin, data, ports }));
  return { page, nonces, listeners, post, answer: (data: unknown, ports: unknown[] = []) => post({ channel: CONNECT_RESULT_CHANNEL, data }, ports) };
}

async function onWindow<T>(page: unknown, body: () => Promise<T> | T): Promise<T> {
  const g = globalThis as { window?: unknown };
  const before = g.window;
  g.window = page;
  try {
    return await body();
  } finally {
    g.window = before;
  }
}
const flush = () => new Promise((r) => setImmediate(r));
const outcome = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (e as Error).message);

test("a nonce of 32 hex characters per attempt; one attempt at a time; the hello goes over the one port", async () => {
  const f = fakePage();
  await onWindow(f.page, async () => {
    const closes: number[] = [];
    const first = connectOnce(f.page.axis.connect, () => closes.push(1));
    assert.equal(await outcome(connectOnce(f.page.axis.connect, () => undefined)), "busy", "a second attempt while one waits");
    assert.equal(f.nonces.length, 1);
    assert.match(f.nonces[0]!, /^[0-9a-f]{32}$/);
    const port = fakePort();
    f.answer({ nonce: f.nonces[0], pty: "not_available" }, [port]);
    assert.equal(port.started, 1);
    assert.deepEqual(port.posted, [{ type: "hello", protocolVersions: [1], contracts: port.posted[0] && (port.posted[0] as { contracts: unknown }).contracts }]);
    port.answer(WELCOME);
    const client = (await first) as { call: unknown; close: unknown };
    assert.equal(typeof client.call, "function");
    assert.equal(f.listeners.size, 1, "one window listener, kept from the first connect on (a stray answer's port is always closed)");
    port.farClose();
    assert.deepEqual(closes, [1], "the port's close is reported once");
    port.farClose();
    assert.deepEqual(closes, [1]);
    const again = connectOnce(f.page.axis.connect, () => undefined);
    assert.notEqual(f.nonces[1], f.nonces[0], "a fresh nonce each attempt");
    f.answer({ nonce: f.nonces[1], error: "rate_limited" });
    assert.equal(await outcome(again), "rate_limited");
  });
});

test("only main's answer for this attempt's nonce, once, with exactly one port; every other port is closed", async () => {
  const f = fakePage();
  await onWindow(f.page, async () => {
    const pending = connectOnce(f.page.axis.connect, () => undefined);
    const nonce = f.nonces[0];
    const stray = [fakePort(), fakePort(), fakePort(), fakePort(), fakePort()];
    f.post({ channel: CONNECT_RESULT_CHANNEL, data: { nonce, pty: "x" } }, [stray[0]], {}, ORIGIN); // another source
    f.post({ channel: CONNECT_RESULT_CHANNEL, data: { nonce, pty: "x" } }, [stray[1]], f.page, "https://evil.example"); // another origin
    f.post({ channel: PROJECT_RESULT_CHANNEL, data: { nonce, pty: "x" } }, [stray[2]]); // another channel
    f.answer({ nonce: "0".repeat(32), pty: "x" }, [stray[3]]); // another nonce
    f.post({ get channel() { throw new Error("x"); } }, [stray[4]]);
    assert.deepEqual(stray.map((p) => p.closed), [1, 1, 1, 1, 1]);
    const port = fakePort();
    f.answer({ nonce, pty: "x" }, [port]);
    port.answer(WELCOME);
    await pending;
    const replay = fakePort();
    f.answer({ nonce, pty: "x" }, [replay]);
    assert.equal(replay.closed, 1, "a replayed answer's port is closed: the answer was taken once");
  });
});

test("refusals: a stopped reason as itself, a malformed one as refused, no port or two ports as a bad answer", async () => {
  const f = fakePage();
  await onWindow(f.page, async () => {
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ error: "stopped_crash_loop" }, 0, "stopped_crash_loop"],
      [{ error: "stopped_pty_unavailable" }, 0, "stopped_pty_unavailable"],
      [{ error: "<img src=x onerror=alert(1)>" }, 0, "refused"],
      [{ error: 7 }, 0, "refused"],
      [{ error: "stopped_crash_loop" }, 1, "stopped_crash_loop"],
      [{ error: "a".repeat(40) }, 0, "a".repeat(40)],
      [{ error: "a".repeat(41) }, 0, "refused"],
      [{ pty: "x" }, 0, "bad_answer"],
      [{ pty: "x" }, 2, "bad_answer"],
      [{ pty: "x", extra: 1 }, 1, "bad_answer"],
    ];
    for (const [data, n, want] of cases) {
      const pending = connectOnce(f.page.axis.connect, () => undefined);
      const ports = Array.from({ length: n }, fakePort);
      f.answer({ nonce: f.nonces.at(-1), ...data }, ports);
      assert.equal(await outcome(pending), want, JSON.stringify(data));
      assert.ok(ports.every((p) => p.closed === 1), "its ports are closed");
    }
    assert.equal(f.listeners.size, 1, "still one listener");
  });
});

test("no answer within the welcome bound ends the attempt (main drops a stale document's connect)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const f = fakePage();
    await onWindow(f.page, async () => {
      const pending = connectOnce(f.page.axis.connect, () => undefined);
      mock.timers.tick(9_999);
      await flush();
      mock.timers.tick(1);
      assert.equal(await outcome(pending), "no_answer");
      const late = fakePort();
      f.answer({ nonce: f.nonces[0], pty: "x" }, [late]);
      assert.equal(late.closed, 1, "a late answer's port is closed");
    });
  } finally {
    mock.timers.reset();
  }
});

test("a frame carrying a port over the daemon port: the port is closed, never adopted; no preload: no client", async () => {
  const f = fakePage();
  await onWindow(f.page, async () => {
    const pending = connectOnce(f.page.axis.connect, () => undefined);
    const port = fakePort();
    f.answer({ nonce: f.nonces[0] }, [port]);
    const smuggled = fakePort();
    port.answer(WELCOME, [smuggled]);
    await pending;
    assert.equal(smuggled.closed, 1);
  });
  await onWindow({ location: { origin: ORIGIN } }, () => assert.equal(preloadDaemonClient(), undefined));
  await onWindow({ axis: { get connect() { throw new Error("getter"); } }, location: { origin: ORIGIN } }, () => assert.equal(preloadDaemonClient(), undefined, "an accessor is not run"));
});

test("the port wrapper is the four calls only, frozen, and holds no reference to the port; the nonce comes from crypto", () => {
  const port = fakePort();
  const wrapper = wrapPort(port as unknown as MessagePort);
  assert.deepEqual(Object.keys(wrapper).sort(), ["close", "onClose", "onMessage", "send"]);
  assert.ok(Object.isFrozen(wrapper));
  assert.ok(Object.values(wrapper).every((v) => typeof v === "function"), "nothing but functions: the port stays in the closure");
  wrapper.send({ a: 1 });
  assert.deepEqual(port.posted, [{ a: 1 }]);
  const source = readFileSync(fileURLToPath(new URL("../../../renderer/data/bridge.ts", import.meta.url)), "utf8");
  assert.match(source, /const connectNonce = \(\): string => Array\.from\(crypto\.getRandomValues\(new Uint8Array\(16\)\)/, "16 bytes from crypto.getRandomValues");
  assert.doesNotMatch(source, /Math\.random\(\)\.toString|Date\.now\(\)\.toString/);
});

test("a successful answer clears the attempt's timer: a later attempt is not ended by it", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const f = fakePage();
    await onWindow(f.page, async () => {
      let closes = 0;
      const first = connectOnce(f.page.axis.connect, () => void closes++);
      const port = fakePort();
      f.answer({ nonce: f.nonces[0], pty: "x" }, [port]);
      port.answer(WELCOME);
      await first;
      mock.timers.tick(5_000);
      port.farClose(); // the connection ends at 5 s; a new attempt starts
      const second = connectOnce(f.page.axis.connect, () => undefined);
      mock.timers.tick(5_001); // past the FIRST attempt's 10 s
      const port2 = fakePort();
      f.answer({ nonce: f.nonces[1], pty: "x" }, [port2]);
      assert.equal(port2.closed, 0, "the second attempt still takes its answer");
      port2.answer(WELCOME);
      assert.equal(await outcome(second), "resolved");
      assert.equal(closes, 1);
    });
  } finally {
    mock.timers.reset();
  }
});
