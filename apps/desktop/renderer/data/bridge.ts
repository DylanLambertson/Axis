// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's one bridge to the preload (OS-20 R1: the single PORT_MODULES entry; no other renderer file may read the
// preload's global, listen for messages or hold a port). It holds closures over the preload's `projectAction` and `connect`
// and ONE window message listener, which passes on only what main answered this page: a message whose source is this window,
// whose origin is the page's own, and whose channel is one of the two result channels. Everything else, and every port that
// arrives with it, is dropped (a port is closed).
// Only the renderer entry (main.tsx) imports this file (pinned in test/packages/renderer-boundary.test.mjs): any other
// importer could send main a bare request or hold the daemon connection.
//
// - Project actions (OS-9): main's answer is read strictly by @axis/shell-core's client (readOwnProjectAnswer); nothing here
//   reads or shows its text.
// - The daemon connection (OS-3.2b): `preloadDaemonClient` returns the shell's reconnecting client and nothing else. Each
//   attempt asks main for a port with a fresh nonce (16 random bytes, hex), one attempt at a time (from the ask to main's
//   answer; the protocol's hello over the port then runs within the reconnecting client's welcome bound); main's answer is accepted
//   once, for that nonce only, with exactly one port, and read through own data only. A refusal is its closed reason
//   (`stopped_<reason>` says why the service stopped); no answer within the welcome bound is a failed attempt (main drops a
//   stale document's connect silently). The port is wrapped here and the wrapper never hands it out; the renderer port client
//   speaks the protocol over it. Its close (a reload, a crash, a daemon restart: main's window.gone) reconnects.
//
// The preload re-posts main's connect answer to the whole page (window.postMessage with the port): every `message` listener in
// the page sees it, in whatever order, as it could call window.axis.connect itself and get its own port. That is no new
// exposure (RR-112: a script in the page is trusted code), and it is why this file closes every port that is not its own.
//
// What this is NOT: a security boundary. The preload exposes its functions to every script in the page and checks nothing
// itself (main checks the sender, the payload, one action per window and the bound id, and draws every dialog), so a script
// running in this window could call them or post a forged answer. This file and R1 are a source discipline that keeps the
// shell's own code to one reviewed path; they hold only because no untrusted script runs in the page, which the CSP
// (script-src 'self', no inline, no eval) and Trusted Types back at run time.
import { AXIS_SHELL_CONTRACTS, AXIS_WELCOME_TIMEOUT_MS, AxisOwnProjectClient, AxisReconnectingDaemonClient, AxisRendererPortClient, type AxisOwnProjectRequest, type IAxisConnectedClient, type IAxisDaemonClient, type IAxisProjectBridge, type IAxisRendererPort } from "@axis/shell-core";

/** The channels the preload re-posts main's answers on (apps/desktop/preload/preload.ts). */
export const PROJECT_RESULT_CHANNEL = "axis:projectActionResult";
export const CONNECT_RESULT_CHANNEL = "axis:connectResult";

type ProjectAction = (nonce: string, action: string, projectId?: string) => void;
export type Connect = (nonce: string) => void;

/** An own data property's value, or undefined (an accessor is never run). */
function own(value: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d !== undefined && "value" in d ? d.value : undefined;
}

