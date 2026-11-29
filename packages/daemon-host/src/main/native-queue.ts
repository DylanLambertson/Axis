// Copyright (c) 2026 Dylan Lambertson. All rights reserved.

/**
 * `native.confirm` (ticket X1c, `docs/design/main-answers.md` section 3.2): one modal dialog at a time, on the window the
 * request names, answered `native.result` with the request's own proof. A window that is gone or never connected, an entry that
 * waited past the challenge's lifetime, a full queue and a dialog that throws are all `confirmed: false`. A second request for a
 * challenge that is already waiting is ignored. `dispose` answers nothing more. The proof is held only until the answer is sent.
 *
 * An OPEN dialog is bounded too: when the challenge's lifetime (counted from the request's arrival) runs out, the dialog's signal
 * is aborted (Electron closes the box), the request is answered `false` (`expired`) and the next request's dialog opens. A dialog
 * the user walked away from therefore cannot hold back confirmations for every other window, and a late click is never applied.
 */

export interface NativeDialogPort {
  /** Show the dialog modal on the code window; `true` only for the confirm button. */
  confirm(request: { readonly codeWindowId: number; readonly summary: string; readonly signal: AbortSignal }): Promise<boolean>;
}

export interface NativeTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface NativeRequest {
  readonly challengeId: string;
  readonly proof: string;
  readonly windowId: string;
  readonly summary: string;
  /** OS-3.2b: the lifetime the request was made in; it resolves to a window only while that is the window's current epoch. */
  readonly windowEpoch?: number;
}

/**
 * A main-started choice dialog (the project actions, docs/design/project-registration-and-trust.md §4.2) that shares this queue
 * with `native.confirm`: the same one-open-at-a-time rule, waiting bound, 60 s lifetime and abort. `show` opens the modal box on
 * the code window and resolves the index of the button pressed; `done` is called exactly once.
 */
export interface ChoiceRequest {
  /** The code window the request came from (main resolved it from the IPC sender, never from a payload). */
  readonly codeWindowId: number;
  readonly show: (codeWindowId: number, signal: AbortSignal) => Promise<number>;
  readonly done: (result: { readonly index: number } | { readonly refused: NativeRefusal }) => void;
  /**
   * OS-3b, the own shell's folder picker (own-shell-project-actions.md §4): a dialog main cannot close (Electron's open dialog
   * takes no signal). It HOLDS the queue's single slot until `show` settles, so no confirmation is drawn alongside it, with no
   * 60 s bound (a slow browse is not cut off). When its window closes or its lifetime ends, `done` is answered `no_window` at
   * once (its result is then never applied), and the slot stays held. The hold is capped at `PICKER_HOLD_MAX_MS`: a picker that
   * never returns (hung, or left behind by a destroyed window) cannot wedge every confirmation, approvals included; at the cap it
   * is answered `expired` and the slot is freed, and a result arriving later is dropped (RR-114).
   */
  readonly unbounded?: true;
}

export const NATIVE_REFUSALS = ["no_window", "expired", "queue_full", "dialog_failed"] as const;
export type NativeRefusal = (typeof NATIVE_REFUSALS)[number];

export interface NativeQueueOptions {
  readonly dialog: NativeDialogPort;
  /** The live code window for `windowId`, in `windowEpoch` when given (undefined once that lifetime ended). */
  readonly codeWindowOf: (windowId: string, windowEpoch?: number) => number | undefined;
  /** Monotonic milliseconds. */
  readonly now: () => number;
  readonly ttlMs?: number;
  readonly maxWaiting?: number;
  readonly onRefused?: (reason: NativeRefusal) => void;
  /** The bound of an open dialog (default: the global timers). */
  readonly timers?: NativeTimers;
}

const realTimers: NativeTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as Parameters<typeof clearTimeout>[0]),
};

interface Entry {
  /** A `native.confirm`, or a main-started choice: exactly one is set. */
  readonly request?: NativeRequest;
  readonly choice?: ChoiceRequest;
  readonly at: number;
  readonly reply: (message: unknown) => void;
  /** An unbounded choice already answered while it still holds the slot. */
  answered?: boolean;
  /** A waiting entry given its own expiry timer (while an unbounded choice holds the slot, nothing pumps). */
  swept?: boolean;
}

