// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b: the bridge's connect path on a fake page and fake ports: the nonce, one attempt at a time, main's answer accepted
// once for its nonce with exactly one port, on the private port only, every other port closed, refusals as their closed reason,
// the welcome bound, the port wrapped (never handed out), the hello over it, its close reported; no window listener, ever.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { HANDOFF_READY_MS, connectOnce, preloadDaemonClient, wrapPort } from "../renderer/data/bridge.js";
import { PROJECT_RESULT_CHANNEL, handoff, type Link } from "../renderer/data/handoff.js";
import { fakePage, fakePort, onPage, type FakePage } from "./fake-private-page.js";

const ORIGIN = "axis-app://shell";
const WELCOME = { type: "welcome", protocolVersion: 1, contracts: [{ id: "axis.projects", version: 1 }, { id: "axis.audit", version: 1 }], limits: { maxMessageBytes: 1_048_576, maxInFlight: 16, maxTimeoutMs: 30_000 } };

/** Runs `body` on a fresh fake page after the handoff and the preload's acknowledgement. */
async function linked<T>(body: (f: FakePage, link: Link) => Promise<T> | T, f = fakePage()): Promise<T> {
  return onPage(f, async () => {
    const link = handoff();
    assert.equal(link?.kind, "private");
    f.ready();
    return body(f, link!);
  });
}
const flush = () => new Promise((r) => setImmediate(r));
const outcome = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (e as Error).message);

test("a nonce of 32 hex characters per attempt; one attempt at a time; the hello goes over the one port", async () => {
  await linked(async (f, link) => {
    const closes: number[] = [];
    const first = connectOnce(link, f.connect, () => closes.push(1));
    assert.equal(await outcome(connectOnce(link, f.connect, () => undefined)), "busy", "a second attempt while one waits");
    assert.equal(f.nonces.length, 1);
    assert.match(f.nonces[0]!, /^[0-9a-f]{32}$/);
    const port = fakePort();
    f.answer({ nonce: f.nonces[0], pty: "not_available" }, [port]);
    assert.equal(port.started, 1);
    assert.deepEqual(port.posted, [{ type: "hello", protocolVersions: [1], contracts: port.posted[0] && (port.posted[0] as { contracts: unknown }).contracts }]);
    port.answer(WELCOME);
    const client = (await first) as { call: unknown; close: unknown };
    assert.equal(typeof client.call, "function");
    assert.equal(f.windowListeners, 0, "no window listener: answers come on the private port only");
    port.farClose();
    assert.deepEqual(closes, [1], "the port's close is reported once");
    port.farClose();
    assert.deepEqual(closes, [1]);
    const again = connectOnce(link, f.connect, () => undefined);
    assert.notEqual(f.nonces[1], f.nonces[0], "a fresh nonce each attempt");
    f.answer({ nonce: f.nonces[1], error: "rate_limited" });
    assert.equal(await outcome(again), "rate_limited");
  });
});