/** The preload's function `name`, read once as an own data property, or undefined (no preload: the development bundle). */
function preload(name: string): ((...args: never[]) => void) | undefined {
  const api: unknown = (window as unknown as { readonly axis?: unknown }).axis;
  if (typeof api !== "object" || api === null) return undefined;
  const f = own(api, name);
  return typeof f === "function" ? (f as (...args: never[]) => void) : undefined;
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

/**
 * The one window listener: main's answers by channel; anything else (and any port it carries) is dropped. It is attached
 * while a project client listens, and from a page's first connect on for good, so a replayed, late or forged connect answer
 * always has its port closed; at most one at a time.
 */
interface Router {
  readonly projects: Set<(data: unknown) => void>;
  connect: ((data: unknown, ports: readonly MessagePort[]) => void) | undefined;
  connected: boolean;
  settle(): void;
}
const routers = new WeakMap<object, Router>();
function routerOf(): Router {
  const w = window;
  const have = routers.get(w);
  if (have !== undefined) return have;
  const origin = w.location.origin;
  let attached = false;
  const onMessage = (event: MessageEvent): void => {
    const ports = [...(event.ports ?? [])];
    if (event.source !== w || event.origin !== origin) return closeAll(ports);
    const message: unknown = event.data;
    try {
      const channel = typeof message === "object" && message !== null ? own(message, "channel") : undefined;
      const data = typeof message === "object" && message !== null ? own(message, "data") : undefined;
      if (channel === CONNECT_RESULT_CHANNEL && router.connect !== undefined) return router.connect(data, ports);
      closeAll(ports);
      if (channel === PROJECT_RESULT_CHANNEL) for (const l of [...router.projects]) l(data);
    } catch {
      closeAll(ports); // a message whose properties cannot be read settles nothing
    }
  };
  const router: Router = {
    projects: new Set(),
    connect: undefined,
    connected: false,
    settle() {
      const wanted = router.projects.size > 0 || router.connected;
      if (wanted && !attached) w.addEventListener("message", onMessage);
      if (!wanted && attached) w.removeEventListener("message", onMessage);
      attached = wanted;
    },
  };
  routers.set(w, router);
  return router;
}

/** The project bridge over the preload, or undefined when the page has none (the development bundle, a test page). */
export function preloadProjectBridge(): IAxisProjectBridge | undefined {
  const projectAction = preload("projectAction");
  if (projectAction === undefined) return undefined;
  const call = projectAction as unknown as ProjectAction;
  return Object.freeze({
    send(request: AxisOwnProjectRequest): void {
      if (request.action === "open") call(request.nonce, request.action, request.projectId);
      else call(request.nonce, request.action);
    },
    onAnswer(listener: (data: unknown) => void): () => void {
      const router = routerOf();
      const l = (data: unknown) => listener(data);
      router.projects.add(l);
      router.settle();
      return () => {
        router.projects.delete(l);
        router.settle();
      };
    },
  });
}

/** The project actions' client over the preload, each nonce 16 random bytes; undefined without a preload. */
export function preloadProjectClient(): AxisOwnProjectClient | undefined {
  const bridge = preloadProjectBridge();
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
 * One connect: a fresh nonce, main's answer for it (once), the port, the protocol's hello. One at a time. Exported for the
 * bridge's own tests (test/bridge-connect.test.ts) only: the app uses `preloadDaemonClient`, and only main.tsx imports this
 * file (pinned), so no renderer file can reach a connection through it.
 */
export function connectOnce(connect: Connect, onClose: () => void): Promise<IAxisConnectedClient> {
  const router = routerOf();
  if (router.connect !== undefined) return Promise.reject(new Error("busy"));
  router.connected = true;
  const nonce = connectNonce();
  return new Promise<IAxisConnectedClient>((resolve, reject) => {
    const settle = () => {
      router.connect = undefined;
      router.settle();
      clearTimeout(timer);
    };
    // Main drops a stale document's connect without answering: the attempt ends at the welcome bound.
    const timer = setTimeout(() => {
      settle();
      reject(new Error("no_answer"));
    }, AXIS_WELCOME_TIMEOUT_MS);
    router.connect = (data, ports) => {
      const answered = typeof data === "object" && data !== null ? own(data, "nonce") : undefined;
      if (answered !== nonce) return closeAll(ports); // not ours: a replay, a late answer or a forgery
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
    router.settle();
    try {
      connect(nonce);
    } catch {
      settle();
      reject(new Error("refused"));
    }
  });
}

/**
 * The shell's daemon client over the preload, or undefined without a preload. It is the reconnecting client only: the
 * port and the port client stay inside this file; the app hands this object to its screens and to the module host, whose
 * per-module pair check is how a module reaches it (OS-7, OS-14a).
 */
export function preloadDaemonClient(): IAxisDaemonClient | undefined {
  const connect = preload("connect");
  if (connect === undefined) return undefined;
  const call = connect as unknown as Connect;
  return new AxisReconnectingDaemonClient({
    connect: (onClose) => connectOnce(call, onClose),
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    random: Math.random,
  });
}
