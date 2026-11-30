// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// What the discard and the restore handlers share (DC-4e and DC-4f, docs/design/discard-handler.md): the file system's
// refusals by their wire reasons, the cancellation answer, the synchronous trust reader (T1 and T4), and the end of a
// call that wrote files (its final transaction, or the settlement of a file it left `replacing`).
import { AxisError } from "@axis/audit";
import { DaemonError, type HandlerContext } from "@axis/daemon";
import type { Journal } from "@axis/journal";
import { DiscardFsRefusal } from "../bindings/discard-fs.js";
import type { createDiscardCore } from "./core.js";
import type { ObservePort } from "./settle.js";

/** The discard file system's refusal by its wire reason. */
const FS_REASONS: Readonly<Record<DiscardFsRefusal["reason"], readonly [string, string | undefined]>> = {
  symlink: ["E_CONFLICT", "symlink"], alias: ["E_CONFLICT", "alias"], hard_link: ["E_CONFLICT", "hard_link"], not_owned: ["E_CONFLICT", "not_owned"],
  not_writable: ["E_CONFLICT", "not_writable"], too_large: ["E_CONFLICT", "backup_quota"], changed: ["E_CONFLICT", "changed"],
  not_found: ["E_NOT_FOUND", "file_not_found"], unsafe_path: ["E_CONFLICT", "unsafe_path"], unavailable: ["E_UNAVAILABLE", undefined], unsupported: ["E_UNAVAILABLE", undefined],
};
export const fsAnswer = (e: unknown): never => {
  if (e instanceof DiscardFsRefusal) {
    const [code, reason] = FS_REASONS[e.reason];
    throw new AxisError(code as "E_CONFLICT", "refused", reason === undefined ? {} : { reason });
  }
  throw e;
};

export const cancelled = (): DaemonError => new DaemonError("E_CANCELLED", "The discard was cancelled");

/** T1 and T4, synchronously: the project still trusted, and no revoke of the caller's window(s) for this workspace. */
export function trustReader(
  journal: Pick<Journal, "getProject">,
  revoked: { isRevoked(subject: { readonly windowId: string; readonly workspaceId?: string }): boolean },
  context: HandlerContext,
  projectId: string,
  workspaceId: string,
): () => boolean {
  const identity = context.identity as { readonly windowId: string; readonly hostWindowId?: string };
  const windows = identity.hostWindowId === undefined ? [identity.windowId] : [identity.windowId, identity.hostWindowId];
  return () => journal.getProject(projectId)?.trusted === true && windows.every((w) => !revoked.isRevoked({ windowId: w, workspaceId }));
}

/**
 * The end of a call that wrote files: the final transaction, or, when a file was left `replacing` (refused before its
 * rename), settlement by observation, as at startup (each such file `uncertain`, consistent with what it holds now).
 */
export async function finishOrSettle(
  deps: { readonly core: Pick<ReturnType<typeof createDiscardCore>, "finish" | "settle">; readonly journal: Pick<Journal, "discardReads">; readonly observe: ObservePort },
  operationId: string,
  workspaceId: string,
  unsettled: boolean,
): Promise<void> {
  if (!unsettled) {
    deps.core.finish(operationId);
    return;
  }
  const seen = new Map<string, "after" | "before" | "neither">();
  for (const f of deps.journal.discardReads.privateFiles(operationId)) {
    if (f.state !== "replacing") continue;
    const got = await deps.observe(workspaceId, f.path, new AbortController().signal).catch(() => null);
    seen.set(f.fileId, got === f.afterDigest ? "after" : got === f.beforeDigest ? "before" : "neither");
  }
  deps.core.settle(operationId, (fileId) => seen.get(fileId) ?? "neither");
}
