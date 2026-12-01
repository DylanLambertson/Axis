// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The private port handoff (docs/design/renderer-lockdown.md): the first of the entry's own code that runs. The entry (main.tsx)
// imports this module first and this module imports nothing, so it is evaluated before React, the UI packages, the bridge and
// any module (pinned: test/entry-handoff.test.mjs, on the built bundle too). As it is evaluated, `link` is made:
// - it takes the preload's one-shot nonce (`axis.private()`), makes a MessageChannel, and posts `{ channel: "axis:private",
//   nonce }` to this window with port2. The preload's capture-phase listener (attached before any page script) stops that
//   message from reaching any other listener in the page and adopts port2 once; it then acknowledges on the port
//   (`axis:private-ready`) and sends main's answers on it, and only on it;
// - port1 never leaves this file: the routes below are its only reader, and the link is an opaque frozen token. Only main.tsx and
//   data/bridge.ts import this file (pinned);
// - when the handoff cannot be made (no `private`, a nonce of the wrong shape, a channel or post that throws), the link says the
//   window cannot connect, for good. There is no other path (no window `message` listener anywhere in the renderer's bridge).
// This module has no imports on purpose: an import would be evaluated first.

/** The handoff's channel and the preload's acknowledgement (PRIVATE_CHANNEL, PRIVATE_READY_CHANNEL of @axis/desktop-main). */
export const PRIVATE_CHANNEL = "axis:private";
export const PRIVATE_READY_CHANNEL = "axis:private-ready";
/** The channels of main's answers on the private port (apps/desktop/preload/preload.ts). */
export const PROJECT_RESULT_CHANNEL = "axis:projectActionResult";
export const CONNECT_RESULT_CHANNEL = "axis:connectResult";
export const TERMINAL_RESULT_CHANNEL = "axis:terminalPortResult";
/** The preload's handoff nonce: 16 random bytes, hex (PRIVATE_NONCE of @axis/desktop-main; equal by test). */
const PRIVATE_NONCE = /^[0-9a-f]{32}$/;

/** An own data property's value, or undefined (an accessor is never run). */
export function own(value: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d !== undefined && "value" in d ? d.value : undefined;
}

export const closeAll = (ports: readonly MessagePort[]): void => {
  for (const p of ports) {
    try {
      p.close();
    } catch {
      // already closed
    }
  }
};

/** The preload's global, or undefined (no preload: the development bundle, a test page). */
export function preloadApi(): object | undefined {
  const api: unknown = (window as unknown as { readonly axis?: unknown }).axis;
  return typeof api === "object" && api !== null ? api : undefined;
}

/** What the private port routes to: the project listeners, the one connect attempt waiting (if any), and the acknowledgement. */
export interface Routes {
  readonly projects: Set<(data: unknown) => void>;
  connect: ((data: unknown, ports: readonly MessagePort[]) => void) | undefined;
  /** The preload acknowledged the adoption. */
  ready: boolean;
  readonly whenReady: Set<() => void>;
}

/** The entry's link to the preload: an opaque frozen token. `cannot` when the handoff could not be made. */
export type Link = { readonly kind: "private" } | { readonly kind: "cannot" };
const routesOf = new WeakMap<Link, Routes>();
const CANNOT: Link = Object.freeze({ kind: "cannot" });

/** The routes of a link that made its handoff; undefined for none, or for a window that cannot connect. */
export const routesOfLink = (link: Link | undefined): Routes | undefined => (link === undefined ? undefined : routesOf.get(link));

/**
 * The handoff. Undefined without a preload (the development bundle). Otherwise the link: the private port is set up (port1 kept
 * here, port2 posted to this window with the preload's nonce), or the window cannot connect. Exported for the bridge's tests,
 * which make it on a fake page; the page itself uses `link`.
 */
export function handoff(): Link | undefined {
  const api = preloadApi();
  if (api === undefined) return undefined;
  let port: MessagePort;
  try {
    const give = own(api, "private");
    const nonce: unknown = typeof give === "function" ? (give as () => unknown)() : undefined;
    if (typeof nonce !== "string" || !PRIVATE_NONCE.test(nonce)) return CANNOT;
    const w = window;
    const channel = new MessageChannel();
    w.postMessage({ channel: PRIVATE_CHANNEL, nonce }, w.location.origin, [channel.port2]);
    port = channel.port1;
  } catch {
    return CANNOT; // a private() that throws, or a channel or post that cannot be made: never a blank page
  }
  const routes: Routes = { projects: new Set(), connect: undefined, ready: false, whenReady: new Set() };
  port.addEventListener("message", (event: MessageEvent) => {
    const ports = [...(event.ports ?? [])];
    const message: unknown = event.data;
    const name = typeof message === "object" && message !== null ? own(message, "channel") : undefined;
    const data = typeof message === "object" && message !== null ? own(message, "data") : undefined;
    if (name === CONNECT_RESULT_CHANNEL && routes.connect !== undefined) return routes.connect(data, ports);
    closeAll(ports); // a project answer and the acknowledgement carry none; a terminal port has no consumer yet; a stray connect answer's is not ours
    if (name === PRIVATE_READY_CHANNEL && !routes.ready) {
      routes.ready = true;
      for (const f of [...routes.whenReady]) f();
      routes.whenReady.clear();
    }
    if (name === PROJECT_RESULT_CHANNEL) for (const l of [...routes.projects]) l(data);
  });
  port.start();
  const link: Link = Object.freeze({ kind: "private" });
  routesOf.set(link, routes);
  return link;
}

/** The page's link, made as this module is evaluated (none outside a page: a test imports the module without a window). */
export const link: Link | undefined = typeof window === "undefined" ? undefined : handoff();
