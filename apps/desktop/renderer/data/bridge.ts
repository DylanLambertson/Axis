// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's one bridge to the preload (OS-20 R1: the single PORT_MODULES entry; no other renderer file may read the
// preload's global, listen for messages or hold a port). Only the renderer entry (main.tsx) imports this file (pinned in
// test/packages/renderer-boundary.test.mjs): any other importer could send main a bare request or hold the daemon connection.
//
// The private port (docs/design/renderer-lockdown.md). Main's answers never travel as window messages, where every window
// `message` listener in the page would see their ports (the daemon's, each terminal's). `handoff()` is the entry's FIRST
// statement (pinned: test/entry-handoff.test.mjs), before any module chunk can load: it takes the preload's one-shot nonce
// (`axis.private()`), makes a MessageChannel, and posts `{ channel: "axis:private", nonce }` to this window with port2. The
// preload adopts that port once, for that nonce, and from then on sends every answer on it. port1 never leaves this file: the
// link the entry gets back is an opaque token. This file has no window `message` listener and posts no other window message
// (pinned): there is no fallback. When the handoff cannot be made (no `private`, or it gives no nonce: a later call, a broken
// build), the window cannot connect, for good: the daemon client is down at once (`cannot_connect`, no retry, `axis.connect`
// never called) and every project action is answered `unavailable` without asking main.
//
// - Project actions (OS-9): main's answer is read strictly by @axis/shell-core's client (readOwnProjectAnswer); nothing here
//   reads or shows its text.
// - The daemon connection (OS-3.2b): `preloadDaemonClient` returns the shell's reconnecting client and nothing else. Each
//   attempt asks main for a port with a fresh nonce (16 random bytes, hex), one attempt at a time (from the ask to main's
//   answer; the protocol's hello over the port then runs within the reconnecting client's welcome bound); main's answer is
//   accepted once, for that nonce only, with exactly one port, and read through own data only. A refusal is its closed reason
//   (`stopped_<reason>` says why the service stopped); no answer within the welcome bound is a failed attempt (main drops a
//   stale document's connect silently). The port is wrapped here and the wrapper never hands it out; the renderer port client
//   speaks the protocol over it. Its close (a reload, a crash, a daemon restart: main's window.gone) reconnects.
// - Terminal ports: no consumer yet; each is closed on arrival.
//
// What this is NOT: a boundary against a script already in the page. The preload exposes its functions to every script in the
// page and checks nothing itself (main checks the sender, the payload, one action per window and the bound id, and draws every
// dialog). The handoff keeps main's ports off the window's message channel; it holds against a listener a module chunk adds
// because it runs before any chunk loads, and the entry's static imports add none (pinned). No untrusted script runs in the
// page: the CSP (script-src 'self', no inline, no eval) and Trusted Types back that at run time.
import { AXIS_SHELL_CONTRACTS, AXIS_WELCOME_TIMEOUT_MS, AxisOwnProjectClient, axisCannotConnectClient, AxisReconnectingDaemonClient, AxisRendererPortClient, type AxisOwnProjectRequest, type IAxisConnectedClient, type IAxisDaemonClient, type IAxisProjectBridge, type IAxisRendererPort } from "@axis/shell-core";

/** The channels of main's answers on the private port (apps/desktop/preload/preload.ts), and the handoff's own. */
export const PROJECT_RESULT_CHANNEL = "axis:projectActionResult";
export const CONNECT_RESULT_CHANNEL = "axis:connectResult";
export const TERMINAL_RESULT_CHANNEL = "axis:terminalPortResult";
export const PRIVATE_CHANNEL = "axis:private";
/** The preload's handoff nonce: 16 random bytes, hex (PRIVATE_NONCE of @axis/desktop-main; equal by test). */
const PRIVATE_NONCE = /^[0-9a-f]{32}$/;

type ProjectAction = (nonce: string, action: string, projectId?: string) => void;
export type Connect = (nonce: string) => void;

/** An own data property's value, or undefined (an accessor is never run). */
function own(value: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d !== undefined && "value" in d ? d.value : undefined;
}

/** The preload's function `name`, read once as an own data property, or undefined. */
function preload(name: string): ((...args: never[]) => unknown) | undefined {
  const api = preloadApi();
  if (api === undefined) return undefined;
  const f = own(api, name);
  return typeof f === "function" ? (f as (...args: never[]) => unknown) : undefined;
}

