// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The private port smoke's page entry (private-port.test.mjs; built with the product's renderer options, never part of a
// product bundle). Like the product entry (renderer/main.tsx), its FIRST import is the handoff module. Then a hostile static
// import (private-port-static.ts) adds window `message` listeners at its evaluation, and this page adds one synchronously: both
// are in place before the handoff's message is delivered, and must see nothing of it (the preload stops it). Then, by the
// location's fragment:
// - `late`: a module-like chunk (private-port-hostile.ts) that adds window `message` listeners loads, THEN the page connects
//   through the real bridge and asks for a terminal port;
// - `early`: the hostile chunk's import starts at once, and the page connects without waiting for it, so the chunk evaluates
//   while the handoff and main's answers are in flight;
// - `pagehide`: a script dispatches a synthetic `pagehide` first (the preload must ignore it), then the page connects;
// - `control`: the hostile chunk loads, then the page posts a port as a window message, as the preload did before the private
//   port: every hostile listener must see that one (the check is not vacuous).
// The page's title reports what the hostile listeners saw.
import { link } from "../renderer/data/handoff.js";
import { staticSeen } from "./private-port-static.js";
import { connectOnce } from "../renderer/data/bridge.js";

const syncSeen: Array<{ readonly ports: number }> = [];
window.addEventListener("message", (e) => syncSeen.push({ ports: e.ports.length }), true);

type Seen = ReadonlyArray<{ readonly ports: number; readonly channel: unknown }>;
type Hostile = { readonly seen: () => Seen };
const variant = window.location.hash.slice(1);
const axis = (window as unknown as { readonly axis: { connect(n: string): void; terminalPort(n: string, id: string): void } }).axis;
const report = (r: unknown): void => {
  document.title = `AXIS_PRIVATE:${JSON.stringify(r)}`;
};
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run(): Promise<void> {
  const early: Promise<Hostile> | undefined = variant === "early" ? import("./private-port-hostile.js") : undefined;
  if (link?.kind !== "private") return report({ error: `link ${String(link?.kind)}` });
  if (variant === "pagehide") window.dispatchEvent(new Event("pagehide"));
  const hostile = early ?? (await import("./private-port-hostile.js"));
  if (variant === "control") {
    const mc = new MessageChannel();
    window.postMessage({ channel: "axis:connectResult", data: {} }, window.location.origin, [mc.port2]);
    await settle(200);
    return report({ seen: (await hostile).seen(), staticSeen: staticSeen(), syncSeen });
  }
  const client = await connectOnce(link, (n) => axis.connect(n), () => undefined);
  axis.terminalPort("term-nonce", "term-1");
  await settle(500);
  report({ connected: typeof client.call === "function", seen: (await hostile).seen(), staticSeen: staticSeen(), syncSeen });
}
run().catch((e: unknown) => report({ error: String(e) }));
