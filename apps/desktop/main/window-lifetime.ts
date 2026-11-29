// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A window's lifetime as main sees it (OS-3.2, docs/design/own-shell-main-seam.md §5): which document is current, and when an
// epoch ends. Electron-free; main passes the BrowserWindow and its webContents.
//
// - `did-navigate` of the main frame records the committed document (measured on Electron 45: it fires with the new frame token
//   before that document's first IPC message arrives).
// - A cross-document `did-start-navigation` of the main frame (a reload included), `render-process-gone`, `destroyed` and the
//   window's `closed` each END the epoch: the registry bumps it and forgets the document, and the daemon is sent `window.gone`
//   with the epoch that ended. A same-document navigation ends nothing.
// - `did-stop-loading` with no document recorded (a navigation that started and was then abandoned, so no new document
//   committed): the main frame's document, which is then still the live one, is recorded for the NEW epoch (the start already ended
//   the old one). The daemon closed the old epoch's connections on that `window.gone` and refuses its identities at accept
//   (daemon-host/src/window-epochs.ts), so the document simply connects again with the new epoch.
// - `closed` ends the epoch, then removes the window from the registry (which runs every pruning listener).
import { documentOf, type DocumentFrame, type WindowRegistry } from "@axis/desktop-main";
import { windowIdOf } from "@axis/daemon-host/main";

export interface LifetimeContents {
  on(event: string, listener: (...args: never[]) => void): unknown;
  readonly mainFrame: DocumentFrame | null | undefined;
}

export interface LifetimeWindow {
  on(event: "closed", listener: () => void): unknown;
}

export type EpochEnd = "navigation" | "renderer_gone" | "destroyed" | "closed";

export interface WindowLifetimeDeps {
  readonly window: LifetimeWindow;
  readonly contents: LifetimeContents;
  readonly registry: WindowRegistry;
  /** The registry's id for this window. */
  readonly id: number;
  /** Send `window.gone` for this window with the epoch that ENDED. */
  readonly gone: (id: number, endedEpoch: number) => void;
  readonly onEvent?: (event: EpochEnd, endedEpoch: number) => void;
}

export function trackWindowLifetime(deps: WindowLifetimeDeps): void {
  const { registry, id, contents } = deps;
  const current = (): string | undefined => {
    try {
      return documentOf(contents.mainFrame);
    } catch {
      return undefined; // a destroyed webContents throws on mainFrame
    }
  };
  const end = (why: EpochEnd): void => {
    const ended = registry.endEpoch(id);
    if (ended === undefined) return;
    try {
      deps.gone(id, ended);
    } catch {
      // the daemon not running is no reason to keep the epoch
    }
    try {
      deps.onEvent?.(why, ended);
    } catch {
      // an observer changes nothing
    }
  };
  const record = (): void => {
    const doc = current();
    if (doc !== undefined) registry.setDocument(id, doc);
  };
  contents.on("did-navigate", record);
  contents.on("did-stop-loading", () => {
    if (registry.documentOf(id) === undefined) record();
  });
  contents.on("did-start-navigation", ((details: { readonly isMainFrame?: unknown; readonly isSameDocument?: unknown } | undefined) => {
    if (details?.isMainFrame === true && details.isSameDocument !== true) end("navigation");
  }) as never);
  contents.on("render-process-gone", () => end("renderer_gone"));
  contents.on("destroyed", () => end("destroyed"));
  deps.window.on("closed", () => {
    end("closed");
    registry.close(id);
  });
}

/**
 * `trust.check`'s main half (OS-3.2, review S2): the identity's window is a connected, registered app window with a committed
 * document, in the very lifetime the identity was signed for. An ended epoch is never live. An identity with no epoch (the Code OSS
 * shell's shape; the own shell's broker always signs one) is judged by the window alone. NOT an authorization.
 */
/**
 * The app window an identity's window id names, while it is registered and, when `windowEpoch` is given, still in that lifetime
 * (OS-3.2b review S1: a native confirmation made before a reload is never shown over the new document). Undefined otherwise.
 */
export function windowInEpoch(registry: WindowRegistry, codeWindowOf: (windowId: string) => number | undefined, windowId: string, windowEpoch: number | undefined): number | undefined {
  const id = codeWindowOf(windowId);
  if (id === undefined || windowIdOf(id) !== windowId || !registry.has(id)) return undefined;
  return windowEpoch === undefined || registry.epochOf(id) === windowEpoch ? id : undefined;
}

export function liveInEpoch(registry: WindowRegistry, codeWindowOf: (windowId: string) => number | undefined, windowId: string, windowEpoch: number | undefined): boolean {
  const id = codeWindowOf(windowId);
  if (id === undefined || windowIdOf(id) !== windowId || !registry.has(id) || registry.documentOf(id) === undefined) return false;
  return windowEpoch === undefined || registry.epochOf(id) === windowEpoch;
}

/**
 * What main does when a window's lifetime ends (OS-3.2b): every hook that holds something for the ended document is told first
 * (the native confirmation queue and the link confirmation abort that window's open dialog and refuse its waiting ones, so an
 * answer given after the end is never applied), then the daemon is sent `window.gone`. A throwing hook stops neither the others
 * nor the post.
 */
export function lifetimeEnder(deps: { readonly abort: ReadonlyArray<(id: number) => void>; readonly post: (id: number, endedEpoch: number) => void }): (id: number, endedEpoch: number) => void {
  return (id, endedEpoch) => {
    for (const hook of deps.abort) {
      try {
        hook(id);
      } catch {
        // one owner failing never keeps the others or the daemon from hearing of the end
      }
    }
    deps.post(id, endedEpoch);
  };
}