export const DEFAULT_NATIVE_TTL_MS = 60_000;
/** The cap on an unbounded choice's hold of the slot (the folder picker): 10 minutes. */
export const PICKER_HOLD_MAX_MS = 600_000;
export const DEFAULT_NATIVE_WAITING = 16;

export class NativeQueue {
  readonly #o: NativeQueueOptions;
  readonly #ttl: number;
  readonly #max: number;
  readonly #waiting: Entry[] = [];
  #open: Entry | undefined;
  #openTimer: unknown;
  #openAbort: AbortController | undefined;
  /** The window the open dialog is attached to. */
  #openWindow: number | undefined;
  #disposed = false;

  constructor(options: NativeQueueOptions) {
    this.#o = options;
    this.#ttl = options.ttlMs ?? DEFAULT_NATIVE_TTL_MS;
    this.#max = options.maxWaiting ?? DEFAULT_NATIVE_WAITING;
  }

  get size(): number {
    return this.#waiting.length + (this.#open === undefined ? 0 : 1);
  }

  push(request: NativeRequest, reply: (message: unknown) => void): void {
    if (this.#disposed) return;
    const id = request.challengeId;
    if (this.#open?.request?.challengeId === id || this.#waiting.some((e) => e.request?.challengeId === id)) return;
    const entry: Entry = { request, at: this.#o.now(), reply };
    if (this.size >= this.#max) return this.#answer(entry, false, "queue_full");
    this.#waiting.push(entry);
    this.#pump();
    this.#sweepWaiting();
  }

  /** A main-started choice dialog in the same queue (see `ChoiceRequest`). */
  pushChoice(choice: ChoiceRequest): void {
    if (this.#disposed) return;
    const entry: Entry = { choice, at: this.#o.now(), reply: () => undefined };
    if (this.size >= this.#max) return this.#answer(entry, false, "queue_full");
    this.#waiting.push(entry);
    this.#pump();
    this.#sweepWaiting();
  }

  /**
   * Main closed the window (OS-3.2b): its waiting entries are refused now (`no_window`), and its open dialog is aborted and
   * answered false (`no_window`), so the next window's dialog opens at once instead of after the challenge's lifetime. A waiting
   * `native.confirm` whose window can no longer be resolved is refused too (main may prune the window table first).
   */
  windowClosed(codeWindowId: number): void {
    if (this.#disposed) return;
    const gone = (e: Entry): boolean => {
      if (e.choice !== undefined) return e.choice.codeWindowId === codeWindowId;
      let id: number | undefined;
      try {
        id = this.#o.codeWindowOf((e.request as NativeRequest).windowId, (e.request as NativeRequest).windowEpoch);
      } catch {
        id = undefined;
      }
      return id === undefined || id === codeWindowId;
    };
    const refused = this.#waiting.filter(gone);
    for (let i = this.#waiting.length - 1; i >= 0; i--) if (gone(this.#waiting[i] as Entry)) this.#waiting.splice(i, 1);
    for (const e of refused) this.#answer(e, false, "no_window");
    const open = this.#open;
    if (open === undefined || this.#openWindow !== codeWindowId) return;
    if (open.choice?.unbounded === true) {
      // Answered now and never applied; the slot stays held until the picker returns (main cannot close it).
      if (open.answered !== true) {
        open.answered = true;
        this.#answer(open, false, "no_window");
      }
      return;
    }
    this.#close(open, false, "no_window");
  }

  dispose(): void {
    // A main-started choice gets its closed answer (`dialog_failed`: the caller reports it unavailable), so nothing waits on a
    // queue that is gone; a `native.confirm` gets nothing more (the host times out, which is a refusal).
    const choices = [...this.#waiting, ...(this.#open === undefined ? [] : [this.#open])].filter((e) => e.choice !== undefined && e.answered !== true);
    this.#disposed = true;
    this.#waiting.length = 0;
    this.#settleOpen();
    this.#open = undefined;
    for (const e of choices) {
      try {
        e.choice?.done({ refused: "dialog_failed" });
      } catch {
        // the caller's own handling never changes the queue
      }
    }
  }

  #pump(): void {
    while (!this.#disposed && this.#open === undefined && this.#waiting.length > 0) {
      // An approval (`native.confirm`) waiting goes before a project dialog that has not opened yet: a project action can delay
      // an approval only by a dialog that is already open (at most the 60 s lifetime), never by waiting in front of it.
      const first = this.#waiting.findIndex((e) => e.request !== undefined);
      const entry = this.#waiting.splice(first >= 0 ? first : 0, 1)[0] as Entry;
      if (this.#o.now() - entry.at > this.#ttl) {
        this.#answer(entry, false, "expired");
        continue;
      }
      let codeWindowId: number | undefined;
      try {
        codeWindowId = entry.choice !== undefined ? entry.choice.codeWindowId : this.#o.codeWindowOf((entry.request as NativeRequest).windowId, (entry.request as NativeRequest).windowEpoch);
      } catch {
        codeWindowId = undefined;
      }
      if (codeWindowId === undefined) {
        this.#answer(entry, false, "no_window");
        continue;
      }
      this.#open = entry;
      this.#openWindow = codeWindowId;
      const abort = new AbortController();
      this.#openAbort = abort;
      const timers = this.#o.timers ?? realTimers;
      const left = Math.max(0, this.#ttl - (this.#o.now() - entry.at));
      this.#openTimer = timers.set(() => this.#close(entry, false, "expired"), entry.choice?.unbounded === true ? PICKER_HOLD_MAX_MS : left);
      let shown: Promise<boolean | number>;
      try {
        const window = codeWindowId;
        shown = Promise.resolve(entry.choice !== undefined ? entry.choice.show(window, abort.signal) : this.#o.dialog.confirm({ codeWindowId: window, summary: (entry.request as NativeRequest).summary, signal: abort.signal }));
      } catch (e) {
        shown = Promise.reject(e);
      }
      shown.then(
        (v) => this.#close(entry, entry.choice !== undefined ? v : v === true, undefined),
        () => this.#close(entry, false, "dialog_failed"),
      );
      if (entry.choice?.unbounded === true) this.#sweepWaiting();
    }
  }

  /**
   * While an unbounded choice (the picker) holds the slot, nothing pumps, so each waiting entry gets its own timer and is answered
   * `expired` at its 60 s lifetime: the queue never fills behind an open picker, and a confirmation fails closed in time.
   */
  #sweepWaiting(): void {
    if (this.#disposed || this.#open?.choice?.unbounded !== true) return;
    const timers = this.#o.timers ?? realTimers;
    for (const entry of this.#waiting) {
      if (entry.swept === true) continue;
      entry.swept = true;
      timers.set(() => {
        const at = this.#waiting.indexOf(entry);
        if (this.#disposed || at < 0) return;
        this.#waiting.splice(at, 1);
        this.#answer(entry, false, "expired");
      }, Math.max(0, this.#ttl - (this.#o.now() - entry.at)));
    }
  }

  #close(entry: Entry, confirmed: boolean | number, reason: NativeRefusal | undefined): void {
    if (this.#open !== entry) return; // disposed, or already ended by its time bound
    this.#settleOpen();
    this.#open = undefined;
    if (entry.answered !== true) this.#answer(entry, confirmed, reason);
    this.#pump();
  }

  /** Clear the open dialog's timer and abort its signal (closes a dialog still showing). */
  #settleOpen(): void {
    if (this.#openTimer !== undefined) (this.#o.timers ?? realTimers).clear(this.#openTimer);
    this.#openTimer = undefined;
    const abort = this.#openAbort;
    this.#openAbort = undefined;
    this.#openWindow = undefined;
    abort?.abort();
  }

  #answer(entry: Entry, confirmed: boolean | number, reason: NativeRefusal | undefined): void {
    if (this.#disposed) return;
    if (reason !== undefined) {
      try {
        this.#o.onRefused?.(reason);
      } catch {
        // an observer never changes the answer
      }
    }
    if (entry.choice !== undefined) {
      const index = typeof confirmed === "number" && Number.isSafeInteger(confirmed) ? confirmed : undefined;
      try {
        entry.choice.done(reason !== undefined || index === undefined ? { refused: reason ?? "dialog_failed" } : { index });
      } catch {
        // the caller's own handling never changes the queue
      }
      return;
    }
    const { challengeId, proof, windowId } = entry.request as NativeRequest;
    try {
      entry.reply({ type: "native.result", challengeId, proof, confirmed: confirmed === true, windowId });
    } catch {
      // a closed channel: the host times out, which is a refusal
    }
  }
}
