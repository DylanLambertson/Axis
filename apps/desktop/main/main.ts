// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Electron main of the own shell, loaded by main/entry.ts only after the G-28 check. OS-1 scaffold; OS-2 wires the window and
// session hardening (main/hardening.ts over @axis/desktop-main, docs/design/own-shell-main-hardening.md); the daemon seam is OS-3.
import { app, BrowserWindow, dialog, ipcMain, MessageChannelMain, nativeTheme, protocol, safeStorage, session, shell, utilityProcess, type MessagePortMain } from "electron";
import { createHmac, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ConnectBroker, axisDataRoots, createWindowGoneSender, type NativeDialogPort } from "@axis/daemon-host/main";
import { APP_PARTITION, APP_URL, WindowRegistry, type DesktopPlatform } from "@axis/desktop-main";
import { createMainExternalOpener, hardenAppSession, installAppHardening, openAppWindow, prepareBeforeReady, registerOpenExternal, type AppSessionLike, type HardeningEvent } from "./hardening.js";
import { mainWindowOptions } from "./window.js";
import { SEAM_SHUTDOWN_BOUND_MS, startMainSeam, type MainSeam, type SeamWindows } from "./seam.js";
import { registerRendererIpc } from "./renderer-ipc.js";
import { lifetimeEnder, liveInEpoch } from "./window-lifetime.js";
import { createNativeDialog } from "./native-dialog.js";
import { claimSingleInstance } from "./instance.js";
import { safeStorageCipher } from "./safe-storage.js";
import { PAGE_PROBE, smokeLine, smokeReport } from "./smoke.js";

const PLATFORM = process.platform as DesktopPlatform;
const PACKAGED = app.isPackaged;
/** The smoke hooks ("1": mount report; "boundary": the boundary probe; "connect" and "tier4": the connect probes; "anchor": the anchor cipher probe) run in an unpackaged build only. */
const SMOKE = PACKAGED ? "" : (process.env.AXIS_DESKTOP_SMOKE ?? "");

/** Closed events only (no URL, path or value); written in development builds. */
function log(event: HardeningEvent): void {
  if (!PACKAGED) process.stderr.write(`axis-shell ${JSON.stringify(event)}\n`);
}

/** OS-3.2's closed ipc and lifetime events (no payload, nonce or URL), kept for the connect probe and written in development builds. */
const seamEvents: Array<Record<string, unknown>> = [];
function seamEvent(event: Record<string, unknown>): void {
  if (PACKAGED) return;
  if (seamEvents.length < 256) seamEvents.push(event);
  process.stderr.write(`axis-shell ${JSON.stringify(event)}\n`);
}

function bundleDir(): string {
  return join(app.getAppPath(), "dist", "app");
}

/** An unpackaged run's `--user-data-dir` (the smoke test). A packaged build always takes the internal id. */
function userDataOverride(): string | undefined {
  if (PACKAGED) return undefined;
  const arg = process.argv.find((a) => a.startsWith("--user-data-dir="));
  return arg === undefined ? undefined : arg.slice("--user-data-dir=".length);
}

let mainWindow: BrowserWindow | undefined;

