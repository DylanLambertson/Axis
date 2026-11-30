// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's channels to main (OS-3.2, docs/design/own-shell-main-seam.md §5). Electron-free; main passes `ipcMain`.
//
// Every handler runs the registry's sender check FIRST, before its payload is parsed: the app window, the exact app URL, the main
// frame, not destroyed, and the window's CURRENT document (so a request from a document whose epoch ended, still in flight after a
// reload began, is never attributed to the new epoch). A sender that fails gets NOTHING back.
//
// Every answer goes through `reply`, the ONLY way a handler answers (review S3): measured on Electron 45, a `WebFrameMain` follows
// the FRAME, not the document, so after a commit the same object posts into the NEW document. `reply` therefore re-checks at post
// time that the frame still holds the sending document and that it is still the window's current one; otherwise nothing is posted
// (and a port it carried is closed). Mandatory before any asynchronous answer (3.2b, DC-3b).
//
// - `axis:connect`: then the nonce, then the broker (rate limit, identity with the window's epoch, the channel). The renderer end
//   of the port goes back as `axis:connectResult { nonce, pty }`; `pty` is display only (no daemon code and no authority decision
//   reads it). A refusal is `{ nonce, error }` with the broker's closed reason; a bad nonce gets nothing.
// - `axis:projectAction` (OS-3b): after the sender check and the parse, main's project actions (own-project-actions.ts) answer
//   `{ nonce, outcome }` (and `projectId` on a status), through `reply`, for the window main resolved from the sender (never a
//   window or a path from the payload). Without them it answers `{ nonce, error: "not_available" }`.
// - `axis:terminalPort` (until DC-3b): `{ nonce, error: "not_available" }` for a good sender and a well-formed request; nothing
//   for anything else.
import { IPC_CHANNELS, IPC_REPLY_CHANNELS, documentOf, parseConnect, parseProjectAction, parseTerminalPort, type WindowRegistry } from "@axis/desktop-main";
import type { ConnectOutcome } from "@axis/daemon-host/main";
import { senderOf, type SenderEvent } from "./hardening.js";

/** The pty process's state as the renderer may show it (OS-3h end states). Informational only. */
export type PtyStatus = "ok" | "handover_failed" | "unavailable";

export interface ReplyFrame {
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
  readonly processId?: number;
  readonly frameToken?: string;
  readonly detached?: boolean;
}

/** The payload parsers (injectable for the sender-first tests; main passes none and gets preload-contract.ts's). */
export interface RendererIpcParsers {
  readonly connect: (payload: unknown) => string | undefined;
  readonly projectAction: (payload: unknown) => { readonly nonce: string } | undefined;
  readonly terminalPort: (payload: unknown) => { readonly nonce: string } | undefined;
}

export type RendererIpcEvent = SenderEvent & { readonly senderFrame: (NonNullable<SenderEvent["senderFrame"]> & ReplyFrame) | null | undefined };

export type RendererIpcEventName = "connected" | "refused" | "dropped" | "not_available" | "project_action";

export interface RendererIpcDeps<P, E extends RendererIpcEvent> {
  readonly ipcMain: { on(channel: string, listener: (event: E, ...args: unknown[]) => void): unknown };
  readonly registry: WindowRegistry;
  readonly broker: { connectApp(appWindowId: number, windowEpoch: number, nonce: unknown): ConnectOutcome<P>; windowClosed(appWindowId: number): void };
  readonly closePort: (port: P) => void;
  readonly ptyStatus: () => PtyStatus;
  readonly parsers?: RendererIpcParsers;
  /** OS-3b: main's project actions; the window id is main's own (from the sender check). */
  readonly projects?: { act(codeWindowId: number, request: unknown): Promise<unknown> };
  /** `count`: for a coalesced connect refusal, how many refusals the line stands for (OS-3.2b). */
  readonly onEvent?: (event: RendererIpcEventName, channel: string, reason?: string, count?: number) => void;
  /** Monotonic milliseconds, for coalescing the refusal log (default `performance.now`). */
  readonly now?: () => number;
}

/**
 * A refused connect is logged at most once a second per window and reason, with the count since the last line (OS-3.2b). The
 * refusals after a window's last line are carried to its next line, or written when the window closes.
 */
export const REFUSAL_LOG_INTERVAL_MS = 1000;

/** Refusals that get no answer: the sender learns nothing (as the Code OSS overlay). */
const SILENT = new Set(["bad_nonce", "destroyed"]);

