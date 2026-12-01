// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The one fixed preload of the own shell (ADR 0011 Decision 2, "One preload, fixed and small"). It exposes exactly one frozen
// global, `axis`, with five functions: four each send one fixed channel (no `ipcRenderer`, no channel argument, no generic
// send), and `private` sends nothing. Main checks every sender and parses every payload (@axis/desktop-main); this file only
// shapes the call. test/preload-pin.test.mjs pins this source against the contract; change both together.
//
// Main's answers on the three reply channels never travel as window messages (every window `message` listener in the page would
// see their ports: the daemon's, each terminal's). They go on ONE private port (docs/design/renderer-lockdown.md):
// - `private()` returns a nonce (16 random bytes, hex) on its first call and undefined on every later one; the renderer's
//   handoff module (renderer/data/handoff.ts, the entry's first import) calls it before any other page code runs;
// - the page posts `{ channel: "axis:private", nonce }` to its own window with one port. This listener (the preload's, attached
//   before any page script runs, in the capture phase) stops every `axis:private` message from reaching any other listener in
//   the page, then adopts the port once: only a trusted event, only from this window and origin, only with exactly one port,
//   only for that nonce. It stays attached and ignores everything after the adoption;
// - on adoption it first acknowledges on the port (`axis:private-ready`: the page treats no ack within its bound as "cannot
//   connect"), then sends every waiting answer; every later answer goes on that port with its ports. Until the adoption at most
//   8 answers wait, and an answer beyond them has its ports closed;
// - the page going away (a trusted `pagehide`: a script's synthetic one is ignored) closes the port and every waiting port, and
//   nothing is delivered after it: a reload is a new document, a new preload and a fresh handoff.
import { contextBridge, ipcRenderer } from "electron";

type Answer = { readonly channel: string; readonly data: unknown; readonly ports: MessagePort[] };

let nonce: string | undefined;
let port: MessagePort | undefined;
let gone = false;
let waiting: Answer[] = [];

const closeAll = (ports: readonly MessagePort[]): void => {
  for (const p of ports) p.close();
};

for (const channel of ["axis:connectResult", "axis:projectActionResult", "axis:terminalPortResult"]) {
  ipcRenderer.on(channel, (event, data: unknown) => {
    const ports = [...event.ports];
    if (gone) closeAll(ports);
    else if (port !== undefined) port.postMessage({ channel, data }, ports);
    else if (waiting.length < 8) waiting.push({ channel, data, ports });
    else closeAll(ports);
  });
}

window.addEventListener(
  "message",
  (event: MessageEvent) => {
    const message: unknown = event.data;
    if (typeof message !== "object" || message === null) return;
    const { channel, nonce: answered } = message as { readonly channel?: unknown; readonly nonce?: unknown };
    if (channel !== "axis:private") return;
    event.stopImmediatePropagation();
    if (!event.isTrusted || gone || port !== undefined || nonce === undefined || event.source !== window || event.origin !== window.location.origin) return;
    if (event.ports.length !== 1 || answered !== nonce) return;
    const adopted = event.ports[0]!;
    port = adopted;
    adopted.postMessage({ channel: "axis:private-ready", data: null }, []);
    for (const a of waiting) adopted.postMessage({ channel: a.channel, data: a.data }, a.ports);
    waiting = [];
  },
  true,
);

window.addEventListener("pagehide", (event: Event) => {
  if (!event.isTrusted) return;
  gone = true;
  port?.close();
  for (const a of waiting) closeAll(a.ports);
  waiting = [];
});

const api = Object.freeze({
  connect: (nonce: unknown): void => ipcRenderer.send("axis:connect", nonce),
  projectAction: (nonce: unknown, action: unknown, projectId?: unknown): void =>
    ipcRenderer.send("axis:projectAction", projectId === undefined ? { nonce, action } : { nonce, action, projectId }),
  terminalPort: (nonce: unknown, terminalId: unknown): void => ipcRenderer.send("axis:terminalPort", { nonce, terminalId }),
  openExternal: (url: unknown): Promise<unknown> => ipcRenderer.invoke("axis:openExternal", { url }),
  private: (): string | undefined => {
    if (nonce !== undefined) return undefined;
    nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    return nonce;
  },
});

contextBridge.exposeInMainWorld("axis", api);
