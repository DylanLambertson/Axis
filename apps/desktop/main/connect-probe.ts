// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The connect probe (smoke/connect.test.mjs, OS-3.2): with AXIS_DESKTOP_SMOKE=connect in an UNPACKAGED probe app (a smoke
// bundle whose renderer is the probe page: smoke/probe-app.mjs), main drives the window's page through its own preload API only
// (`window.axis`, from the page's main world, with the document's own private port handoff): no main-side connect hook.
// It connects and speaks the protocol's hello over the port; reloads the window while the OLD document asks to connect from its
// pagehide (which must be dropped as a stale document); asks for a terminal port and a project action (both not available until
// their tickets); crashes the renderer (which must end the epoch and send window.gone) and connects again from the new
// document. Then main prints one line `AXIS_DESKTOP_CONNECT <json>` and quits. A packaged build never runs it.

export const CONNECT_MARKER = "AXIS_DESKTOP_CONNECT";

/**
 * Page code shared by the probes (this one, tier4-probe.ts, projects-probe.ts). They run on the probe page (smoke/probe-page.ts),
 * which makes no handoff of its own: the first probe script in a document makes the document's one handoff, as the product
 * entry does (the preload's one-shot `private()`, a MessageChannel, port2 posted to the window on `axis:private`), and keeps
 * port1. Main's answers arrive on it only; each is re-dispatched as an `answer` event ({ channel, data, ports }) on
 * `window.__axisAnswers`, which every probe script in the document listens on. A reload is a new document and a new handoff.
 */
export const PROBE_PRIVATE = `if (window.__axisAnswers === undefined) {
    const nonce = window.axis.private();
    const channel = new MessageChannel();
    const answers = new EventTarget();
    channel.port1.onmessage = (e) => answers.dispatchEvent(new CustomEvent("answer", { detail: { channel: e.data && e.data.channel, data: e.data && e.data.data, ports: [...e.ports] } }));
    window.postMessage({ channel: "axis:private", nonce }, window.location.origin, [channel.port2]);
    window.__axisAnswers = answers;
  }
  const answers = window.__axisAnswers;`;

/**
 * Evaluated in the probe page's main world: one connect and the protocol's hello over the port it brings, read on the
 * document's private port (PROBE_PRIVATE).
 */
export const pageConnect = (nonce: string, keep = false): string => `new Promise((res) => {
  const n = ${JSON.stringify(nonce)};
  ${PROBE_PRIVATE}
  const t = setTimeout(() => res({ timeout: true }), 15000);
  answers.addEventListener("answer", function on(e) {
    const d = e.detail;
    if (d.channel !== "axis:connectResult" || !d.data || d.data.nonce !== n) return;
    answers.removeEventListener("answer", on);
    const port = d.ports[0];
    if (!port) { clearTimeout(t); res({ error: d.data.error === undefined ? "no_port" : d.data.error }); return; }
    port.onmessage = (m) => {
      clearTimeout(t);
      const v = typeof m.data === "string" ? JSON.parse(m.data) : m.data;
      res({ reply: v && v.type, protocolVersion: v && v.protocolVersion, contracts: v && v.contracts, pty: d.data.pty });
      if (${keep}) { window.__axisKept = port; port.onmessage = (k) => { window.__axisKeptReplies = (window.__axisKeptReplies || 0) + 1; }; port.addEventListener("close", () => (window.__axisKeptClosed = true)); }
      else port.close();
    };
    port.start();
    port.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: "axis.projects", versions: [1] }] });
  });
  window.axis.connect(n);
})`;

/** Evaluated in the page: the terminal channel (closed until DC-3b) and a project status (OS-3b: an unbound window has no folder). */
export const PAGE_CLOSED_CHANNELS = `new Promise((res) => {
  const got = {};
  ${PROBE_PRIVATE}
  const t = setTimeout(() => res(got), 5000);
  answers.addEventListener("answer", (e) => {
    const d = e.detail;
    if (!d.data) return;
    if (d.channel === "axis:terminalPortResult" && d.data.nonce === "t1") got.terminalPort = d.data.error;
    if (d.channel === "axis:projectActionResult" && d.data.nonce === "p1") got.projectAction = d.data.outcome ?? d.data.error;
    if (got.terminalPort !== undefined && got.projectAction !== undefined) { clearTimeout(t); res(got); }
  });
  window.axis.terminalPort("t1", "term-1");
  window.axis.projectAction("p1", "status");
})`;

