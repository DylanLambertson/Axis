// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The chain a module's call takes in the product, end to end on the REAL daemon host (the composed slice host in a child
// process, on git fixtures): the SDK's ModuleHost -> the core's createModuleSend (the module's pairs, its 4 in flight) ->
// the reconnecting client -> the renderer's port client (the welcome's maxInFlight, 16 on the real daemon) -> the daemon.
// The port records every frame each way, so a test can count what reached the wire.
import { ModuleHost, registerModules } from "@axis/shell-sdk";
import { AXIS_SHELL_CONTRACTS, AxisReconnectingDaemonClient, AxisRendererPortClient, createModuleSend, createModulesBudget, isUsable } from "@axis/shell-core";
import { manifest as filesManifest } from "../../packages/module-files/dist/src/manifest.js";

/** A host connection as the renderer's port, recording what was sent and received. */
export function recordingPort(conn) {
  const messages = new Set();
  const closes = new Set();
  const sent = [];
  const received = [];
  let closed = false;
  conn.onMessage((m) => { received.push(m); for (const h of [...messages]) h(m); });
  conn.onClose(() => { closed = true; for (const h of [...closes]) h(); });
  return {
    sent,
    received,
    port: {
      send: (m) => { if (closed) throw new Error("closed"); sent.push(m); conn.send(m); },
      onMessage: (h) => (messages.add(h), () => messages.delete(h)),
      onClose: (h) => (closes.add(h), () => closes.delete(h)),
      close: () => { if (!closed) { closed = true; conn.close(); for (const h of [...closes]) h(); } },
    },
  };
}

/** Polls `ok()` every 10 ms for up to `ms`. */
export async function until(ok, ms = 10_000, what = "the condition") {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * The reconnecting client over one real connection of window `windowId`, and `count` modules (the files module's manifest
 * under ids axis.files, axis.m1, ...) activated on one ModuleHost. Returns their contexts and the wire.
 */
export async function chain(sup, { windowId = "win-1", count = 1 } = {}) {
  const wires = [];
  const client = new AxisReconnectingDaemonClient({
    connect: async (onClose) => {
      const w = recordingPort(sup.connect(sup.attest({ windowId })));
      wires.push(w);
      w.port.onClose(onClose);
      return AxisRendererPortClient.open(w.port, { contracts: AXIS_SHELL_CONTRACTS });
    },
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h) },
    random: Math.random,
  });
  await until(() => isUsable(client.status), 15_000, "the client to connect");
  const manifests = Array.from({ length: count }, (_, i) => ({ ...structuredClone(filesManifest), id: i === 0 ? "axis.files" : `axis.m${i}` }));
  const contexts = new Array(count);
  const reg = registerModules(manifests.map((m, i) => ({ manifest: m, load: async () => ({ activate: (ctx) => void (contexts[i] = ctx) }) })), new Set(manifests.map((m) => m.id)));
  const shared = createModulesBudget(); // one budget all the modules share, as useModules.ts makes it
  const sends = new Map(manifests.map((m) => [m.id, createModuleSend(client, new Set(Object.entries(m.requires.contracts).flatMap(([c, ms]) => ms.map((x) => `${c} ${x}`))), { shared })]));
  const host = new ModuleHost(reg.modules, {
    send: (contract, method, params, signal, moduleId) => sends.get(moduleId)(contract, method, params, signal),
    registerCommand: () => ({ dispose() {} }),
    navigate() {},
    enabled: () => true,
    report() {},
    ui: Object.freeze({}),
  });
  for (const m of manifests) if ((await host.use(m.id)) !== "active") throw new Error(`${m.id} did not activate`);
  return { client, host, contexts, wires, wire: () => wires[wires.length - 1], dispose: () => { host.dispose(); client.dispose(); } };
}

/** The request frames sent on a wire (each has an `id`), and the cancel frames (each `{ cancel: id }`). */
export const requests = (w) => w.sent.filter((m) => typeof m?.id === "string" && m.method !== undefined);
export const cancels = (w) => w.sent.filter((m) => m?.cancel !== undefined).map((m) => m.cancel);
/** Answers received for `id` (anything naming it that is not an event). */
export const answersFor = (w, id) => w.received.filter((m) => m?.id === id).length;
