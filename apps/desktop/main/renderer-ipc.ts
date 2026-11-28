// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's channels to main (OS-3.2, docs/design/own-shell-main-seam.md §5). Electron-free; main passes `ipcMain`.
//
// Every handler runs the registry's sender check FIRST, before its payload is parsed: the app window, the exact app URL, the main
// frame, not destroyed, and the window's CURRENT document (so a request from a document whose epoch ended, still in flight after a
// reload began, is never attributed to the new epoch). A sender that fails gets NOTHING back. The answer goes to the sending frame
// itself, never to whatever document the window holds by then.
//
// - `axis:connect`: then the nonce, then the broker (rate limit, identity with the window's epoch, the channel). The renderer end
//   of the port goes back as `axis:connectResult { nonce, pty }`; `pty` is display only (no daemon code and no authority decision
//   reads it). A refusal is `{ nonce, error }` with the broker's closed reason; a bad nonce gets nothing.
// - `axis:projectAction` (until OS-3b) and `axis:terminalPort` (until DC-3b): `{ nonce, error: "not_available" }` for a good
//   sender and a well-formed request; nothing for anything else.
import { IPC_CHANNELS, IPC_REPLY_CHANNELS, parseConnect, parseProjectAction, parseTerminalPort, type WindowRegistry } from "@axis/desktop-main";
import type { ConnectOutcome } from "@axis/daemon-host/main";
import { senderOf, type SenderEvent } from "./hardening.js";

/** The pty process's state as the renderer may show it (OS-3h end states). Informational only. */
export type PtyStatus = "ok" | "handover_failed" | "unavailable";

export interface ReplyFrame {
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
}

export type RendererIpcEvent = SenderEvent & { readonly senderFrame: (NonNullable<SenderEvent["senderFrame"]> & ReplyFrame) | null | undefined };

export type RendererIpcEventName = "connected" | "refused" | "dropped" | "not_available";

export interface RendererIpcDeps<P, E extends RendererIpcEvent> {
  readonly ipcMain: { on(channel: string, listener: (event: E, ...args: unknown[]) => void): unknown };
  readonly registry: WindowRegistry;
  readonly broker: { connectApp(appWindowId: number, windowEpoch: number, nonce: unknown): ConnectOutcome<P>; windowClosed(appWindowId: number): void };
  readonly closePort: (port: P) => void;
  readonly ptyStatus: () => PtyStatus;
  readonly onEvent?: (event: RendererIpcEventName, channel: string, reason?: string) => void;
}

/** Refusals that get no answer: the sender learns nothing (as the Code OSS overlay). */
const SILENT = new Set(["bad_nonce", "destroyed"]);

export function registerRendererIpc<P, E extends RendererIpcEvent>(deps: RendererIpcDeps<P, E>): void {
  const emit = (event: RendererIpcEventName, channel: string, reason?: string): void => {
    try {
      deps.onEvent?.(event, channel, reason);
    } catch {
      // an observer changes nothing
    }
  };
  /** The sender check, first. The window id and the frame to answer, or undefined (and nothing is sent). */
  const admit = (event: E, channel: string): { readonly id: number; readonly frame: ReplyFrame } | undefined => {
    let id: number | string;
    try {
      id = deps.registry.checkAppSender(senderOf(event));
    } catch {
      id = "bad_frame";
    }
    const frame = event.senderFrame;
    if (typeof id !== "number" || frame === null || frame === undefined) {
      emit("dropped", channel, typeof id === "string" ? id : "no_frame");
      return undefined;
    }
    return { id, frame };
  };
  const send = (frame: ReplyFrame, channel: string, message: unknown, transfer?: unknown[]): boolean => {
    try {
      if (transfer === undefined) frame.postMessage(channel, message);
      else frame.postMessage(channel, message, transfer);
      return true;
    } catch {
      return false;
    }
  };

  deps.registry.onClosed((id) => deps.broker.windowClosed(id));

  deps.ipcMain.on(IPC_CHANNELS.connect, (event, ...args) => {
    const admitted = admit(event, IPC_CHANNELS.connect);
    if (admitted === undefined) return;
    const nonce = parseConnect(args[0]);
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
      if (!send(admitted.frame, IPC_REPLY_CHANNELS.connect, { nonce, pty }, [out.port])) {
        try {
          deps.closePort(out.port);
        } catch {
          // already closed
        }
        return emit("dropped", IPC_CHANNELS.connect, "reply_failed");
      }
      return emit("connected", IPC_CHANNELS.connect);
    }
    emit("refused", IPC_CHANNELS.connect, out.reason);
    if (!SILENT.has(out.reason)) send(admitted.frame, IPC_REPLY_CHANNELS.connect, { nonce, error: out.reason });
  });

  const notAvailable = (channel: string, reply: string, parse: (payload: unknown) => { readonly nonce: string } | undefined) =>
    deps.ipcMain.on(channel, (event, ...args) => {
      const admitted = admit(event, channel);
      if (admitted === undefined) return;
      const request = args.length === 1 ? parse(args[0]) : undefined;
      if (request === undefined) return emit("dropped", channel, "bad_payload");
      emit("not_available", channel);
      send(admitted.frame, reply, { nonce: request.nonce, error: "not_available" });
    });
  notAvailable(IPC_CHANNELS.projectAction, IPC_REPLY_CHANNELS.projectAction, parseProjectAction);
  notAvailable(IPC_CHANNELS.terminalPort, IPC_REPLY_CHANNELS.terminalPort, parseTerminalPort);
}
