// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The connect probe (smoke/connect.test.mjs, OS-3.2): with AXIS_DESKTOP_SMOKE=connect in an UNPACKAGED build, main drives the
// app window's page through its own preload API only (`window.axis`, from the page's main world): no main-side connect hook.
// It connects and speaks the protocol's hello over the port; reloads the window while the OLD document asks to connect from its
// pagehide (which must be dropped as a stale document); asks for a terminal port and a project action (both not available until
// their tickets); crashes the renderer (which must end the epoch and send window.gone) and connects again from the new
// document. Then main prints one line `AXIS_DESKTOP_CONNECT <json>` and quits. A packaged build never runs it.

export const CONNECT_MARKER = "AXIS_DESKTOP_CONNECT";

/** Evaluated in the page's main world: one connect and the protocol's hello over the port it brings. */
export const pageConnect = (nonce: string): string => `new Promise((res) => {
  const n = ${JSON.stringify(nonce)};
  const t = setTimeout(() => res({ timeout: true }), 15000);
  addEventListener("message", (e) => {
    const d = e.data;
    if (!d || d.channel !== "axis:connectResult" || !d.data || d.data.nonce !== n) return;
    const port = e.ports[0];
    if (!port) { clearTimeout(t); res({ error: d.data.error === undefined ? "no_port" : d.data.error }); return; }
    port.onmessage = (m) => {
      clearTimeout(t);
      const v = typeof m.data === "string" ? JSON.parse(m.data) : m.data;
      res({ reply: v && v.type, protocolVersion: v && v.protocolVersion, contracts: v && v.contracts, pty: d.data.pty });
      port.close();
    };
    port.start();
    port.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: "axis.projects", versions: [1] }] });
  });
  window.axis.connect(n);
})`;

/** Evaluated in the page: the two channels that are closed until their tickets. */
export const PAGE_CLOSED_CHANNELS = `new Promise((res) => {
  const got = {};
  const t = setTimeout(() => res(got), 5000);
  addEventListener("message", (e) => {
    const d = e.data;
    if (!d || !d.data) return;
    if (d.channel === "axis:terminalPortResult" && d.data.nonce === "t1") got.terminalPort = d.data.error;
    if (d.channel === "axis:projectActionResult" && d.data.nonce === "p1") got.projectAction = d.data.error;
    if (got.terminalPort !== undefined && got.projectAction !== undefined) { clearTimeout(t); res(got); }
  });
  window.axis.terminalPort("t1", "term-1");
  window.axis.projectAction("p1", "add");
})`;

/** Evaluated in the page: the document asks to connect again as it is unloaded (its request reaches main after the reload began). */
export const PAGE_STALE_ON_PAGEHIDE = `addEventListener("pagehide", () => window.axis.connect("stale-1")); true`;

export interface ConnectProbeContents {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  reload(): void;
  forcefullyCrashRenderer(): void;
  once(event: "did-finish-load", listener: () => void): unknown;
}

export interface ConnectProbeDeps {
  readonly contents: ConnectProbeContents;
  /** The daemon is running. */
  readonly daemonReady: () => boolean;
  /** Main's closed ipc and lifetime events so far (window-lifetime.ts, renderer-ipc.ts). */
  readonly events: () => ReadonlyArray<Record<string, unknown>>;
  readonly wait: (ms: number) => Promise<void>;
}

export async function runConnectProbe(deps: ConnectProbeDeps): Promise<Record<string, unknown>> {
  const { contents, wait } = deps;
  const r: Record<string, unknown> = {};
  const until = async (cond: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await wait(100);
    return cond();
  };
  const loaded = (): Promise<void> => new Promise<void>((resolve) => void contents.once("did-finish-load", () => resolve()));
  r.daemonReady = await until(deps.daemonReady, 60_000);
  r.first = await contents.executeJavaScript(pageConnect("first"));
  await contents.executeJavaScript(PAGE_STALE_ON_PAGEHIDE);
  const reloaded = loaded();
  contents.reload();
  await reloaded;
  r.afterReload = await contents.executeJavaScript(pageConnect("second"));
  r.closedChannels = await contents.executeJavaScript(PAGE_CLOSED_CHANNELS);
  const crashedAt = deps.events().length;
  contents.forcefullyCrashRenderer();
  await until(() => deps.events().slice(crashedAt).some((e) => e["kind"] === "window_gone"), 10_000);
  const again = loaded();
  contents.reload();
  await again;
  r.afterCrash = await contents.executeJavaScript(pageConnect("third"));
  await wait(300);
  r.events = deps.events();
  return r;
}
