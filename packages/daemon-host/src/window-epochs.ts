// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The desktop windows' lifetime epochs as the host enforces them (OS-3.2, docs/design/own-shell-main-seam.md §5, review S2).
//
// Main numbers each app window's lifetimes (1, 2, ...) and signs the current one into a desktop identity (`windowEpoch`). On
// `window.gone { windowId, epoch }` (the epoch that ENDED) the host:
// - records the window's ended high-water mark (a later, lower `window.gone` never lowers it);
// - closes every live session of that window whose identity carries an epoch at or below it (`Daemon.closeSessions`: in-flight
//   calls are aborted, challenges withdrawn);
// - refuses at accept any identity signed with an epoch at or below it (the verifier below), so an attestation minted before the
//   end, or replayed late, is never served.
// An identity with no epoch (the Code OSS shell signs none) is never matched: that shell keeps its own window lifetime handling.
// The verifier refuses early, and the composition passes `ended` to the daemon's `admit` too, which runs in the SAME synchronous
// block as the session's registration (review 2 N1): the guarantee does not rest on how `window.gone` is delivered.
//
// Bounded: at most `maxWindows` high-water marks, the oldest dropped first. Main never reuses a window id, so a dropped mark belongs
// to a window long closed, for which main mints no identity any more.
import type { Identity, IdentityVerifier } from "@axis/daemon";

export const DEFAULT_EPOCH_WINDOWS = 4096;

export interface WindowEpochs {
  /** Main's `window.gone`: every lifetime of `windowId` up to `epoch` has ended. A bad id or epoch is ignored. */
  gone(windowId: string, epoch: number): void;
  /** True for a desktop identity whose signed epoch has ended. An identity without one is never ended here. */
  ended(identity: Pick<Identity, "windowId" | "clientKind"> & { readonly windowEpoch?: number | undefined }): boolean;
  /** The window's ended high-water mark (for tests and the log). */
  endedAt(windowId: string): number | undefined;
  readonly size: number;
}

export function createWindowEpochs(options: { readonly maxWindows?: number } = {}): WindowEpochs {
  const max = options.maxWindows ?? DEFAULT_EPOCH_WINDOWS;
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("window epochs: maxWindows must be a positive integer");
  const marks = new Map<string, number>();
  return {
    gone(windowId, epoch) {
      if (typeof windowId !== "string" || windowId === "" || !Number.isSafeInteger(epoch) || epoch < 1) return;
      const prev = marks.get(windowId);
      if (prev !== undefined && prev >= epoch) return;
      marks.delete(windowId); // re-inserted last: the most recent window is the last dropped
      marks.set(windowId, epoch);
      while (marks.size > max) {
        const oldest = marks.keys().next().value as string;
        marks.delete(oldest);
      }
    },
    ended(identity) {
      if (identity.clientKind !== "desktop") return false;
      const epoch = identity.windowEpoch;
      if (epoch === undefined) return false;
      const mark = marks.get(identity.windowId);
      return mark !== undefined && epoch <= mark;
    },
    endedAt: (windowId) => marks.get(windowId),
    get size() {
      return marks.size;
    },
  };
}

/** The daemon's identity verifier, refusing an identity whose window epoch has ended (`undefined`: the daemon's `hello-rejected`). */
export function epochGuardedVerifier<V extends IdentityVerifier>(verifier: V, epochs: WindowEpochs): IdentityVerifier {
  return {
    async verify(attestation) {
      const identity = await verifier.verify(attestation);
      if (identity === undefined) return undefined;
      return epochs.ended(identity as Identity & { windowEpoch?: number }) ? undefined : identity;
    },
  };
}

/** `window.gone` in the host: record the end, then close that window's ended sessions. Returns how many were closed. */
export function endWindowEpoch(epochs: WindowEpochs, daemon: { closeSessions(match: (identity: Identity) => boolean): number }, windowId: string, epoch: number): number {
  epochs.gone(windowId, epoch);
  return daemon.closeSessions((i) => i.windowId === windowId && epochs.ended(i as Identity & { windowEpoch?: number }));
}
