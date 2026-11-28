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

/** The dialog's options: fixed, except the sanitised summary. */
export function nativeConfirmOptions(summary: unknown, signal: AbortSignal): NativeConfirmOptions {
  return { type: "warning", message: NATIVE_MESSAGE, detail: sanitizeDialogText(summary), buttons: [...NATIVE_BUTTONS], defaultId: 0, cancelId: 0, noLink: true, signal };
}

export interface NativeDialogDeps<W> {
  /** The live app window for a registry id, or undefined when it is gone or destroyed. */
  readonly windowFor: (id: number) => W | undefined;
  readonly showMessageBox: (window: W, options: NativeConfirmOptions) => Promise<{ readonly response: number }>;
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
      let answer: { readonly response: number } | undefined;
      try {
        answer = await deps.showMessageBox(win, nativeConfirmOptions(summary, signal));
      } catch {
        return false;
      }
      return !signal.aborted && answer?.response === NATIVE_CONFIRM;
    },
  };
}
