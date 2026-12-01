// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A smoke-only page (OS-3.2b), built by files.test.mjs with the product's renderer options and opened by files-probe.cjs:
// the per-call cancel in CHROMIUM's realm, through the real chain (the SDK's ModuleHost, createModuleSend, the reconnecting
// client, the renderer port client) to a fake daemon at the other end of a MessageChannel. It records:
// - a real abort mid-call: the module's E_CANCELLED, and exactly one cancel frame for that call's id on the wire;
// - a Proxy around a real AbortSignal as the signal: refused E_INVALID_ARGUMENT (Chromium's WebIDL brand check);
// - a signal from another realm (an about:blank iframe's AbortController, if the page's CSP lets the frame exist): what the
//   brand check and AbortSignal.any do with it, and that its abort still cancels the call.
// The outcome is put on window.__axisCancelProbe. Never in a product bundle.
import { ModuleHost, registerModules, type ModuleContext } from "@axis/shell-sdk";
import { AXIS_SHELL_CONTRACTS, AxisReconnectingDaemonClient, AxisRendererPortClient, createModuleSend, createModulesBudget, isUsable, type IAxisRendererPort } from "@axis/shell-core";

const WELCOME = { type: "welcome", protocolVersion: 1, contracts: [{ id: "axis.projects", version: 1 }], limits: { maxMessageBytes: 1_048_576, maxInFlight: 16, maxTimeoutMs: 30_000 } };
const wire = { requests: [] as string[], cancels: [] as string[], held: new Set<string>() };
let holding = false;

function fakeDaemon(port: MessagePort): void {
  port.onmessage = (e: MessageEvent) => {
    const m = e.data as { type?: string; id?: string; cancel?: string };
    if (m.type === "hello") return port.postMessage(WELCOME);
    if (typeof m.cancel === "string") return void wire.cancels.push(m.cancel);
    if (typeof m.id === "string") {
      wire.requests.push(m.id);
      if (holding) wire.held.add(m.id);
      else port.postMessage({ v: 1, id: m.id, ok: true, result: { projects: [] } });
    }
  };
}

function adapter(port: MessagePort): IAxisRendererPort {
  return {
    send: (m) => port.postMessage(m),
    onMessage: (h) => {
      const l = (e: MessageEvent) => h(e.data);
      port.addEventListener("message", l);
      port.start();
      return () => port.removeEventListener("message", l);
    },
    onClose: () => () => undefined,
    close: () => port.close(),
  };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e as { code?: string }).code ?? "other");

async function run(): Promise<Record<string, unknown>> {
  const channel = new MessageChannel();
  fakeDaemon(channel.port2);
  const client = new AxisReconnectingDaemonClient({
    connect: () => AxisRendererPortClient.open(adapter(channel.port1), { contracts: AXIS_SHELL_CONTRACTS }),
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    random: Math.random,
  });
  for (let i = 0; i < 200 && !isUsable(client.status); i++) await tick();
  const manifest = { manifestVersion: 1, id: "axis.probe", version: "0.1.0", title: "probe", requires: { contracts: { "axis.projects/1": ["list"] } }, contributes: {} };
  let ctx: ModuleContext | undefined;
  const reg = registerModules([{ manifest, load: async () => ({ activate: (c: ModuleContext) => void (ctx = c) }) }], new Set([manifest.id]));
  const send = createModuleSend(client, new Set(["axis.projects/1 list"]), { shared: createModulesBudget() });
  const host = new ModuleHost(reg.modules, { send: (c, m, p, s) => send(c, m, p, s), registerCommand: () => ({ dispose() {} }), navigate() {}, enabled: () => true, report() {}, ui: Object.freeze({}) });
  const state = await host.use("axis.probe");
  if (ctx === undefined) return { state };
  const list = (signal?: AbortSignal) => ctx!.daemon.request("axis.projects/1", "list", {}, signal === undefined ? undefined : { signal });
  const out: Record<string, unknown> = { state, plain: await code(list()) };
  // A real abort mid-call.
  holding = true;
  const ac = new AbortController();
  const call = list(ac.signal);
  await tick();
  const id = wire.requests.at(-1);
  ac.abort();
  out.aborted = await code(call);
  await tick(100);
  out.cancelFrames = wire.cancels.filter((c) => c === id).length;
  // A Proxy around a real signal.
  out.proxy = await code(list(new Proxy(new AbortController().signal, {})));
  // Another realm's signal, if the frame exists under the page's CSP.
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const Other = (frame.contentWindow as (Window & { AbortController?: typeof AbortController }) | null)?.AbortController;
  if (Other === undefined) out.crossRealm = "no frame";
  else {
    const oc = new Other();
    const before = wire.cancels.length;
    const other = list(oc.signal);
    await tick();
    oc.abort();
    out.crossRealm = await code(other);
    await tick(100);
    out.crossRealmCancels = wire.cancels.length - before;
  }
  holding = false;
  out.connected = isUsable(client.status);
  return out;
}

run().then(
  (r) => void ((window as { __axisCancelProbe?: unknown }).__axisCancelProbe = r),
  (e: unknown) => void ((window as { __axisCancelProbe?: unknown }).__axisCancelProbe = { error: String(e) }),
);