/** Evaluated in the page: a request on the kept port, then whether it was answered (or the port closed) within 2 s. */
export const PAGE_KEPT_PORT = `new Promise((res) => {
  const p = window.__axisKept;
  if (!p) { res({ kept: false }); return; }
  const before = window.__axisKeptReplies || 0;
  try { p.postMessage({ v: 1, id: "probe-1", contract: "axis.projects", contractVersion: 1, method: "list", payload: {} }); } catch {}
  setTimeout(() => res({ kept: true, answered: (window.__axisKeptReplies || 0) > before, closed: window.__axisKeptClosed === true }), 2000);
})`;

/** Evaluated in the page: the document asks to connect again as it is unloaded (its request reaches main after the reload began). */
export const PAGE_STALE_ON_PAGEHIDE = `addEventListener("pagehide", () => window.axis.connect("stale-1")); true`;

export interface ConnectProbeContents {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  reload(): void;
  forcefullyCrashRenderer(): void;
  stop(): void;
  once(event: "did-finish-load" | "did-stop-loading" | "did-start-navigation", listener: () => void): unknown;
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
  // The daemon host limits connects per window (a burst of 5, then 1 every 6 s: daemon-host control/connect-limiter.ts): the
  // probe paces its connects inside that budget instead of being closed unanswered. The probe page connects by nothing of its own.
  const pace = (): Promise<void> => wait(6_500);
  // Review S2: a navigation that starts and is abandoned before it commits. The live document keeps its page, its old-epoch
  // connection must be closed by the daemon (window.gone), and it connects again in the new epoch.
  r.kept = await contents.executeJavaScript(pageConnect("kept", true));
  r.keptBefore = await contents.executeJavaScript(PAGE_KEPT_PORT);
  const stopped = new Promise<void>((resolve) => void contents.once("did-stop-loading", () => resolve()));
  // Stopped one turn later: stopping inside the did-start-navigation callback itself crashes Electron 45 (measured).
  contents.once("did-start-navigation", () => void setTimeout(() => contents.stop(), 0));
  contents.reload();
  await stopped;
  await wait(300);
  r.keptAfter = await contents.executeJavaScript(PAGE_KEPT_PORT);
  await pace();
  r.reRecorded = await contents.executeJavaScript(pageConnect("rerecorded"));
  await pace();
  r.first = await contents.executeJavaScript(pageConnect("first"));
  await contents.executeJavaScript(PAGE_STALE_ON_PAGEHIDE);
  const reloaded = loaded();
  contents.reload();
  await reloaded;
  await pace();
  r.afterReload = await contents.executeJavaScript(pageConnect("second"));
  r.closedChannels = await contents.executeJavaScript(PAGE_CLOSED_CHANNELS);
  // OS-3.2b: axis:openExternal is an invoke, answered through Electron's own reply. The OLD document asks for a link (main's link
  // dialog opens and is held), a reload commits; the new document's own call must get only its own answer, and nothing of the old
  // one. (Measured separately on Electron 45: an invoke's reply is bound to the invoking document; a late one reaches neither.)
  r.extRefusal = await contents.executeJavaScript(`window.axis.openExternal("file:///etc/hostname")`);
  await contents.executeJavaScript(`window.__axisExt = "pending"; window.axis.openExternal("https://example.com/axis-probe").then((v) => (window.__axisExt = v)); true`);
  await wait(500);
  const extReloaded = new Promise<void>((resolve) => void contents.once("did-finish-load", () => resolve()));
  contents.reload();
  await extReloaded;
  r.extNewSeesOld = await contents.executeJavaScript(`window.__axisExt !== undefined`);
  r.extNew = await contents.executeJavaScript(`window.axis.openExternal("file:///etc/hostname")`);
  // An https link reaches the opener's busy check: the old document's call was aborted and its marker cleared at the epoch end,
  // so this one opens its own dialog (still pending after a second) instead of being refused "busy". Review S3: this is what a
  // missing abort hook in main would break. Its dialog is aborted by the crash below.
  await contents.executeJavaScript(`window.__axisExtNew = "pending"; window.axis.openExternal("https://example.com/axis-probe-2").then((v) => (window.__axisExtNew = v)); true`);
  await wait(1000);
  r.extNewHttps = await contents.executeJavaScript(`window.__axisExtNew`);
  const crashedAt = deps.events().length;
  contents.forcefullyCrashRenderer();
  await until(() => deps.events().slice(crashedAt).some((e) => e["kind"] === "window_gone"), 10_000);
  const again = loaded();
  contents.reload();
  await again;
  await pace();
  r.afterCrash = await contents.executeJavaScript(pageConnect("third"));
  await wait(300);
  r.events = deps.events();
  return r;
}
