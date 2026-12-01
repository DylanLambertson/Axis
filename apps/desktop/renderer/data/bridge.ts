// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's one bridge to the preload (OS-20 R1: the single PORT_MODULES entry; no other renderer file may read the
// preload's global, listen for messages or hold a port). Only the renderer entry (main.tsx) imports this file (pinned in
// test/packages/renderer-boundary.test.mjs): any other importer could send main a bare request or hold the daemon connection.
//
// The private port (docs/design/renderer-lockdown.md). Main's answers never travel as window messages, where every window
// `message` listener in the page would see their ports (the daemon's, each terminal's). The handoff is made by data/handoff.ts,
// the entry's first import and the first page code that runs; this file reads main's answers only through its routes. It has no
// window `message` listener and posts no window message (pinned): there is no fallback. A connect waits for the preload's
// acknowledgement of the handoff (at most HANDOFF_READY_MS) before it asks main; with none, the attempt fails as the closed
// `cannot_connect` (said at once, without asking main; a later attempt checks again, still without asking main). When the
// handoff could not be made at all, the window cannot connect, for good: the daemon client is down at once (`cannot_connect`, no
// retry, `axis.connect` never called) and every project action is answered `unavailable` without asking main.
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
import { closeAll, own, preloadApi, routesOfLink, type Link, type Routes } from "./handoff.js";

export type { Link } from "./handoff.js";

type ProjectAction = (nonce: string, action: string, projectId?: string) => void;
export type Connect = (nonce: string) => void;

/** How long a connect waits for the preload's acknowledgement of the handoff before the window says it cannot connect. */
export const HANDOFF_READY_MS = 5_000;

/** The preload's function `name`, read once as an own data property, or undefined. */
function preload(name: string): ((...args: never[]) => unknown) | undefined {
  const api = preloadApi();
  if (api === undefined) return undefined;
  const f = own(api, name);
  return typeof f === "function" ? (f as (...args: never[]) => unknown) : undefined;
}

/** The project bridge over the private port, or undefined without a preload. A window that cannot connect answers every action
 * `unavailable` itself, without asking main. */
export function preloadProjectBridge(link: Link | undefined): IAxisProjectBridge | undefined {
  if (link === undefined) return undefined;
  const routes = routesOfLink(link);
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
  const routes = routesOfLink(link);
  if (routes === undefined) return Promise.reject(new Error("cannot_connect"));
  if (routes.connect !== undefined) return Promise.reject(new Error("busy"));
  if (routes.ready) return attempt(routes, connect, onClose);
  // The attempt holds the slot from here; until its nonce is sent, any connect answer is not ours.
  routes.connect = (_data, ports) => closeAll(ports);
  const ready = new Promise<boolean>((resolve) => {
    const done = (): void => {
      clearTimeout(bound);
      resolve(true);
    };
    const bound = setTimeout(() => {
      routes.whenReady.delete(done);
      resolve(false);
    }, HANDOFF_READY_MS);
    routes.whenReady.add(done);
  });
  return ready.then((adopted) => {
    routes.connect = undefined;
    if (adopted) return attempt(routes, connect, onClose);
    // The preload never acknowledged the handoff: main is not asked (its answer would wait in the preload, or go nowhere).
    throw new Error("stopped_cannot_connect");
  });
}

/** One attempt on an acknowledged private port: a fresh nonce, main's answer for it (once), the port, the protocol's hello. */
function attempt(routes: Routes, connect: Connect, onClose: () => void): Promise<IAxisConnectedClient> {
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
        // `cannot_connect` is this window's own reason, never main's.
        return reject(new Error(typeof error === "string" && REASON.test(error) && error !== "stopped_cannot_connect" ? error : "refused"));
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
  if (routesOfLink(link) === undefined || connect === undefined) return axisCannotConnectClient();
  const call = connect as unknown as Connect;
  return new AxisReconnectingDaemonClient({
    connect: (onClose) => connectOnce(link, call, onClose),
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    random: Math.random,
  });
}
