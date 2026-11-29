// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-2 wiring: main hands the Electron objects to the pure modules of @axis/desktop-main (ADR 0011 Decision 2). Every function
// takes the objects it uses as parameters (structural types), so test/hardening.test.ts runs it under plain Node.
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  APP_SCHEME,
  APP_URL,
  INTERNAL_APP_NAME,
  IPC_CHANNELS,
  appSchemeRegistration,
  buildCsp,
  createAppSchemeHandler,
  hardenSession,
  hardenWebContents,
  installSchemeFilter,
  createExternalOpener,
  parseOpenExternal,
  userDataDir,
  userDataOverlapsDataRoot,
  utilityForkOptions,
  documentOf,
  type AppSender,
  type DesktopPlatform,
  type ExternalConfirmation,
  type ExternalOutcome,
  type SessionLike,
  type UtilityServiceName,
  type WebContentsLike,
  type WebRequestLike,
  type WindowRegistry,
} from "@axis/desktop-main";
import { trackWindowLifetime, type LifetimeContents } from "./window-lifetime.js";

export interface AppPathsLike {
  setName(name: string): void;
  getPath(name: "appData"): string;
  setPath(name: "userData", path: string): void;
}

/**
 * Before `ready`: the privileged app scheme, then the internal app name and `userData` (stable ids, never from the brand). Throws
 * when `userData` would meet the daemon's data roots (`dataBase`, the parent of `axisDataRoots(...).dataDir`); nothing is set
 * then. `userDataOverride` is an unpackaged run's `--user-data-dir` (the smoke test): it is checked the same way.
 */
export function prepareBeforeReady(deps: {
  readonly app: AppPathsLike;
  readonly protocol: { registerSchemesAsPrivileged(schemes: Array<{ scheme: string; privileges: { [name: string]: boolean } }>): void };
  readonly platform: DesktopPlatform;
  readonly dataBase: string;
  readonly userDataOverride?: string;
  /** Resolves links (default `realpathSync.native`); throws when the path does not exist. */
  readonly realpath?: (path: string) => string;
}): string {
  deps.protocol.registerSchemesAsPrivileged(appSchemeRegistration().map((s) => ({ scheme: s.scheme, privileges: { ...s.privileges } })));
  const userData = deps.userDataOverride ?? userDataDir(deps.app.getPath("appData"), deps.platform);
  if (!isAbsolute(userData)) throw new Error("userData must be an absolute path");
  const real = (p: string): string => resolveExisting(p, deps.realpath ?? realpathSync.native);
  if (userDataOverlapsDataRoot(real(userData), real(deps.dataBase), deps.platform) || userDataOverlapsDataRoot(userData, deps.dataBase, deps.platform)) {
    throw new Error("userData would overlap the daemon data roots");
  }
  deps.app.setName(INTERNAL_APP_NAME);
  deps.app.setPath("userData", userData);
  return userData;
}

/**
 * `path.resolve`, then the real path of the deepest ancestor that exists with the rest appended: a link (or a Windows short name)
 * on the way cannot hide that two paths meet, even before either directory is created.
 */
export function resolveExisting(path: string, realpath: (path: string) => string): string {
  let head = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpath(head), ...rest.reverse());
    } catch {
      const up = dirname(head);
      if (up === head) return resolve(path);
      rest.push(basename(head));
      head = up;
    }
  }
}

/** Throws unless every named member is a function: a renamed Electron API must fail at startup, not silently install nothing. */
export function requireApis(target: unknown, names: readonly string[], what: string): void {
  const missing = names.filter((n) => typeof (target as Record<string, unknown> | null)?.[n] !== "function");
  if (missing.length > 0) throw new Error(`${what} lacks ${missing.join(", ")}`);
}

export const SESSION_APIS = Object.freeze(["setPermissionRequestHandler", "setPermissionCheckHandler", "setDevicePermissionHandler", "setDisplayMediaRequestHandler", "setSpellCheckerEnabled", "on", "listenerCount"]);
export const CONTENTS_APIS = Object.freeze(["on", "setWindowOpenHandler", "listenerCount"]);

/**
 * Device choosers: with a listener that forgets `preventDefault`, Electron picks the first device. None may exist; the check
 * handler already refuses `hid`, `serial` and `usb`, and Bluetooth with no listener cancels.
 */
export const SESSION_CHOOSER_EVENTS = Object.freeze(["select-hid-device", "select-serial-port", "select-usb-device"]);
export const CONTENTS_CHOOSER_EVENTS = Object.freeze(["select-bluetooth-device"]);

export function assertNoChoosers(target: { listenerCount(event: string): number }, events: readonly string[], what: string): void {
  const heard = events.filter((e) => target.listenerCount(e) !== 0);
  if (heard.length > 0) throw new Error(`${what} has a device chooser listener: ${heard.join(", ")}`);
}

export interface AppSessionLike extends SessionLike {
  listenerCount(event: string): number;
  readonly protocol: { handle(scheme: string, handler: (request: Request) => Promise<Response>): void };
  readonly webRequest: WebRequestLike;
}

