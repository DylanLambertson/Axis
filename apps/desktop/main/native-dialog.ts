// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `native.confirm` in the own shell (OS-3.2b, docs/design/own-shell-main-seam.md §5): the daemon's NativeQueue decides WHICH
// request is shown and when it ends (one dialog at a time, the challenge's lifetime, a window's close); this port only draws it.
//
// - Every option is main's own. The daemon contributes the summary only, and main sanitises it again (dialog-text.ts) whatever
//   the daemon's schema already checked. Nothing in a request can choose the buttons, the default, the title or the window.
// - Cancel is first, the default and the cancel answer, on every OS; `noLink` keeps the Windows command-link style off.
// - Confirmed only for the Confirm button, and only while the signal is not aborted: a late click after the expiry or after the
//   window closed never confirms.
// - The window is the live app window main registered for that id. A missing or destroyed window answers false without a dialog.
//   Main never destroys or closes a dialog's window from outside: the abort signal closes the dialog (Electron's own path).
import { sanitizeDialogText } from "@axis/desktop-main";
import type { NativeDialogPort } from "@axis/daemon-host/main";

export const NATIVE_MESSAGE = "Confirm this action?";
export const NATIVE_BUTTONS = Object.freeze(["Cancel", "Confirm"] as const);
export const NATIVE_CONFIRM = 1;

export interface NativeConfirmOptions {
  readonly type: "warning";
  readonly message: string;
  readonly detail: string;
  readonly buttons: string[];
  readonly defaultId: 0;
  readonly cancelId: 0;
  readonly noLink: true;
  readonly signal: AbortSignal;
}

/** How the request's own words are shown: labelled and quoted, so they read as the request's data, never as main's text. */
// A double quote inside the summary becomes ' so it cannot close the quote and pass for main's own words (review 2 N4).
export const nativeDetail = (summary: unknown): string => `Request: "${sanitizeDialogText(summary).replace(/"/g, "'")}"`;

/** The dialog's options: fixed, except the sanitised, quoted summary. */
export function nativeConfirmOptions(summary: unknown, signal: AbortSignal): NativeConfirmOptions {
  return { type: "warning", message: NATIVE_MESSAGE, detail: nativeDetail(summary), buttons: [...NATIVE_BUTTONS], defaultId: 0, cancelId: 0, noLink: true, signal };
}

export interface NativeDialogDeps<W> {
  /** The live app window for a registry id, or undefined when it is gone or destroyed. */
  readonly windowFor: (id: number) => W | undefined;
  readonly showMessageBox: (window: W, options: NativeConfirmOptions) => Promise<{ readonly response: number }>;
  /** Closed events only (no summary, no window): the dialog was shown, and how it settled. */
  readonly onEvent?: (event: { readonly kind: "native"; readonly event: "shown" | "aborted" | "settled"; readonly confirmed?: boolean; readonly aborted?: boolean }) => void;
}

export function createNativeDialog<W>(deps: NativeDialogDeps<W>): NativeDialogPort {
  return {
    async confirm(request) {
      const { codeWindowId, summary, signal } = request;
      if (signal.aborted) return false;
      let win: W | undefined;
      try {
        win = deps.windowFor(codeWindowId);
      } catch {
        win = undefined;
      }
      if (win === undefined) return false;
      const emit = (e: Parameters<NonNullable<NativeDialogDeps<W>["onEvent"]>>[0]): void => {
        try {
          deps.onEvent?.(e);
        } catch {
          // an observer changes nothing
        }
      };
      let answer: { readonly response: number } | undefined;
      // The moment the queue gives the dialog up (its window's lifetime ended, the challenge expired, the queue closed): emitted
      // synchronously when the signal aborts, so it can be ordered against what caused it (the dialog settles a little later).
      signal.addEventListener("abort", () => emit({ kind: "native", event: "aborted" }), { once: true });
      try {
        const shown = deps.showMessageBox(win, nativeConfirmOptions(summary, signal));
        // After Electron accepted the call (it returned its promise): this says the dialog was asked for, not that a window was drawn.
        emit({ kind: "native", event: "shown" });
        answer = await shown;
      } catch {
        emit({ kind: "native", event: "settled", confirmed: false, aborted: signal.aborted });
        return false;
      }
      const confirmed = !signal.aborted && answer?.response === NATIVE_CONFIRM;
      emit({ kind: "native", event: "settled", confirmed, aborted: signal.aborted });
      return confirmed;
    },
  };
}
