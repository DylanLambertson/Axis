// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A fake page with a preload for the bridge's tests: the preload's functions (recording their calls), the window's posts and
// listeners (recorded: the bridge must add none), and a fake MessageChannel, so the test plays the preload's end of the private
// port: `answer` and `post` deliver on it as the preload would, after the bridge's handoff.

const ORIGIN = "axis-app://shell";

/** A fake DOM MessagePort: what was posted, whether it was closed, and a way to answer or close from the far end. */
export function fakePort() {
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
export type FakePort = ReturnType<typeof fakePort>;

export interface FakePageOptions {
  /** The preload's `private`: by default a fresh 32-hex nonce on the first call, undefined after. */
  readonly private?: (() => unknown) | null;
  /** Extra or replaced members of the preload's global. */
  readonly axis?: Record<string, unknown>;
}

export function fakePage(options: FakePageOptions = {}) {
  const nonces: string[] = [];
  const projectCalls: unknown[][] = [];
  const windowPosts: Array<{ message: unknown; origin: unknown; transfer: unknown }> = [];
  let windowListeners = 0;
  let given = 0;
  const defaultPrivate = () => (given++ === 0 ? "0123456789abcdef".repeat(2) : undefined);
  const axis: Record<string, unknown> = {
    connect: (n: string) => void nonces.push(n),
    projectAction: (...a: unknown[]) => void projectCalls.push(a),
    ...(options.private === null ? {} : { private: options.private ?? defaultPrivate }),
    ...options.axis,
  };
  const page: Record<string, unknown> = {
    axis,
    location: { origin: ORIGIN },
    addEventListener: () => void windowListeners++,
    removeEventListener: () => undefined,
    postMessage: (message: unknown, origin: unknown, transfer: unknown) => void windowPosts.push({ message, origin, transfer }),
  };
  const channels: Array<{ port1: FakePort; port2: FakePort }> = [];
  class FakeChannel {
    readonly port1 = fakePort();
    readonly port2 = fakePort();
    constructor() {
      channels.push(this);
    }
  }
  /** The preload's end: a message on the private port (its `data`, with `ports`). */
  const post = (message: unknown, ports: unknown[] = []) => {
    const ch = channels.at(-1);
    if (ch === undefined) throw new Error("no handoff yet");
    ch.port1.answer(message, ports);
  };
  return {
    page: page as { axis: Record<string, unknown>; [key: string]: unknown },
    /** The preload's `connect`, as the bridge calls it. */
    connect: axis["connect"] as (nonce: string) => void,
    nonces,
    projectCalls,
    windowPosts,
    channels,
    get windowListeners() {
      return windowListeners;
    },
    post,
    answer: (data: unknown, ports: unknown[] = []) => post({ channel: "axis:connectResult", data }, ports),
    /** The preload's acknowledgement of the handoff. */
    ready: () => post({ channel: "axis:private-ready", data: null }),
    project: (data: unknown, ports: unknown[] = []) => post({ channel: "axis:projectActionResult", data }, ports),
    FakeChannel,
  };
}
export type FakePage = ReturnType<typeof fakePage>;

/** Runs `body` with `window` set to the page and `MessageChannel` to the fake (or `page` alone for a bare window). */
export async function onPage<T>(f: FakePage | { page: unknown; FakeChannel?: unknown }, body: () => Promise<T> | T): Promise<T> {
  const g = globalThis as { window?: unknown; MessageChannel?: unknown };
  const [w, mc] = [g.window, g.MessageChannel];
  g.window = f.page;
  if (f.FakeChannel !== undefined) g.MessageChannel = f.FakeChannel;
  try {
    return await body();
  } finally {
    g.window = w;
    g.MessageChannel = mc;
  }
}
