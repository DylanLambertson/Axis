// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { APP_URL } from "./stable-ids.js";

/**
 * Main's table of the app windows it created (ADR 0011 Decision 2, "Sender checks move to our own window registry"). It replaces
 * Code OSS's `IWindowsMainService.getWindowByWebContents`: a sender is an app window only when main registered its `webContents`
 * here. The ordered sender checks of `main-answers.md` §2 that need only the window are `checkAppSender`'s; the per-window token
 * bucket and the supervisor state stay in the connect broker (OS-3).
 *
 * - Window ids are main's own, from 1, and never reused, so an identity `w<id>` of a closed window never names a new one.
 * - A frame passes only when its URL is exactly `APP_URL` (`axis-app://shell/index.html`), up to one trailing fragment: the
 *   renderer routes with the URL's fragment (OS-6, `#/<route>`), which changes no document, so
 *   `axis-app://shell/index.html#/workspaces` is the same page. The part before the first `#` is compared as a string, exactly
 *   (no URL parsing: case, port, userinfo, dot segments and escapes all stay different); a URL over 2,048 characters is refused
 *   before any comparison. What follows the `#` is not read (a newline, NUL or backslash in it is still the same document; the
 *   length cap bounds it). The CURRENT-document check below still pins the exact document.
 * - On `close`, every `onClosed` listener runs (rate buckets, in-flight project actions, a waiting dialog, the binding and the
 *   status are pruned by their owners, OS-3), each guarded so one throwing listener cannot keep the others from running.
 * - Plugin views are never registered here; they never pass the sender checks (ADR 0008).
 */

export interface AppWindowEntry {
  /** Main's window id: `w<id>` in the identity. */
  readonly id: number;
  /** Electron `webContents.id` of the window's renderer. */
  readonly webContentsId: number;
  /** The one URL its main frame must have. */
  readonly appUrl: string;
}

/** What main itself knows about an IPC sender (never anything the renderer said). */
export interface AppSender {
  /** `event.sender.id`. */
  readonly webContentsId: number | undefined;
  /** `event.senderFrame?.url`. */
  readonly frameUrl: string | undefined;
  /** `event.senderFrame === event.sender.mainFrame`. */
  readonly isMainFrame: boolean;
  /** `event.sender.isDestroyed()`. */
  readonly destroyed: boolean;
  /**
   * The sending DOCUMENT: `${senderFrame.processId}:${senderFrame.frameToken}` (OS-3.2). Each committed document has its own
   * frame token (measured on Electron 45: a reload gives the main frame a new token in the same process), so this tells an old
   * document's in-flight request from the current one's.
   */
  readonly document?: string | undefined;
}

export const APP_SENDER_REFUSALS = ["not_app_window", "bad_frame", "not_main_frame", "destroyed", "stale_document"] as const;
export type AppSenderRefusal = (typeof APP_SENDER_REFUSALS)[number];

export const DEFAULT_MAX_WINDOWS = 64;

/** A frame as main reads it from Electron (`WebFrameMain`). */
export interface DocumentFrame {
  readonly processId: number;
  readonly frameToken: string;
  readonly detached?: boolean;
}

/** A frame's document, as `AppSender.document` and `WindowRegistry.setDocument` spell it. Undefined for a missing or detached frame. */
export function documentOf(frame: DocumentFrame | null | undefined): string | undefined {
  if (frame === null || frame === undefined || frame.detached === true) return undefined;
  const { processId, frameToken } = frame;
  if (!Number.isSafeInteger(processId) || typeof frameToken !== "string" || frameToken === "") return undefined;
  return `${processId}:${frameToken}`;
}

const isId = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

export class WindowRegistry {
  readonly #byId = new Map<number, AppWindowEntry>();
  readonly #byContents = new Map<number, AppWindowEntry>();
  readonly #listeners = new Set<(id: number) => void>();
  /** Per window: its lifetime epoch (from 1) and its current document, undefined until one commits and after each epoch end. */
  readonly #state = new Map<number, { epoch: number; document: string | undefined }>();
  readonly #max: number;
  readonly #appUrl: string;
  #next = 1;

  constructor(options: { readonly maxWindows?: number; readonly appUrl?: string } = {}) {
    const max = options.maxWindows ?? DEFAULT_MAX_WINDOWS;
    if (!Number.isSafeInteger(max) || max < 1) throw new Error("WindowRegistry: maxWindows must be an integer of at least 1");
    this.#max = max;
    this.#appUrl = options.appUrl ?? APP_URL;
  }