export type HardeningEvent = { readonly kind: "policy"; readonly what: string } | { readonly kind: "request"; readonly scheme: string } | { readonly kind: "scheme"; readonly status: number };

/** The app windows' session: the `axis-app` handler over the bundle root, the permission and download policy, the request filter. */
export function hardenAppSession(session: AppSessionLike, options: { readonly bundleRoot: string; readonly packaged: boolean; readonly onEvent?: (event: HardeningEvent) => void }): void {
  const emit = options.onEvent ?? (() => {});
  requireApis(session, SESSION_APIS, "the app session");
  requireApis(session.protocol, ["handle"], "the app session's protocol");
  requireApis(session.webRequest, ["onBeforeRequest"], "the app session's webRequest");
  assertNoChoosers(session, SESSION_CHOOSER_EVENTS, "the app session");
  const handler = createAppSchemeHandler({ root: options.bundleRoot, csp: buildCsp({ trustedTypesPolicies: [] }), onRefused: (status) => emit({ kind: "scheme", status }) });
  session.protocol.handle(APP_SCHEME, async (request) => {
    const r = await handler.handle({ url: request.url, method: request.method });
    return new Response(r.body === null ? null : new Uint8Array(r.body), { status: r.status, headers: r.headers });
  });
  hardenSession(session, (what) => emit({ kind: "policy", what }));
  installSchemeFilter(session.webRequest, { devtools: !options.packaged, onRefused: (scheme) => emit({ kind: "request", scheme }) });
}

export interface AppWindowLike {
  readonly webContents: WebContentsLike & { readonly id: number; listenerCount(event: string): number };
  on(event: "closed", listener: () => void): unknown;
  loadURL(url: string): Promise<void>;
}

export interface AppEventsLike {
  on(event: "web-contents-created", listener: (event: unknown, contents: WebContentsLike & { listenerCount(event: string): number }) => void): unknown;
  on(event: "select-client-certificate", listener: (event: { preventDefault(): void }, contents: unknown, url: string, list: unknown[], callback: (certificate?: unknown) => void) => void): unknown;
  on(event: "login", listener: (event: { preventDefault(): void }, contents: unknown, details: unknown, authInfo: unknown, callback: (username?: string, password?: string) => void) => void): unknown;
}

/**
 * App-wide, before `ready`: every web contents (app windows, any second window, DevTools in development) gets the navigation,
 * redirect, webview and window-open policy and the startup checks; a client certificate is never chosen and an HTTP login is
 * cancelled (both unreachable while the filter allows no network, refused anyway).
 */
export function installAppHardening(app: AppEventsLike, onEvent: (event: HardeningEvent) => void = () => {}, fatal: (error: Error) => void = (error) => { throw error; }): void {
  app.on("web-contents-created", (_event, contents) => {
    // Harden first, so a failed check below never leaves this contents unhardened; then check, and stop main on failure (a throw
    // inside an Electron listener is only reported, and main would keep running).
    try {
      hardenWebContents(contents, (what) => onEvent({ kind: "policy", what }));
      requireApis(contents, CONTENTS_APIS, "a web contents");
      assertNoChoosers(contents, CONTENTS_CHOOSER_EVENTS, "a web contents");
    } catch (error) {
      fatal(error instanceof Error ? error : new Error(String(error)));
    }
  });
  app.on("select-client-certificate", (event, _contents, _url, _list, callback) => {
    event.preventDefault();
    callback();
    onEvent({ kind: "policy", what: "client_certificate" });
  });
  app.on("login", (event, _contents, _details, _authInfo, callback) => {
    event.preventDefault();
    callback();
    onEvent({ kind: "policy", what: "login" });
  });
}

/** The index of the Open button; Cancel (0) is the default and the cancel answer. */
export const OPEN_BUTTON = 1;

/** Main's EL-5 dialog options, built from the opener's confirmation only. */
export function externalDialogOptions(c: ExternalConfirmation): {
  type: "question";
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: boolean;
} {
  return { type: "question", message: c.message, detail: c.detail, buttons: [...c.buttons], defaultId: c.defaultId, cancelId: c.cancelId, noLink: c.noLink };
}

/**
 * EL-5 in main: the confirmation is main's modal dialog on the asking window; only the Open button (`OPEN_BUTTON`) opens, and
 * what opens is exactly the string the dialog showed. A window that is gone resolves false.
 */
