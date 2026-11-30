// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Electron main of the own shell, loaded by main/entry.ts only after the G-28 check. OS-1 scaffold; OS-2 wires the window and
// session hardening (main/hardening.ts over @axis/desktop-main, docs/design/own-shell-main-hardening.md); the daemon seam is OS-3.
import { app, BrowserWindow, dialog, ipcMain, MessageChannelMain, nativeTheme, protocol, safeStorage, session, shell, utilityProcess, type MessagePortMain } from "electron";
import { createHmac, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { realpath } from "node:fs/promises";
import { ConnectBroker, axisDataRoots, createOwnProjectActions, createWindowGoneSender, type NativeDialogPort, type OwnProjectActions } from "@axis/daemon-host/main";
import { APP_PARTITION, APP_URL, WindowRegistry, type DesktopPlatform } from "@axis/desktop-main";
import { createMainExternalOpener, hardenAppSession, installAppHardening, openAppWindow, prepareBeforeReady, registerOpenExternal, type AppSessionLike, type HardeningEvent } from "./hardening.js";
import { mainWindowOptions } from "./window.js";
import { SEAM_SHUTDOWN_BOUND_MS, startMainSeam, type MainSeam, type SeamWindows } from "./seam.js";
import { registerRendererIpc } from "./renderer-ipc.js";
import { lifetimeEnder, liveInEpoch, windowInEpoch } from "./window-lifetime.js";
import { createNativeDialog } from "./native-dialog.js";
import { projectDialogs } from "./project-dialogs.js";
import { claimSingleInstance } from "./instance.js";
import { safeStorageCipher } from "./safe-storage.js";
import { safeStorageSecretCipher } from "./secret-cipher.js";

const PLATFORM = process.platform as DesktopPlatform;
const PACKAGED = app.isPackaged;
/** Set by the bundler: true only in the smoke bundle (`scripts/bundle.mjs --smoke`), false in every other build. */
declare const __AXIS_SMOKE_BUILD__: boolean;
/** The smoke hooks (smoke-modes.ts): only in the smoke bundle, and only unpackaged. */
let SMOKE = "";
if (__AXIS_SMOKE_BUILD__ && !PACKAGED) {
  SMOKE = process.env.AXIS_DESKTOP_SMOKE ?? ""; // removed from every non-smoke bundle
}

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
/** OS-3b: main's project actions (own-project-actions.ts), made once the windows exist; the seam's answers reach them late-bound. */
let projects: OwnProjectActions | undefined;

function startSeam(dir: string, windows: SeamWindows, nativeDialog: NativeDialogPort): void {
  seam = startMainSeam<MessagePortMain>({
    windows,
    dialog: nativeDialog,
    onProjectAnswer: (message) => void projects?.answer(message),
    platform: PLATFORM,
    packaged: PACKAGED,
    bundleDir: dir,
    config: { ...axisDataRoots(PLATFORM, process.env, homedir()), platform: PLATFORM, logLevel: "info", devDiagnostics: !PACKAGED },
    env: process.env,
    utilityProcess: utilityProcess as never,
    createChannel: () => new MessageChannelMain(),
    closePort: (port) => port.close(),
    cipher: safeStorageCipher(safeStorage, PLATFORM),
    secretCipher: safeStorageSecretCipher(safeStorage, PLATFORM),
    randomBytes: (n) => new Uint8Array(randomBytes(n)),
    hmacSha256: (key, text) => new Uint8Array(createHmac("sha256", key).update(text, "utf8").digest()),
    now: () => performance.now(),
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
    killPid: (pid, signal) => process.kill(pid, signal),
    log: { trace: (line) => (PACKAGED ? undefined : void process.stderr.write(`${line}\n`)), warn: (line) => void process.stderr.write(`${line}\n`), error: (line) => void process.stderr.write(`${line}\n`) },
  });
}

async function ready(): Promise<void> {
  // The smoke modes are built only into the smoke bundle (`bundle.mjs --smoke`): a release build has no behaviour an
  // environment variable can select (OS-3.2b review). The define is false there, so the branch and its import are removed.
  if (__AXIS_SMOKE_BUILD__ && SMOKE === "anchor") {
    const { anchorMode } = await import("./smoke-modes.js");
    await anchorMode({ safeStorage, platform: PLATFORM, cipher: safeStorageCipher(safeStorage, PLATFORM) });
    app.exit(0);
    return;
  }
  const dir = bundleDir();
  // OS-3b §9: the scripted dialog port, in the smoke bundle only (the define is false elsewhere, so this is removed).
  const scripted = __AXIS_SMOKE_BUILD__ && SMOKE === "projects" ? (await import("./projects-probe.js")).createScriptedDialogs() : undefined;
  /**
   * The smoke's case (c): the window's epoch ends in main's registry ONLY (no window.gone, so the daemon keeps the connection):
   * then only main's trust.check answer (T3) can refuse the call, and its refusal reaches the page.
   */
  let endLifetime: (id: number) => void = () => undefined;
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
    codeWindowOf: (w, epoch) => windowInEpoch(registry, (x) => broker?.codeWindowOf(x), w, epoch),
    live: (() => {
      const live = (w: string, epoch: number | undefined): boolean => liveInEpoch(registry, (x) => broker?.codeWindowOf(x), w, epoch);
      if (!__AXIS_SMOKE_BUILD__ || scripted === undefined) return live;
      return scripted.trustCheck(live, (w) => {
        const id = broker?.codeWindowOf(w);
        if (id !== undefined) endLifetime(id);
      });
    })(),
  }, createNativeDialog<BrowserWindow>({ windowFor: liveWindow, showMessageBox: (win, options) => (__AXIS_SMOKE_BUILD__ && scripted !== undefined ? scripted.showNativeBox(win, options) : dialog.showMessageBox(win, options)), onEvent: seamEvent }));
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
  // OS-3b (own-shell-project-actions.md): main's picker and dialogs on the shared native queue; the binding is main-local.
  const drawn = projectDialogs<BrowserWindow>({
    windowFor: liveWindow,
    isFocused: (w) => w.isFocused(),
    showOpenDialog: (w, options) => (__AXIS_SMOKE_BUILD__ && scripted !== undefined ? scripted.showOpenDialog() : dialog.showOpenDialog(w, { properties: [...options.properties] })),
    showMessageBox: (w, options) => (__AXIS_SMOKE_BUILD__ && scripted !== undefined ? scripted.showProjectBox(w, options) : dialog.showMessageBox(w, options)),
  });
  const live = seam;
  projects = live === undefined ? undefined : createOwnProjectActions({
    send: (message) => live.supervisor.sendProject(message),
    choose: (choice) => live.answers.choose(choice),
    pick: (id) => drawn.pick(id),
    focused: (id) => drawn.focused(id),
    realpath: (path) => realpath(path),
    show: (id, d, signal) => drawn.show(id, d, signal),
    now: () => performance.now(),
    onEvent: (event, count) => seamEvent({ kind: "projects", event, count }),
  });
  const actions = projects;
  registry.onClosed((id) => actions?.windowClosed(id));
  registerRendererIpc({
    ...(actions === undefined ? {} : { projects: actions }),
    ipcMain,
    registry,
    broker,
    closePort: (port) => port.close(),
    ptyStatus: () => seam?.ptyStatus() ?? "unavailable",
    onEvent: (event, channel, reason, count) => seamEvent({ kind: "ipc", event, channel, ...(reason === undefined ? {} : { reason }), ...(count === undefined || count === 1 ? {} : { count }) }),
  });
  hardenAppSession(session.fromPartition(APP_PARTITION) as unknown as AppSessionLike, { bundleRoot: join(dir, "renderer"), packaged: PACKAGED, onEvent: log });
  const opener = createMainExternalOpener({
    registry,
    windowFor: liveWindow,
    showMessageBox: (win, options) => dialog.showMessageBox(win, options),
    openExternal: (href) => shell.openExternal(href),
  });
  registerOpenExternal({ ipcMain, registry, opener });
  const ender = lifetimeEnder({
    abort: [(windowId) => seam?.answers.windowClosed(windowId), (windowId) => opener.windowClosed(windowId), (windowId) => actions?.windowEnded(windowId)],
    post: (windowId, epoch) => seamEvent({ kind: "window_gone", epoch, posted: gone?.windowGone(windowId, epoch) === true }),
  });
  if (__AXIS_SMOKE_BUILD__ && scripted !== undefined) {
    endLifetime = (windowId) => void registry.endEpoch(windowId);
  }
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
    gone: ender,
    onEvent: log,
  });
  windows.set(id, win);
  mainWindow = win;
  if (__AXIS_SMOKE_BUILD__ && SMOKE !== "") {
    const { windowModes } = await import("./smoke-modes.js");
    await windowModes({
      mode: SMOKE,
      app,
      win,
      platform: PLATFORM,
      safeStorage,
      daemonReady: () => seam?.supervisor.state() === "running",
      supervisorState: () => seam?.supervisor.state() ?? "none",
      events: () => seamEvents,
      ...(scripted === undefined ? {} : { scripted }), // inside the smoke-only branch
      unregistered: async () => {
        const second = new BrowserWindow({ ...mainWindowOptions(dir, "dark", PACKAGED), show: false });
        await second.loadURL(APP_URL);
        return second;
      },
    });
  }
}

start();
