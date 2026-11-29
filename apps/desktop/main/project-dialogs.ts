// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The own shell's project dialogs as Electron draws them (OS-3b, docs/design/own-shell-project-actions.md §4). Electron-free:
// main passes `dialog` and its live window lookup. Only the DRAWING is here; the queue, the life checks, main's realpath and the
// button mapping are `@axis/daemon-host/main`'s own-project-actions.
//
// - The picker: `showOpenDialog(win, { properties: ["openDirectory"] })`, modal on the window. Electron 45's open dialog takes no
//   signal, so it cannot be closed from main (RR-114); a missing or destroyed window opens nothing (Cancel).
// - A choice dialog: Cancel is index 0, the default and the cancel answer, `noLink`, and the queue's signal closes it. Every
//   option is main's own; the daemon's words arrive already sanitised and labelled in `detail`.
import type { ProjectDialog } from "@axis/daemon-host/main";

export interface ProjectBoxOptions {
  readonly type: "question";
  readonly message: string;
  readonly detail: string;
  readonly buttons: string[];
  readonly defaultId: 0;
  readonly cancelId: 0;
  readonly noLink: true;
  readonly signal: AbortSignal;
}

export const projectBoxOptions = (d: ProjectDialog, signal: AbortSignal): ProjectBoxOptions => ({ type: "question", message: d.message, detail: d.detail, buttons: [...d.buttons], defaultId: 0, cancelId: 0, noLink: true, signal });

export interface ProjectDialogDeps<W> {
  readonly windowFor: (id: number) => W | undefined;
  readonly isFocused: (window: W) => boolean;
  readonly showOpenDialog: (window: W, options: { readonly properties: ["openDirectory"] }) => Promise<{ readonly canceled: boolean; readonly filePaths: readonly string[] }>;
  readonly showMessageBox: (window: W, options: ProjectBoxOptions) => Promise<{ readonly response: number }>;
}

export function projectDialogs<W>(deps: ProjectDialogDeps<W>): {
  pick(id: number): Promise<string | undefined>;
  focused(id: number): boolean;
  show(id: number, dialog: ProjectDialog, signal: AbortSignal): Promise<number>;
} {
  const win = (id: number): W | undefined => {
    try {
      return deps.windowFor(id);
    } catch {
      return undefined;
    }
  };
  return {
    async pick(id) {
      const w = win(id);
      if (w === undefined) return undefined;
      const r = await deps.showOpenDialog(w, { properties: ["openDirectory"] });
      const path = r.filePaths[0];
      return r.canceled || r.filePaths.length !== 1 || typeof path !== "string" || path === "" ? undefined : path;
    },
    focused(id) {
      const w = win(id);
      try {
        return w !== undefined && deps.isFocused(w) === true;
      } catch {
        return false;
      }
    },
    async show(id, dialog, signal) {
      const w = win(id);
      if (w === undefined || signal.aborted) return 0;
      const r = await deps.showMessageBox(w, projectBoxOptions(dialog, signal));
      return signal.aborted ? 0 : r.response;
    },
  };
}