export function createMainExternalOpener<W>(deps: {
  readonly registry: WindowRegistry;
  /** The live window for a registry id, or undefined when it is gone or destroyed. */
  readonly windowFor: (id: number) => W | undefined;
  readonly showMessageBox: (window: W, options: ReturnType<typeof externalDialogOptions> & { readonly signal: AbortSignal }) => Promise<{ readonly response: number }>;
  readonly openExternal: (href: string) => Promise<void>;
}): ReturnType<typeof createExternalOpener> {
  // OS-3.2b: the window's close aborts its open confirmation (the signal closes the box; main never touches the window), and a
  // click that lands after the abort never opens.
  const open = new Map<number, AbortController>();
  const base = createExternalOpener({
    confirm: async (id, c) => {
      const win = deps.windowFor(id);
      if (win === undefined) return false;
      const abort = new AbortController();
      open.set(id, abort);
      try {
        const answer = await deps.showMessageBox(win, { ...externalDialogOptions(c), signal: abort.signal });
        return !abort.signal.aborted && answer?.response === OPEN_BUTTON;
      } finally {
        if (open.get(id) === abort) open.delete(id);
      }
    },
    open: (href) => deps.openExternal(href),
    isWindow: (id) => deps.registry.has(id),
  });
  return {
    open: (id, input) => base.open(id, input),
    windowClosed: (id) => {
      open.get(id)?.abort();
      open.delete(id);
      base.windowClosed(id);
    },
  };
}

/**
 * Creates a window, registers it and loads the app URL. A window the registry refuses (the cap) is
 * not loaded. The registry entry is pruned on `closed`.
 */
export async function openAppWindow<W extends AppWindowLike, O>(deps: {
  readonly create: (options: O) => W;
  readonly options: O;
  readonly registry: WindowRegistry;
  /** OS-3.2: `window.gone` to the daemon with the epoch that ended (window-lifetime.ts). */
  readonly gone: (id: number, endedEpoch: number) => void;
  readonly onEvent?: (event: HardeningEvent) => void;
}): Promise<{ readonly id: number; readonly window: W }> {
  const win = deps.create(deps.options);
  // Its navigation and window-open policy came from installAppHardening's web-contents-created hook, which covers every web
  // contents main or Chromium creates; here only the startup checks are repeated for the app window.
  requireApis(win.webContents, CONTENTS_APIS, "the window's web contents");
  assertNoChoosers(win.webContents, CONTENTS_CHOOSER_EVENTS, "the window's web contents");
  const entry = deps.registry.add(win.webContents.id);
  if (entry === undefined) throw new Error("the window registry is full");
  // Before the first load, so its did-navigate records the first document.
  trackWindowLifetime({ window: win, contents: win.webContents as unknown as LifetimeContents, registry: deps.registry, id: entry.id, gone: deps.gone });
  await win.loadURL(APP_URL);
  return { id: entry.id, window: win };
}

interface FrameLike {
  readonly url: string;
  readonly parent: unknown;
  /** OS-3.2: the frame's document (`documentOf`). */
  readonly processId?: number;
  readonly frameToken?: string;
  readonly detached?: boolean;
}

export interface SenderEvent {
  readonly sender: { readonly id: number; isDestroyed(): boolean };
  readonly senderFrame: FrameLike | null | undefined;
}

/** What the sender checks read from an IPC event. A missing frame has no URL, is not a main frame and has no document. */
export function senderOf(event: SenderEvent): AppSender {
  const frame = event.senderFrame ?? undefined;
  const document = frame === undefined || frame.processId === undefined || frame.frameToken === undefined ? undefined : documentOf({ processId: frame.processId, frameToken: frame.frameToken, ...(frame.detached === undefined ? {} : { detached: frame.detached }) });
  return { webContentsId: event.sender.id, frameUrl: frame?.url, isMainFrame: frame !== undefined && frame.parent === null, destroyed: event.sender.isDestroyed(), document };
}

/** `axis:openExternal`: the sender checks first, then the exact payload, then EL-5 (the opener draws the confirmation). */
export function registerOpenExternal<E extends Parameters<typeof senderOf>[0]>(deps: {
  readonly ipcMain: { handle(channel: string, listener: (event: E, ...args: unknown[]) => Promise<ExternalOutcome>): void };
  readonly registry: WindowRegistry;
  readonly opener: { open(windowId: number, input: unknown): Promise<ExternalOutcome>; windowClosed(windowId: number): void };
}): void {
  deps.registry.onClosed((id) => deps.opener.windowClosed(id));
  deps.ipcMain.handle(IPC_CHANNELS.openExternal, async (event, ...args) => {
    const payload = args[0];
    const id = deps.registry.checkAppSender(senderOf(event));
    if (typeof id !== "number") return { ok: false, reason: "no_window" };
    return deps.opener.open(id, parseOpenExternal(payload));
  });
}

/** `utilityProcess.fork` of the daemon or the pty entry with the fixed options (fork-options.ts). The entry is main's own path. */
export function forkUtility<C>(
  utilityProcess: { fork(entry: string, args: string[], options: ReturnType<typeof utilityForkOptions>): C },
  entry: string,
  serviceName: UtilityServiceName,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  platform: DesktopPlatform,
): C {
  if (!isAbsolute(entry)) throw new Error("the utility entry must be an absolute path");
  return utilityProcess.fork(entry, [], utilityForkOptions(serviceName, env, cwd, platform));
}
