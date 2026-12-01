// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The one fixed preload of the own shell (ADR 0011 Decision 2, "One preload, fixed and small"). It exposes exactly one frozen
// global, `axis`, with five functions: four each send one fixed channel (no `ipcRenderer`, no channel argument, no generic
// send), and `private` sends nothing. Main checks every sender and parses every payload (@axis/desktop-main); this file only
// shapes the call. test/preload-pin.test.ts pins this source against the contract; change both together.
//
// Main's answers on the three reply channels never travel as window messages (every window `message` listener in the page would
// see their ports: the daemon's, each terminal's). They go on ONE private port (docs/design/renderer-lockdown.md):
// - `private()` returns a nonce (16 random bytes, hex) on its first call and undefined on every later one; the renderer entry
//   calls it as its first statement, before any module chunk can load;
// - the entry posts `{ channel: "axis:private", nonce }` to its own window with one port; this listener (the preload's,
//   attached before any page script runs) adopts that port once, only from this window and origin, only for that nonce;
// - every answer goes on that port with its ports; until it is adopted, at most 8 answers wait, and an answer beyond them has
//   its ports closed. The page going away (a reload) closes the port and every waiting port: the new document gets a new
//   preload and a fresh handoff.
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

window.addEventListener("message", (event: MessageEvent) => {
  if (gone || port !== undefined || nonce === undefined || event.source !== window || event.origin !== window.location.origin) return;
  const message: unknown = event.data;
  if (typeof message !== "object" || message === null || event.ports.length !== 1) return;
  const { channel, nonce: answered } = message as { readonly channel?: unknown; readonly nonce?: unknown };
  if (channel !== "axis:private" || answered !== nonce) return;
  const adopted = event.ports[0]!;
  port = adopted;
  for (const a of waiting) adopted.postMessage({ channel: a.channel, data: a.data }, a.ports);
  waiting = [];
});

window.addEventListener("pagehide", () => {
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
