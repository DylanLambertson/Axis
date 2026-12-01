// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The tier-4 probe (smoke/tier4.test.mjs, OS-3.2b E1 and E2): with AXIS_DESKTOP_SMOKE=tier4 in an UNPACKAGED probe app (the probe
// page: smoke/probe-app.mjs), main drives the window's page through its own preload API only (`window.axis`, with the document's
// own private port handoff, connect-probe.ts PROBE_PRIVATE): no main-side hook, no test anchor. It needs a real secret
// service (the advisory keyring job): without one the anchor store refuses safeStorage's basic_text backend, the daemon runs
// degraded and serves no tier 4, and the probe reports the backend so the test fails loudly instead of passing empty.
//
// The renderer asks for `axis.messages/1.enableCliEndpoint` (tier 4, no project needed): the daemon answers E_APPROVAL_REQUIRED,
// issues its challenge and sends main `native.confirm`; main's dialog opens on the window. Then, by AXIS_DESKTOP_TIER4:
// - "reload" (E2, the epoch end): the window reloads; the open dialog is aborted and answered false; the new document connects and
//   `disableCliEndpoint` (tier 1) answers `{ enabled: false, changed: false }`: the switch was never turned on;
// - "close" (E1): main closes the window; the dialog is aborted and answered false; main then quits.
// Main prints one line `AXIS_DESKTOP_TIER4 <json>`.

import { PROBE_PRIVATE } from "./connect-probe.js";

export const TIER4_MARKER = "AXIS_DESKTOP_TIER4";

/** Evaluated in the page: connect, hello with axis.messages, then one request; resolves its answer (or why there is none). */
export const pageRequest = (nonce: string, method: string): string => `new Promise((res) => {
  const n = ${JSON.stringify(nonce)};
  ${PROBE_PRIVATE}
  const t = setTimeout(() => res({ timeout: true }), 20000);
  answers.addEventListener("answer", function on(e) {
    const d = e.detail;
    if (d.channel !== "axis:connectResult" || !d.data || d.data.nonce !== n) return;
    answers.removeEventListener("answer", on);
    const port = d.ports[0];
    if (!port) { clearTimeout(t); res({ connect: d.data.error === undefined ? "no_port" : d.data.error }); return; }
    window.__axisTier4Port = port;
    port.onmessage = (m) => {
      const v = typeof m.data === "string" ? JSON.parse(m.data) : m.data;
      if (v && v.type === "welcome") { port.postMessage({ v: 1, id: "t4", contract: "axis.messages", contractVersion: 1, method: ${JSON.stringify(method)}, payload: {} }); return; }
      if (v && v.type === "hello-rejected") { clearTimeout(t); res({ hello: "rejected", code: v.error && v.error.code }); return; }
      if (v && v.id === "t4") { clearTimeout(t); res({ ok: v.ok, code: v.error && v.error.code, result: v.result }); }
    };
    port.start();
    port.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: "axis.messages", versions: [1] }] });
  });
  window.axis.connect(n);
})`;

export interface Tier4ProbeDeps {
  readonly contents: {
    executeJavaScript(code: string): Promise<unknown>;
    reload(): void;
    once(event: "did-finish-load", listener: () => void): unknown;
  };
  readonly closeWindow: () => void;
  readonly variant: "reload" | "close";
  readonly backend: string;
  readonly daemonReady: () => boolean;
  readonly events: () => ReadonlyArray<Record<string, unknown>>;
  readonly wait: (ms: number) => Promise<void>;
  /** The report so far, written before the window is acted on (the "close" variant quits with the window). */
  readonly early: (report: Record<string, unknown>) => void;
}

export async function runTier4Probe(deps: Tier4ProbeDeps): Promise<Record<string, unknown>> {
  const { contents, wait } = deps;
  const r: Record<string, unknown> = { backend: deps.backend, variant: deps.variant };
  const until = async (cond: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await wait(100);
    return cond();
  };
  const native = (event: string): boolean => deps.events().some((e) => e["kind"] === "native" && e["event"] === event);
  r.daemonReady = await until(deps.daemonReady, 60_000);
  r.enable = await contents.executeJavaScript(pageRequest("t4-enable", "enableCliEndpoint"));
  r.shown = await until(() => native("shown"), 20_000);
  deps.early({ ...r });
  if (deps.variant === "reload") {
    const loaded = new Promise<void>((resolve) => void contents.once("did-finish-load", () => resolve()));
    contents.reload();
    await loaded;
    r.settled = await until(() => native("settled"), 10_000);
    r.disable = await contents.executeJavaScript(pageRequest("t4-disable", "disableCliEndpoint"));
  } else {
    deps.closeWindow();
    r.settled = await until(() => native("settled"), 10_000);
  }
  await wait(300);
  r.events = deps.events().filter((e) => e["kind"] === "native" || e["kind"] === "window_gone" || (e["kind"] === "ipc" && e["channel"] === "axis:connect"));
  return r;
}
