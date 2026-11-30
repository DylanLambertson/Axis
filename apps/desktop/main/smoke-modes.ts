// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The smoke modes (AXIS_DESKTOP_SMOKE), built ONLY into the smoke bundle (`scripts/bundle.mjs --smoke`, OS-3.2b review): main loads
// this file behind the bundler's `__AXIS_SMOKE_BUILD__` define, so the production bundle holds none of it (test/bundle.test.mjs
// proves no probe marker is in it). Each mode drives the page through its own preload API only.
// - "anchor": the anchor cipher probe (smoke/anchor-cipher.test.mjs), before any window;
// - "1": the mount report; "boundary": also the boundary probe; "connect": the connect probe; "tier4": the tier-4 probe;
// - "projects": the project actions' tier-4 cases (projects-probe.ts), with main's scripted dialog port;
// - "client": the production page's own daemon client (client-probe.ts, OS-3.2b): no probe script on the preload.
import type { AnchorCipher } from "@axis/daemon-host/main";
import type { BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import type { ScriptedDialogs } from "./projects-probe.js";
import { PAGE_PROBE, smokeLine, smokeReport } from "./smoke.js";

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function anchorMode(deps: {
  readonly safeStorage: { getSelectedStorageBackend(): string; encryptStringAsync(plain: string): Promise<Uint8Array> };
  readonly platform: string;
  readonly cipher: AnchorCipher;
}): Promise<void> {
  const { cipher, safeStorage } = deps;
  const report: Record<string, unknown> = { backend: deps.platform === "linux" ? safeStorage.getSelectedStorageBackend() : "os" };
  try {
    report.status = await cipher.status();
    if (report.status === "secure") report.roundTrip = (await cipher.decrypt(await cipher.encrypt("axis.anchor/1 probe"))) === "axis.anchor/1 probe";
    // The key's kind only (Linux: "v11" a keyring key, "v10" Chromium's fixed one): three bytes, never more of the ciphertext.
    report.keyPrefix = Buffer.from(await safeStorage.encryptStringAsync("axis.anchor/1 probe")).subarray(0, 3).toString("latin1");
  } catch {
    report.error = true;
  }
  process.stdout.write(`AXIS_DESKTOP_ANCHOR ${JSON.stringify(report)}\n`);
}

export interface WindowModeDeps {
  readonly mode: string;
  readonly app: { quit(): void; exit(code: number): void };
  readonly win: BrowserWindow;
  readonly platform: string;
  readonly safeStorage: { getSelectedStorageBackend(): string };
  readonly daemonReady: () => boolean;
  /** The supervisor's state ("running", "backoff", "failed", ...), for the client mode. */
  readonly supervisorState?: () => string;
  readonly events: () => ReadonlyArray<Record<string, unknown>>;
  readonly unregistered: () => Promise<BrowserWindow>;
  /** OS-3b: main's scripted dialog port, present only in the "projects" mode. */
  readonly scripted?: ScriptedDialogs;
}

export async function windowModes(d: WindowModeDeps): Promise<void> {
  const { win, app } = d;
  if (d.mode === "tier4") {
    const { TIER4_MARKER, runTier4Probe } = await import("./tier4-probe.js");
    const result = await runTier4Probe({
      contents: win.webContents,
      closeWindow: () => win.close(),
      variant: process.env.AXIS_DESKTOP_TIER4 === "close" ? "close" : "reload",
      backend: d.platform === "linux" ? d.safeStorage.getSelectedStorageBackend() : "os",
      daemonReady: d.daemonReady,
      events: d.events,
      wait,
      early: (report) => void process.stdout.write(`${TIER4_MARKER}_START ${JSON.stringify(report)}\n`),
    });
    process.stdout.write(`${TIER4_MARKER} ${JSON.stringify(result)}\n`);
    app.quit();
    return;
  }
  if (d.mode === "projects" && d.scripted !== undefined) {
    const { PROJECTS_MARKER, runProjectsProbe } = await import("./projects-probe.js");
    const repos = JSON.parse(process.env.AXIS_DESKTOP_PROJECTS ?? "{}") as { untrusted: string; trusted: string };
    const result = await runProjectsProbe({
      contents: win.webContents,
      focus: () => {
        if (!win.isVisible()) win.show();
        win.moveTop();
        win.focus();
        win.webContents.focus();
      },
      scripted: d.scripted,
      repos,
      backend: d.platform === "linux" ? d.safeStorage.getSelectedStorageBackend() : "os",
      daemonReady: d.daemonReady,
      events: d.events,
      newKey: () => randomUUID(),
      wait,
    });
    // An observation, not a case: a REAL folder picker on a throwaway window that is then destroyed: does Electron settle it?
    // (Main cannot close a picker; the queue's 10-minute cap bounds a picker that never returns, RR-114.)
    const { dialog } = await import("electron");
    const probeWin = await d.unregistered();
    const picked = dialog.showOpenDialog(probeWin, { properties: ["openDirectory"] }).then((r) => ({ settled: true, canceled: r.canceled }), () => ({ settled: true, failed: true }));
    await wait(1000);
    probeWin.destroy();
    const pickerOnClose = await Promise.race([picked, wait(5000).then(() => ({ settled: false }))]);
    process.stdout.write(`${PROJECTS_MARKER} ${JSON.stringify({ ...result, pickerOnClose })}\n`);
    app.quit();
    return;
  }
  if (d.mode === "client") {
    const { CLIENT_MARKER, runClientProbe } = await import("./client-probe.js");
    const { app: electronApp } = await import("electron");
    const result = await runClientProbe({
      contents: win.webContents,
      daemonReady: d.daemonReady,
      supervisorState: d.supervisorState ?? (() => "unknown"),
      daemonPid: () => electronApp.getAppMetrics().find((m) => m.type === "Utility" && m.name === "axis-daemon")?.pid,
      killPid: (pid) => process.kill(pid, "SIGKILL"),
      events: d.events,
      wait,
    });
    process.stdout.write(`${CLIENT_MARKER} ${JSON.stringify(result)}\n`);
    app.quit();
    return;
  }
  if (d.mode === "connect") {
    const { CONNECT_MARKER, runConnectProbe } = await import("./connect-probe.js");
    const result = await runConnectProbe({ contents: win.webContents, daemonReady: d.daemonReady, events: d.events, wait });
    process.stdout.write(`${CONNECT_MARKER} ${JSON.stringify(result)}\n`);
    app.quit();
    return;
  }
  if (d.mode !== "1" && d.mode !== "boundary") return;
  const report = await smokeReport({ title: () => win.getTitle(), probe: () => win.webContents.executeJavaScript(PAGE_PROBE, false) as Promise<unknown>, wait });
  process.stdout.write(`${smokeLine(report)}\n`);
  if (d.mode === "boundary") {
    const { BOUNDARY_MARKER, runBoundaryProbe } = await import("./boundary-probe.js");
    type Probed = Parameters<typeof runBoundaryProbe>[0]["app"];
    const probed = {
      webContents: win.webContents,
      focus: (): void => {
        if (!win.isVisible()) win.show();
        win.moveTop();
        win.focus();
        win.webContents.focus();
      },
      focusState: (): Record<string, unknown> => ({ visible: win.isVisible(), focusedWindow: win.isFocused(), contentsFocused: win.webContents.isFocused() }),
    };
    const result = await runBoundaryProbe({ app: probed as unknown as Probed, unregistered: async () => (await d.unregistered()) as unknown as Probed, wait });
    process.stdout.write(`${BOUNDARY_MARKER} ${JSON.stringify(result)}\n`);
  }
  app.exit(report.mounted && !report.nodeInPage ? 0 : 1);
}