  /** Registers a window main just created. Undefined when the table is full or the `webContents` is already registered. */
  add(webContentsId: number): AppWindowEntry | undefined {
    if (!isId(webContentsId) || this.#byContents.has(webContentsId) || this.#byId.size >= this.#max) return undefined;
    const entry: AppWindowEntry = Object.freeze({ id: this.#next++, webContentsId, appUrl: this.#appUrl });
    this.#byId.set(entry.id, entry);
    this.#byContents.set(webContentsId, entry);
    this.#state.set(entry.id, { epoch: 1, document: undefined });
    return entry;
  }

  get(id: number): AppWindowEntry | undefined {
    return this.#byId.get(id);
  }

  byWebContents(webContentsId: number | undefined): AppWindowEntry | undefined {
    return isId(webContentsId) ? this.#byContents.get(webContentsId) : undefined;
  }

  has(id: number): boolean {
    return this.#byId.has(id);
  }

  get size(): number {
    return this.#byId.size;
  }

  /** Called from the window's `closed` event. Removes the entry, then runs every listener. False when it was not registered. */
  close(id: number): boolean {
    const entry = this.#byId.get(id);
    if (entry === undefined) return false;
    this.#byId.delete(id);
    this.#byContents.delete(entry.webContentsId);
    this.#state.delete(id);
    for (const listener of [...this.#listeners]) {
      try {
        listener(id);
      } catch {
        // A pruning owner that throws must not keep the others from pruning.
      }
    }
    return true;
  }

  /**
   * The document now committed in the window's main frame (its `did-navigate`, or a failed navigation's `did-stop-loading`), as
   * `AppSender.document` spells it. Only requests from that document pass until the next epoch end.
   */
  setDocument(id: number, document: string): void {
    const st = this.#state.get(id);
    if (st !== undefined && typeof document === "string" && document !== "") st.document = document;
  }

  /** The window's current document, undefined before one commits and after each epoch end. */
  documentOf(id: number): string | undefined {
    return this.#state.get(id)?.document;
  }

  /** The window's current lifetime epoch; undefined for an unknown or closed window. */
  epochOf(id: number): number | undefined {
    return this.#state.get(id)?.epoch;
  }

  /**
   * Ends the window's current epoch (it was destroyed, its renderer died, or its main frame started a cross-document
   * navigation): the epoch is bumped and the document forgotten, so nothing is served until the next document commits. Returns
   * the epoch that ENDED (what `window.gone` carries), or undefined for an unknown window.
   */
  endEpoch(id: number): number | undefined {
    const st = this.#state.get(id);
    if (st === undefined) return undefined;
    const ended = st.epoch;
    st.epoch = ended + 1;
    st.document = undefined;
    return ended;
  }

  /** A listener for every closed window; returns its removal. */
  onClosed(listener: (id: number) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /**
   * The window-level sender checks, in order (the first failure refuses): a registered app window, the frame URL exactly the
   * window's app URL, the main frame, not destroyed, and the window's CURRENT document (OS-3.2). The window id, or the refusal.
   */
  checkAppSender(sender: AppSender): number | AppSenderRefusal {
    const entry = this.byWebContents(sender.webContentsId);
    if (entry === undefined) return "not_app_window";
    const frameUrl: unknown = sender.frameUrl; // read once: a getter cannot answer two different URLs
    if (typeof frameUrl !== "string" || withoutFragment(frameUrl) !== entry.appUrl) return "bad_frame";
    if (sender.isMainFrame !== true) return "not_main_frame";
    if (sender.destroyed !== false) return "destroyed";
    const st = this.#state.get(entry.id);
    if (st?.document === undefined || sender.document !== st.document) return "stale_document";
    return entry.id;
  }
}

/** The longest frame URL compared at all (OS-3.2b): a hostile frame cannot make main compare a huge string. */
export const MAX_FRAME_URL = 2048;

/** A URL without its fragment (everything from the first `#`), or undefined when it is too long; the rest is compared exactly. */
export function withoutFragment(url: string): string | undefined {
  if (url.length > MAX_FRAME_URL) return undefined;
  const at = url.indexOf("#");
  return at === -1 ? url : url.slice(0, at);
}