test("only main's answer for this attempt's nonce, once, with exactly one port; every other port is closed", async () => {
  await linked(async (f, link) => {
    const pending = connectOnce(link, f.connect, () => undefined);
    const nonce = f.nonces[0];
    const stray = [fakePort(), fakePort(), fakePort(), fakePort(), fakePort()];
    f.post({ channel: PROJECT_RESULT_CHANNEL, data: { nonce, pty: "x" } }, [stray[0]]); // another channel
    f.post({ channel: "axis:terminalPortResult", data: { nonce, pty: "x" } }, [stray[1]]); // a terminal port: no consumer yet
    f.answer({ nonce: "0".repeat(32), pty: "x" }, [stray[2]]); // another nonce
    f.post({ get channel() { throw new Error("x"); } }, [stray[3]]);
    f.post(null, [stray[4]]);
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
  await linked(async (f, link) => {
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
      const pending = connectOnce(link, f.connect, () => undefined);
      const ports = Array.from({ length: n }, fakePort);
      f.answer({ nonce: f.nonces.at(-1), ...data }, ports);
      assert.equal(await outcome(pending), want, JSON.stringify(data));
      assert.ok(ports.every((p) => p.closed === 1), "its ports are closed");
    }
    assert.equal(f.windowListeners, 0, "still no window listener");
  });
});

test("no answer within the welcome bound ends the attempt (main drops a stale document's connect)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await linked(async (f, link) => {
      const pending = connectOnce(link, f.connect, () => undefined);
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
  await linked(async (f, link) => {
    const pending = connectOnce(link, f.connect, () => undefined);
    const port = fakePort();
    f.answer({ nonce: f.nonces[0] }, [port]);
    const smuggled = fakePort();
    port.answer(WELCOME, [smuggled]);
    await pending;
    assert.equal(smuggled.closed, 1);
  });
  await onPage({ page: { location: { origin: ORIGIN } } }, () => {
    assert.equal(handoff(), undefined, "no preload: no link");
    assert.equal(preloadDaemonClient(undefined), undefined, "no link: no client");
  });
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
    await linked(async (f, link) => {
      let closes = 0;
      const first = connectOnce(link, f.connect, () => void closes++);
      const port = fakePort();
      f.answer({ nonce: f.nonces[0], pty: "x" }, [port]);
      port.answer(WELCOME);
      await first;
      mock.timers.tick(5_000);
      port.farClose(); // the connection ends at 5 s; a new attempt starts
      const second = connectOnce(link, f.connect, () => undefined);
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

test("the handoff: one window post, to the page's own origin, the preload's nonce on the private channel, with port2 only", async () => {
  await linked((f) => {
    assert.equal(f.windowPosts.length, 1);
    const [post] = f.windowPosts;
    assert.deepEqual(post!.message, { channel: "axis:private", nonce: "0123456789abcdef".repeat(2) });
    assert.equal(post!.origin, ORIGIN);
    assert.equal(f.channels.length, 1);
    assert.deepEqual(post!.transfer, [f.channels[0]!.port2], "port2 goes to the preload; port1 stays in the bridge");
    assert.equal(f.channels[0]!.port1.started, 1);
    assert.equal(f.windowListeners, 0);
  });
});

test("fail closed: no private(), no nonce or a malformed one: no handoff, the client is down at once, nothing is asked of main", async () => {
  const cases: Record<string, (() => unknown) | null> = {
    "no private": null,
    "private gives nothing (a later call)": () => undefined,
    "private gives a short nonce": () => "0123",
    "private gives upper case": () => "0123456789ABCDEF".repeat(2),
    "private gives a number": () => 7,
    "private throws": () => {
      throw new Error("x");
    },
  };
  for (const [name, give] of Object.entries(cases)) {
    const f = fakePage({ private: give });
    await onPage(f, async () => {
      const link = handoff();
      assert.equal(link?.kind, "cannot", name);
      assert.equal(f.windowPosts.length, 0, `${name}: nothing posted`);
      assert.equal(f.channels.length, 0, `${name}: no channel made`);
      const client = preloadDaemonClient(link)!;
      assert.deepEqual(client.status, { kind: "failed", reason: "cannot_connect" }, `${name}: down at once`);
      const err = await client.request("axis.projects", "list", {}).then(() => undefined, (e: { code?: unknown }) => e.code);
      assert.equal(err, "unavailable");
      assert.equal(await outcome(connectOnce(link!, f.connect, () => undefined)), "cannot_connect");
      await flush();
      assert.deepEqual(f.nonces, [], `${name}: axis.connect never called`);
      assert.equal(f.windowListeners, 0);
    });
  }
  const getter = fakePage({ axis: {} });
  Object.defineProperty(getter.page.axis, "private", { get: () => { throw new Error("getter"); } });
  await onPage(getter, () => assert.equal(handoff()?.kind, "cannot", "an accessor is not run"));
});

test("a second handoff in the same page cannot be made: the preload's private() gives nothing the second time", async () => {
  await linked(() => {
    assert.equal(handoff()?.kind, "cannot");
  });
});

test("the handoff's constants are the contract's", async () => {
  const { PRIVATE_CHANNEL, PRIVATE_NONCE, PRIVATE_READY_CHANNEL } = await import("@axis/desktop-main");
  const handoffModule = await import("../renderer/data/handoff.js");
  assert.equal(handoffModule.PRIVATE_CHANNEL, PRIVATE_CHANNEL);
  assert.equal(handoffModule.PRIVATE_READY_CHANNEL, PRIVATE_READY_CHANNEL);
  const source = readFileSync(fileURLToPath(new URL("../../../renderer/data/handoff.ts", import.meta.url)), "utf8");
  assert.ok(source.includes(`const PRIVATE_NONCE = ${PRIVATE_NONCE.toString()};`));
});

test("the link is an opaque frozen token: its kind and nothing else", async () => {
  await linked((_f, link) => {
    assert.deepEqual(Reflect.ownKeys(link), ["kind"]);
    assert.ok(Object.isFrozen(link));
  });
  await onPage(fakePage({ private: () => undefined }), () => {
    const cannot = handoff()!;
    assert.deepEqual(Reflect.ownKeys(cannot), ["kind"]);
    assert.ok(Object.isFrozen(cannot));
  });
});

test("a channel or a window post that throws: the window cannot connect (never a blank page)", async () => {
  const noChannel = fakePage();
  const g = globalThis as { MessageChannel?: unknown };
  await onPage(noChannel, () => {
    g.MessageChannel = class {
      constructor() {
        throw new Error("no channel");
      }
    };
    assert.equal(handoff()?.kind, "cannot");
  });
  const noPost = fakePage();
  noPost.page["postMessage"] = () => {
    throw new Error("no post");
  };
  await onPage(noPost, () => assert.equal(handoff()?.kind, "cannot"));
});

test("no acknowledgement within the bound: the attempt fails cannot_connect without asking main; a late one lets the next attempt through", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const f = fakePage();
    await onPage(f, async () => {
      const link = handoff()!;
      const first = connectOnce(link, f.connect, () => undefined);
      assert.equal(await outcome(connectOnce(link, f.connect, () => undefined)), "busy", "one attempt at a time, while it waits too");
      const during = fakePort();
      f.answer({ nonce: "0".repeat(32) }, [during]);
      assert.equal(during.closed, 1, "a stray connect answer during the wait has its port closed");
      mock.timers.tick(HANDOFF_READY_MS - 1);
      await flush();
      assert.deepEqual(f.nonces, [], "main is not asked before the acknowledgement");
      mock.timers.tick(1);
      assert.equal(await outcome(first), "stopped_cannot_connect");
      assert.deepEqual(f.nonces, [], "nor after the bound");
      const stray = fakePort();
      f.answer({ nonce: "0".repeat(32) }, [stray]);
      assert.equal(stray.closed, 1);
      const second = connectOnce(link, f.connect, () => undefined);
      f.ready();
      await flush();
      assert.equal(f.nonces.length, 1, "the acknowledgement lets the waiting attempt ask main");
      const port = fakePort();
      f.answer({ nonce: f.nonces[0], pty: "x" }, [port]);
      port.answer(WELCOME);
      assert.equal(await outcome(second), "resolved");
    });
  } finally {
    mock.timers.reset();
  }
});

test("the reconnecting client says cannot_connect at once when the acknowledgement never comes; main's own stopped_cannot_connect is a plain refusal", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const f = fakePage();
    await onPage(f, async () => {
      const client = preloadDaemonClient(handoff())!;
      mock.timers.tick(HANDOFF_READY_MS);
      await flush();
      assert.deepEqual(client.status, { kind: "failed", reason: "cannot_connect" });
      assert.deepEqual(f.nonces, []);
      (client as unknown as { dispose(): void }).dispose();
    });
  } finally {
    mock.timers.reset();
  }
  await linked(async (f, link) => {
    const pending = connectOnce(link, f.connect, () => undefined);
    f.answer({ nonce: f.nonces[0], error: "stopped_cannot_connect" });
    assert.equal(await outcome(pending), "refused", "cannot_connect is the window's own reason, never main's");
  });
});