/** The preload's global, or undefined (no preload: the development bundle, a test page). */
function preloadApi(): object | undefined {
  const api: unknown = (window as unknown as { readonly axis?: unknown }).axis;
  return typeof api === "object" && api !== null ? api : undefined;
}

const closeAll = (ports: readonly MessagePort[]): void => {
  for (const p of ports) {
    try {
      p.close();
    } catch {
      // already closed
    }
  }
};

/** What the private port routes to: the project listeners, and the one connect attempt waiting (if any). */
interface Routes {
  readonly projects: Set<(data: unknown) => void>;
  connect: ((data: unknown, ports: readonly MessagePort[]) => void) | undefined;
}

/** The entry's link to the preload: an opaque token. `cannot` when the handoff could not be made. */
export type Link = { readonly kind: "private" } | { readonly kind: "cannot" };
const routesOf = new WeakMap<Link, Routes>();
const CANNOT: Link = Object.freeze({ kind: "cannot" });

/**
 * The handoff: the entry's first statement. Undefined without a preload (the development bundle). Otherwise the link: the
 * private port is set up (port1 kept here, port2 posted to this window with the preload's nonce), or the window cannot connect.
 */
export function handoff(): Link | undefined {
  if (preloadApi() === undefined) return undefined;
  const give = preload("private");
  let nonce: unknown;
  try {
    nonce = give === undefined ? undefined : give();
  } catch {
    nonce = undefined;
  }
  if (typeof nonce !== "string" || !PRIVATE_NONCE.test(nonce)) return CANNOT;
  const w = window;
  const channel = new MessageChannel();
  w.postMessage({ channel: PRIVATE_CHANNEL, nonce }, w.location.origin, [channel.port2]);
  const routes: Routes = { projects: new Set(), connect: undefined };
  const port = channel.port1;
  port.addEventListener("message", (event: MessageEvent) => {
    const ports = [...(event.ports ?? [])];
    const message: unknown = event.data;
    try {
      const name = typeof message === "object" && message !== null ? own(message, "channel") : undefined;
      const data = typeof message === "object" && message !== null ? own(message, "data") : undefined;
      if (name === CONNECT_RESULT_CHANNEL && routes.connect !== undefined) return routes.connect(data, ports);
      closeAll(ports); // a project answer carries none; a terminal port has no consumer yet; a stray connect answer's is not ours
      if (name === PROJECT_RESULT_CHANNEL) for (const l of [...routes.projects]) l(data);
    } catch {
      closeAll(ports); // a message whose properties cannot be read settles nothing
    }
  });
  port.start();
  const link: Link = Object.freeze({ kind: "private" });
  routesOf.set(link, routes);
  return link;
}

/** The project bridge over the private port, or undefined without a preload. A window that cannot connect answers every action
 * `unavailable` itself, without asking main. */
export function preloadProjectBridge(link: Link | undefined): IAxisProjectBridge | undefined {
  if (link === undefined) return undefined;
  const routes = routesOf.get(link);
  const projectAction = routes === undefined ? undefined : preload("projectAction");
  if (routes === undefined || projectAction === undefined) {
    const listeners = new Set<(data: unknown) => void>();
    return Object.freeze({
      send(request: AxisOwnProjectRequest): void {
        const answer = Object.freeze({ nonce: request.nonce, outcome: "unavailable" });
        queueMicrotask(() => {
          for (const l of [...listeners]) l(answer);
        });
      },
      onAnswer(listener: (data: unknown) => void): () => void {
        const l = (data: unknown) => listener(data);
        listeners.add(l);
        return () => void listeners.delete(l);
      },
    });
  }
  const call = projectAction as unknown as ProjectAction;
  return Object.freeze({
    send(request: AxisOwnProjectRequest): void {
      if (request.action === "open") call(request.nonce, request.action, request.projectId);
      else call(request.nonce, request.action);
    },
    onAnswer(listener: (data: unknown) => void): () => void {
      const l = (data: unknown) => listener(data);
      routes.projects.add(l);
      return () => void routes.projects.delete(l);
    },
  });
}

/** The project actions' client over the private port, each nonce 16 random bytes; undefined without a preload. */
export function preloadProjectClient(link: Link | undefined): AxisOwnProjectClient | undefined {
  const bridge = preloadProjectBridge(link);
  return bridge === undefined ? undefined : new AxisOwnProjectClient(bridge, (n) => crypto.getRandomValues(new Uint8Array(n)));
}

