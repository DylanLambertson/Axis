// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// What the discard and the restore handlers share (DC-4e and DC-4f, docs/design/discard-handler.md): the file system's
// refusals by their wire reasons, the cancellation answer, the synchronous trust reader (T1 and T4), and the end of a
// call that wrote files (its final transaction, or the settlement of a file it left `replacing`).
import { AxisError } from "@axis/audit";
import { DaemonError, type HandlerContext } from "@axis/daemon";
import type { Journal } from "@axis/journal";
import { DiscardFsRefusal, type SweepOptions } from "../bindings/discard-fs.js";
import type { createDiscardCore, SweepOutcome } from "./core.js";
import { discardError } from "./errors.js";
import type { ObservePort } from "./settle.js";

/** The discard file system's refusal by its wire reason. */
const FS_REASONS: Readonly<Record<DiscardFsRefusal["reason"], readonly [string, string | undefined]>> = {
  symlink: ["E_CONFLICT", "symlink"], alias: ["E_CONFLICT", "alias"], hard_link: ["E_CONFLICT", "hard_link"], not_owned: ["E_CONFLICT", "not_owned"],
  not_writable: ["E_CONFLICT", "not_writable"], too_large: ["E_CONFLICT", "backup_quota"], changed: ["E_CONFLICT", "changed"],
  not_found: ["E_NOT_FOUND", "file_not_found"], unsafe_path: ["E_CONFLICT", "unsafe_path"], unavailable: ["E_UNAVAILABLE", undefined], unsupported: ["E_UNAVAILABLE", undefined],
  busy: ["E_BACKPRESSURE", undefined],
};
export const fsAnswer = (e: unknown): never => {
  if (e instanceof DiscardFsRefusal) {
    const [code, reason] = FS_REASONS[e.reason];
    throw new AxisError(code as "E_CONFLICT", "refused", reason === undefined ? {} : { reason });
  }
  throw e;
};

/**
 * The workspace call itself refused by the discard file system: an unadmitted workspace (`workspace_not_ready`), the
 * shared files call limit full (`E_BACKPRESSURE`, bare and retryable: the call took no slot and did nothing), anything
 * else `E_UNAVAILABLE`.
 */
export const workspaceCallAnswer = (e: unknown): never => {
  if (e instanceof DiscardFsRefusal) {
    if (e.reason === "busy") throw new AxisError("E_BACKPRESSURE", "busy");
    throw e.reason === "not_found" ? discardError("workspace_not_ready") : new AxisError("E_UNAVAILABLE", "refused");
  }
  throw e;
};

export const cancelled = (): DaemonError => new DaemonError("E_CANCELLED", "The discard was cancelled");

/**
 * T1 and T4, synchronously, as the trust gate reads them: the project still trusted AND still the same repository the
 * gate checked (its path, common directory and git directory id, read once when the reader is built, right after the
 * gate's admission), and no revoke of the caller's window(s) for this workspace.
 */
export function trustReader(
  journal: Pick<Journal, "getProject">,
  revoked: { isRevoked(subject: { readonly windowId: string; readonly workspaceId?: string }): boolean },
  context: HandlerContext,
  projectId: string,
  workspaceId: string,
): () => boolean {
  const identity = context.identity as { readonly windowId: string; readonly hostWindowId?: string };
  const windows = identity.hostWindowId === undefined ? [identity.windowId] : [identity.windowId, identity.hostWindowId];
  const admitted = journal.getProject(projectId);
  return () => {
    const now = journal.getProject(projectId);
    return (
      admitted !== undefined && now !== undefined && now.trusted === true &&
      now.path === admitted.path && now.commonDir === admitted.commonDir && now.gitDirId === admitted.gitDirId &&
      windows.every((w) => !revoked.isRevoked({ windowId: w, workspaceId }))
    );
  };
}

/** How long one observation, and all of one operation's, may take before the rest count as `neither`. */
export const OBSERVE_FILE_MS = 5_000;
export const OBSERVE_OPERATION_MS = 30_000;

