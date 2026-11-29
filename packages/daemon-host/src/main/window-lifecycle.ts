// Copyright (c) 2026 Dylan Lambertson. All rights reserved.

import { windowIdOf } from "./connect-broker.js";

/**
 * Main's `window.gone` sender (PV-K2 K2-g4a, `docs/design/plugin-grant-contract.md` section 8.4). Main owns the window lifecycle:
 * when a code window is destroyed, when its renderer dies, and when its main frame starts a navigation (a reload included, before
 * the new document can connect), the shell calls `windowGone` with the window's numeric id, and the daemon host ends that
 * window's lifetime epoch even if a connection's close was never reported. The message and the new document's `connect` share one
 * ordered control channel, so the host ends the old lifetime before it sees the new connection. It depends on no shell: the own shell's
 * main (own-shell plan OS-3) wires it; the Code OSS seam does not. The target is the supervisor (`DaemonSupervisor.windowGone`),
 * which posts only while the host runs and only what the host's inbound schema accepts.
 */
export interface WindowGoneTarget {
  windowGone(windowId: string, epoch: number): boolean;
}

export interface WindowGoneSender {
  /**
   * `true` when the message was posted. `epoch` is the window's lifetime epoch that just ENDED (OS-3.2). A non-integer, negative
   * or over-long id, or an epoch that is not a safe integer of at least 1, is refused; a throwing target is `false`.
   */
  windowGone(codeWindowId: number, epoch: number): boolean;
}

/** The largest id whose `w<n>` the host's schema accepts (ten digits). */
const MAX_CODE_WINDOW_ID = 9_999_999_999;

export function createWindowGoneSender(target: WindowGoneTarget): WindowGoneSender {
  return {
    windowGone(codeWindowId: number, epoch: number): boolean {
      if (typeof codeWindowId !== "number" || !Number.isSafeInteger(codeWindowId) || codeWindowId < 0 || codeWindowId > MAX_CODE_WINDOW_ID) return false;
      if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 1) return false;
      try {
        return target.windowGone(windowIdOf(codeWindowId), epoch) === true;
      } catch {
        return false;
      }
    },
  };
}