export function registerRendererIpc<P, E extends RendererIpcEvent>(deps: RendererIpcDeps<P, E>): void {
  const emit = (event: RendererIpcEventName, channel: string, reason?: string, count?: number): void => {
    try {
      deps.onEvent?.(event, channel, reason, count);
    } catch {
      // an observer changes nothing
    }
  };
  // The connect refusal log, coalesced: a page that loops (or a hostile one) costs one line a second per window and reason.
  const now = deps.now ?? (() => performance.now());
  const refusalLog = new Map<string, { at: number; pending: number }>();
  const logRefusal = (windowId: number, reason: string): void => {
    const key = `${windowId}:${reason}`;
    const t = now();
    const entry = refusalLog.get(key) ?? { at: -Infinity, pending: 0 };
    entry.pending++;
    if (t - entry.at >= REFUSAL_LOG_INTERVAL_MS) {
      emit("refused", IPC_CHANNELS.connect, reason, entry.pending);
      entry.at = t;
      entry.pending = 0;
    }
    refusalLog.set(key, entry);
  };
  const parse: RendererIpcParsers = deps.parsers ?? { connect: parseConnect, projectAction: parseProjectAction, terminalPort: parseTerminalPort };
  interface Admitted {
    readonly id: number;
    readonly frame: ReplyFrame;
    /** The sending document, as the sender check matched it. */
    readonly document: string;
  }
  /** The sender check, first. The window id, the frame and its document, or undefined (and nothing is sent). */
  const admit = (event: E, channel: string): Admitted | undefined => {
    let id: number | string;
    try {
      id = deps.registry.checkAppSender(senderOf(event));
    } catch {
      id = "bad_frame";
    }
    const frame = event.senderFrame;
    const document = deps.registry.documentOf(typeof id === "number" ? id : -1);
    if (typeof id !== "number" || frame === null || frame === undefined || document === undefined) {
      emit("dropped", channel, typeof id === "string" ? id : "no_frame");
      return undefined;
    }
    return { id, frame, document };
  };
  /** The ONLY way to answer: posts only while the frame still holds the sending document and it is still the window's current one. */
  const reply = (to: Admitted, channel: string, message: unknown, transfer?: unknown[]): boolean => {
    try {
      if (documentOf(to.frame as never) !== to.document || deps.registry.documentOf(to.id) !== to.document) {
        emit("dropped", channel, "document_changed");
        return false;
      }
      if (transfer === undefined) to.frame.postMessage(channel, message);
      else to.frame.postMessage(channel, message, transfer);
      return true;
    } catch {
      return false;
    }
  };

  deps.registry.onClosed((id) => {
    deps.broker.windowClosed(id);
    for (const [key, entry] of [...refusalLog]) {
      if (!key.startsWith(`${id}:`)) continue;
      if (entry.pending > 0) emit("refused", IPC_CHANNELS.connect, key.slice(key.indexOf(":") + 1), entry.pending);
      refusalLog.delete(key);
    }
  });

  deps.ipcMain.on(IPC_CHANNELS.connect, (event, ...args) => {
    const admitted = admit(event, IPC_CHANNELS.connect);
    if (admitted === undefined) return;
    const nonce = parse.connect(args[0]);
    const epoch = deps.registry.epochOf(admitted.id);
    if (nonce === undefined || args.length !== 1 || epoch === undefined) return emit("dropped", IPC_CHANNELS.connect, "bad_payload");
    const out = deps.broker.connectApp(admitted.id, epoch, nonce);
    if (out.ok) {
      let pty: PtyStatus = "ok";
      try {
        pty = deps.ptyStatus();
      } catch {
        pty = "unavailable";
      }
      if (!reply(admitted, IPC_REPLY_CHANNELS.connect, { nonce, pty }, [out.port])) {
        try {
          deps.closePort(out.port);
        } catch {
          // already closed
        }
        return emit("dropped", IPC_CHANNELS.connect, "reply_failed");
      }
      return emit("connected", IPC_CHANNELS.connect);
    }
    logRefusal(admitted.id, out.reason);
    if (!SILENT.has(out.reason)) reply(admitted, IPC_REPLY_CHANNELS.connect, { nonce, error: out.reason });
  });

  const notAvailable = (channel: string, replyChannel: string, parsePayload: (payload: unknown) => { readonly nonce: string } | undefined) =>
    deps.ipcMain.on(channel, (event, ...args) => {
      const admitted = admit(event, channel);
      if (admitted === undefined) return;
      const request = args.length === 1 ? parsePayload(args[0]) : undefined;
      if (request === undefined) return emit("dropped", channel, "bad_payload");
      emit("not_available", channel);
      reply(admitted, replyChannel, { nonce: request.nonce, error: "not_available" });
    });
  const projects = deps.projects;
  if (projects === undefined) notAvailable(IPC_CHANNELS.projectAction, IPC_REPLY_CHANNELS.projectAction, (p) => parse.projectAction(p));
  else
    deps.ipcMain.on(IPC_CHANNELS.projectAction, (event, ...args) => {
      const admitted = admit(event, IPC_CHANNELS.projectAction);
      if (admitted === undefined) return;
      const request = args.length === 1 ? parse.projectAction(args[0]) : undefined;
      if (request === undefined) return emit("dropped", IPC_CHANNELS.projectAction, "bad_payload");
      let answered: Promise<unknown>;
      try {
        answered = Promise.resolve(projects.act(admitted.id, request));
      } catch {
        answered = Promise.resolve(undefined);
      }
      // A parsed request always gets an answer (its nonce passed the parser): a refusal or a failure of the actions is the closed
      // `unavailable`, so the renderer never waits out its bound. Only a request that did not parse gets nothing (no trusted nonce).
      const unavailable = (why: string): void => {
        emit("dropped", IPC_CHANNELS.projectAction, why);
        reply(admitted, IPC_REPLY_CHANNELS.projectAction, { nonce: request.nonce, outcome: "unavailable" });
      };
      void answered.then(
        (result) => {
          if (result === undefined) return unavailable("refused");
          emit("project_action", IPC_CHANNELS.projectAction);
          reply(admitted, IPC_REPLY_CHANNELS.projectAction, result);
        },
        () => unavailable("failed"),
      );
    });
  notAvailable(IPC_CHANNELS.terminalPort, IPC_REPLY_CHANNELS.terminalPort, (p) => parse.terminalPort(p));
}