/**
 * The end of a call that wrote files, under the project mutex. First the sweep of the operation's own directories for
 * the call's own leftovers (a temporary file a write could not remove), with no grace, bounded by the same deadline;
 * then the final transaction, or, when a file was left `replacing` (refused before its rename), settlement by
 * observation with a deadline per file and per operation (each such file `uncertain`, consistent with what it holds now).
 * Both rows are the user's: this is the user's call ending.
 */
export async function finishOrSettle(
  deps: {
    readonly core: Pick<ReturnType<typeof createDiscardCore>, "finish" | "settle">;
    readonly journal: Pick<Journal, "discardReads">;
    readonly observe: ObservePort;
    readonly sweepTemps: (workspaceId: string, paths: readonly string[], signal: AbortSignal, o?: SweepOptions) => Promise<number>;
    /** Live settlement, for its in-process retry of a sweep that could not remove everything. */
    readonly settlement?: { readonly retrySweep?: (workspaceId: string, paths: readonly string[]) => void };
    /** The end's deadline (default OBSERVE_OPERATION_MS; 1 to that): the sweep and the observations together. */
    readonly endDeadlineMs?: number;
  },
  operationId: string,
  workspaceId: string,
  unsettled: boolean,
  paths: readonly string[],
): Promise<void> {
  const budget = deps.endDeadlineMs;
  const ends = performance.now() + (typeof budget === "number" && Number.isSafeInteger(budget) && budget >= 1 && budget <= OBSERVE_OPERATION_MS ? budget : OBSERVE_OPERATION_MS);
  const bounded = async <T>(work: (signal: AbortSignal) => Promise<T>, ms: number, late: T): Promise<T> => {
    const ac = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([work(ac.signal), new Promise<T>((r) => (timer = setTimeout(() => (ac.abort(), r(late)), Math.max(1, ms)) as unknown as NodeJS.Timeout))]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  // The sweep, cut off at the deadline: then aborted (it stops at its next entry) and awaited, bounded once more, so no
  // sweep of this call still runs once the mutex is released.
  let sweep: SweepOutcome;
  let left = 0;
  let refused = false;
  try {
    const ac = new AbortController();
    const work = deps.sweepTemps(workspaceId, paths, ac.signal, { graceMs: 0, report: (n) => void (left = n) });
    work.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const n = await Promise.race([work, new Promise<"late">((r) => (timer = setTimeout(() => r("late"), Math.max(1, ends - performance.now())) as unknown as NodeJS.Timeout))]).finally(() => clearTimeout(timer));
    if (n === "late") {
      ac.abort();
      await bounded(() => work.then(() => undefined, () => undefined), OBSERVE_FILE_MS, undefined);
      sweep = "failed";
    } else {
      sweep = Number.isSafeInteger(n) && n >= 0 ? { removed: n, left } : "failed";
    }
  } catch (e) {
    sweep = "failed";
    refused = e instanceof DiscardFsRefusal; // the workspace call itself refused: nothing a retry could do now
  }
  // What it found and could not remove is retried at this workspace's next live settlement (in this process only).
  if ((sweep === "failed" && !refused) || left > 0) deps.settlement?.retrySweep?.(workspaceId, paths);
  if (!unsettled) {
    deps.core.finish(operationId, sweep);
    return;
  }
  const seen = new Map<string, "after" | "before" | "neither">();
  for (const f of deps.journal.discardReads.privateFiles(operationId)) {
    if (f.state !== "replacing") continue;
    const left = ends - performance.now();
    const got = left <= 0 ? null : await bounded((signal) => deps.observe(workspaceId, f.path, signal).catch(() => null), Math.min(OBSERVE_FILE_MS, left), null);
    seen.set(f.fileId, typeof got !== "string" ? "neither" : got === f.afterDigest ? "after" : got === f.beforeDigest ? "before" : "neither");
  }
  deps.core.settle(operationId, (fileId) => seen.get(fileId) ?? "neither", sweep, "user");
}