function start(): void {
  // The internal name and the profile path first, so the single-instance lock is taken on OUR profile (Electron keeps its lock
  // files in userData), then one instance per profile, before anything is forked or registered.
  const userData = prepareBeforeReady({
    app,
    protocol,
    platform: PLATFORM,
    dataBase: dirname(axisDataRoots(PLATFORM, process.env, homedir()).dataDir),
    ...(userDataOverride() === undefined ? {} : { userDataOverride: userDataOverride() as string }),
  });
  if (!claimSingleInstance(app, userData, () => {
    if (mainWindow === undefined || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }, (line) => void process.stderr.write(`${line}\n`))) return;
  installAppHardening(app as unknown as Parameters<typeof installAppHardening>[0], log, (error) => {
    process.stderr.write(`web contents hardening failed: ${error.message}\n`);
    app.exit(1);
  });
  app.on("window-all-closed", () => app.quit());
  // The daemon and the pty process stop first (bounded), then main quits.
  let quitting = false;
  let stopped = false;
  app.on("before-quit", (event) => {
    if (stopped || seam === undefined) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    const bound = new Promise<void>((resolve) => setTimeout(resolve, SEAM_SHUTDOWN_BOUND_MS));
    void Promise.race([seam.shutdown(), bound]).finally(() => {
      stopped = true;
      app.quit();
    });
  });
  app.whenReady().then(ready).catch((error: unknown) => {
    process.stderr.write(`main window failed: ${error instanceof Error ? error.message : String(error)}\n`);
    app.exit(1);
  });
}

let seam: MainSeam | undefined;

/** OS-3.1: the daemon and the pty process (docs/design/own-shell-main-seam.md). After ready: safeStorage needs it. */
function startSeam(dir: string, windows: SeamWindows, nativeDialog: NativeDialogPort): void {
  seam = startMainSeam<MessagePortMain>({
    windows,
    dialog: nativeDialog,
    platform: PLATFORM,
    packaged: PACKAGED,
    bundleDir: dir,
    config: { ...axisDataRoots(PLATFORM, process.env, homedir()), platform: PLATFORM, logLevel: "info", devDiagnostics: !PACKAGED },
    env: process.env,
    utilityProcess: utilityProcess as never,
    createChannel: () => new MessageChannelMain(),
    closePort: (port) => port.close(),
    cipher: safeStorageCipher(safeStorage, PLATFORM),
    randomBytes: (n) => new Uint8Array(randomBytes(n)),
    hmacSha256: (key, text) => new Uint8Array(createHmac("sha256", key).update(text, "utf8").digest()),
    now: () => performance.now(),
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
    killPid: (pid, signal) => process.kill(pid, signal),
    log: { trace: (line) => (PACKAGED ? undefined : void process.stderr.write(`${line}\n`)), warn: (line) => void process.stderr.write(`${line}\n`), error: (line) => void process.stderr.write(`${line}\n`) },
  });
}

async function ready(): Promise<void> {
  if (SMOKE === "anchor") {
    // The anchor cipher probe (smoke/anchor-cipher.test.mjs): the app's real cipher over the real safeStorage, nothing else
    // started. It prints the backend, the status and, when secure, whether a record round-trips. Unpackaged builds only.
    const cipher = safeStorageCipher(safeStorage, PLATFORM);
    const report: Record<string, unknown> = { backend: PLATFORM === "linux" ? safeStorage.getSelectedStorageBackend() : "os" };
    try {
      report.status = await cipher.status();
      if (report.status === "secure") report.roundTrip = (await cipher.decrypt(await cipher.encrypt("axis.anchor/1 probe"))) === "axis.anchor/1 probe";
      // The key's kind only (Linux: "v11" a keyring key, "v10" Chromium's fixed one): three bytes, never more of the ciphertext.
      report.keyPrefix = Buffer.from(await safeStorage.encryptStringAsync("axis.anchor/1 probe")).subarray(0, 3).toString("latin1");
    } catch {
      report.error = true;
    }
    process.stdout.write(`AXIS_DESKTOP_ANCHOR ${JSON.stringify(report)}\n`);
    app.exit(0);
    return;
  }
  const dir = bundleDir();
  const registry = new WindowRegistry();
  const windows = new Map<number, BrowserWindow>();
  registry.onClosed((id) => windows.delete(id));
  // OS-3.2b: a closed window's open native dialog is aborted (the signal; main never touches the window) and its waiting ones refused.
  registry.onClosed((id) => seam?.answers.windowClosed(id));
  const liveWindow = (id: number): BrowserWindow | undefined => {
    const win = windows.get(id);
    return win === undefined || win.isDestroyed() ? undefined : win;
  };
  // OS-3.2 (own-shell-main-seam.md §5). The broker is made after the seam; the answers reach it late-bound.
  let broker: ConnectBroker<MessagePortMain> | undefined;
  startSeam(dir, {
    codeWindowOf: (w) => broker?.codeWindowOf(w),
    live: (w, epoch) => liveInEpoch(registry, (x) => broker?.codeWindowOf(x), w, epoch),
  }, createNativeDialog<BrowserWindow>({ windowFor: liveWindow, showMessageBox: (win, options) => dialog.showMessageBox(win, options), onEvent: seamEvent }));
  // A packaged build starts no daemon (until the packaging ADR): every connect is answered not_ready.
  const supervisor = seam?.supervisor ?? { connect: () => false };
  broker = new ConnectBroker<MessagePortMain>({
    supervisor,
    createChannel: () => {
      const { port1, port2 } = new MessageChannelMain();
      return { daemonEnd: port1, rendererEnd: port2 };
    },
    closePort: (port) => port.close(),
    randomBytes: (n) => new Uint8Array(randomBytes(n)),
    workbenchUrls: [],
    now: () => performance.now(),
  });
  const gone = seam === undefined ? undefined : createWindowGoneSender(seam.supervisor);
  registerRendererIpc({
    ipcMain,
    registry,
    broker,
    closePort: (port) => port.close(),
    ptyStatus: () => seam?.ptyStatus() ?? "unavailable",
    onEvent: (event, channel, reason) => seamEvent({ kind: "ipc", event, channel, ...(reason === undefined ? {} : { reason }) }),
  });
  hardenAppSession(session.fromPartition(APP_PARTITION) as unknown as AppSessionLike, { bundleRoot: join(dir, "renderer"), packaged: PACKAGED, onEvent: log });
  const opener = createMainExternalOpener({
    registry,
    windowFor: liveWindow,
    showMessageBox: (win, options) => dialog.showMessageBox(win, options),
    openExternal: (href) => shell.openExternal(href),
  });
  registerOpenExternal({ ipcMain, registry, opener });
  const { id, window: win } = await openAppWindow({
    create: (options: Electron.BrowserWindowConstructorOptions) => {
      const w = new BrowserWindow(options);
      w.once("ready-to-show", () => w.show());
      return w;
    },
    options: mainWindowOptions(dir, nativeTheme.shouldUseDarkColors ? "dark" : "light", PACKAGED),
    registry,
    // OS-3.2b: an ended lifetime (a reload, a dead renderer, the close) aborts that window's open dialogs first, so an answer
    // given after the end is never applied; then the daemon hears window.gone.
    gone: lifetimeEnder({
      abort: [(windowId) => seam?.answers.windowClosed(windowId), (windowId) => opener.windowClosed(windowId)],
      post: (windowId, epoch) => seamEvent({ kind: "window_gone", epoch, posted: gone?.windowGone(windowId, epoch) === true }),
    }),
    onEvent: log,
  });
  windows.set(id, win);
  mainWindow = win;
  if (SMOKE === "tier4") {
    const { TIER4_MARKER, runTier4Probe } = await import("./tier4-probe.js");
    const result = await runTier4Probe({
      contents: win.webContents,
      closeWindow: () => win.close(),
      variant: process.env.AXIS_DESKTOP_TIER4 === "close" ? "close" : "reload",
      backend: PLATFORM === "linux" ? safeStorage.getSelectedStorageBackend() : "os",
      daemonReady: () => seam?.supervisor.state() === "running",
      events: () => seamEvents,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      early: (report) => void process.stdout.write(`${TIER4_MARKER}_START ${JSON.stringify(report)}\n`),
    });
    process.stdout.write(`${TIER4_MARKER} ${JSON.stringify(result)}\n`);
    app.quit();
    return;
  }
  if (SMOKE === "connect") {
    const { CONNECT_MARKER, runConnectProbe } = await import("./connect-probe.js");
    const result = await runConnectProbe({
      contents: win.webContents,
      daemonReady: () => seam?.supervisor.state() === "running",
      events: () => seamEvents,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    process.stdout.write(`${CONNECT_MARKER} ${JSON.stringify(result)}\n`);
    app.quit();
    return;
  }
  if (SMOKE !== "1" && SMOKE !== "boundary") return;
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const report = await smokeReport({ title: () => win.getTitle(), probe: () => win.webContents.executeJavaScript(PAGE_PROBE, false) as Promise<unknown>, wait });
  process.stdout.write(`${smokeLine(report)}\n`);
  if (SMOKE === "boundary") {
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
    const result = await runBoundaryProbe({
      app: probed as unknown as Probed,
      unregistered: async () => {
        const second = new BrowserWindow({ ...mainWindowOptions(dir, "dark", PACKAGED), show: false });
        await second.loadURL(APP_URL);
        return second as unknown as Probed;
      },
      wait,
    });
    process.stdout.write(`${BOUNDARY_MARKER} ${JSON.stringify(result)}\n`);
  }
  app.exit(report.mounted && !report.nodeInPage ? 0 : 1);
}

start();