/** A connect nonce: 16 random bytes as hex (main's pattern is [A-Za-z0-9-]{1,64}). */
const connectNonce = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
/** The reasons main may give, as the reconnecting client reads them (anything else is a plain refusal). */
const REASON = /^[a-z_]{1,40}$/;

/** The DOM port as the four calls the client makes; the port object never leaves this closure. Exported for the bridge's tests. */
export function wrapPort(port: MessagePort): IAxisRendererPort {
  const messages = new Set<(data: unknown) => void>();
  const closes = new Set<() => void>();
  let closed = false;
  const fireClose = () => {
    if (closed) return;
    closed = true;
    for (const h of [...closes]) h();
    messages.clear();
    closes.clear();
  };
  port.addEventListener("message", (event: MessageEvent) => {
    closeAll([...event.ports]); // a port inside a frame is never adopted
    if (!closed) for (const h of [...messages]) h(event.data);
  });
  port.addEventListener("close", fireClose);
  port.start();
  return Object.freeze({
    send(message: unknown): void {
      if (closed) throw new Error("closed");
      port.postMessage(message);
    },
    onMessage(handler: (data: unknown) => void): () => void {
      messages.add(handler);
      return () => void messages.delete(handler);
    },
    onClose(handler: () => void): () => void {
      closes.add(handler);
      return () => void closes.delete(handler);
    },
    close(): void {
      try {
        port.close();
      } finally {
        fireClose();
      }
    },
  });
}

/**
 * One connect: a fresh nonce, main's answer for it (once, on the private port), the port, the protocol's hello. One at a time.
 * Exported for the bridge's own tests (test/bridge-connect.test.ts) only: the app uses `preloadDaemonClient`, and only main.tsx
 * imports this file (pinned), so no renderer file can reach a connection through it.
 */
export function connectOnce(link: Link, connect: Connect, onClose: () => void): Promise<IAxisConnectedClient> {
  const routes = routesOf.get(link);
  if (routes === undefined) return Promise.reject(new Error("cannot_connect"));
  if (routes.connect !== undefined) return Promise.reject(new Error("busy"));
  const nonce = connectNonce();
  return new Promise<IAxisConnectedClient>((resolve, reject) => {
    const settle = () => {
      routes.connect = undefined;
      clearTimeout(timer);
    };
    // Main drops a stale document's connect without answering: the attempt ends at the welcome bound.
    const timer = setTimeout(() => {
      settle();
      reject(new Error("no_answer"));
    }, AXIS_WELCOME_TIMEOUT_MS);
    routes.connect = (data, ports) => {
      const answered = typeof data === "object" && data !== null ? own(data, "nonce") : undefined;
      if (answered !== nonce) return closeAll(ports); // not ours: a replay or a late answer
      settle();
      const error = own(data as object, "error");
      const keys = Object.keys(data as object).sort().join(",");
      if (error !== undefined) {
        closeAll(ports);
        return reject(new Error(typeof error === "string" && REASON.test(error) ? error : "refused"));
      }
      if (ports.length !== 1 || (keys !== "nonce,pty" && keys !== "nonce")) {
        closeAll(ports);
        return reject(new Error("bad_answer"));
      }
      const port = wrapPort(ports[0]!);
      port.onClose(onClose);
      AxisRendererPortClient.open(port, { contracts: AXIS_SHELL_CONTRACTS }).then(resolve, reject);
    };
    try {
      connect(nonce);
    } catch {
      settle();
      reject(new Error("refused"));
    }
  });
}

/**
 * The shell's daemon client over the private port, or undefined without a preload. It is the reconnecting client only: the
 * port and the port client stay inside this file; the app hands this object to its screens and to the module host, whose
 * per-module pair check is how a module reaches it (OS-7, OS-14a). A window that cannot connect gets the client that is down
 * at once and for good (`cannot_connect`); it never calls `axis.connect`.
 */
export function preloadDaemonClient(link: Link | undefined): IAxisDaemonClient | undefined {
  if (link === undefined) return undefined;
  const connect = preload("connect");
  if (!routesOf.has(link) || connect === undefined) return axisCannotConnectClient();
  const call = connect as unknown as Connect;
  return new AxisReconnectingDaemonClient({
    connect: (onClose) => connectOnce(link, call, onClose),
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    random: Math.random,
  });
}
