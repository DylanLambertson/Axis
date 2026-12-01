// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `releaseBackup`'s approval content hook (DC-4f, docs/design/discard-handler.md section 7): the target is the workspace,
// and the content digest covers the operation and its backup's files by count and bytes, read from the journal's file
// rows, which the schema keeps fixed (path, digests, bytes). A release itself, and live settlement, change neither, so the
// digest is the same for an operation released meanwhile ("released: true", spec 10.3) and across settlement (a pending
// release completed first): neither burns the approval as changed content.
//
// The lock: `withLock` holds the project mutex with `run`, the re-entrant form. The pipeline runs the deferred spend's
// `prepare`, the handler and its spend inside it, and the release handler takes the same mutex with `run` too, nested in this
// hold: ONE hold from the content read to the spend and the effect, so nothing can change in between. (The discard and the
// restore take it with `exclusive`: they have no content hook, and wait for this hold to end.) Nothing inside the hold waits
// on the user: the native confirmation happened between the first call (which issued the challenge, holding the lock only
// to read the content) and this retry.
import { createHash } from "node:crypto";
import { DaemonError, type ApprovalContentHook } from "@axis/daemon";
import type { Journal } from "@axis/journal";
import type { ProjectMutex } from "../worktrees/project-mutex.js";

export interface ReleaseContentDeps {
  readonly journal: Pick<Journal, "getWorkspace" | "discardReads">;
  readonly mutex: Pick<ProjectMutex, "run">;
  /** The discard composition can serve (its settlement ready): otherwise refused before anything is issued. */
  readonly ready: () => boolean;
  /** The native dialog's line for (target, digest): the approvals wiring's `onPreview`. */
  readonly onPreview?: (target: string, contentDigest: string, text: string) => void;
}

const notFound = (): DaemonError => new DaemonError("E_NOT_FOUND", "Not found");

/** The digest of what a release erases: the operation, and its backup's files by count and bytes. */
export function releaseDigest(workspaceId: string, operationId: string, fileCount: number, bytes: number): string {
  return createHash("sha256").update(JSON.stringify({ workspaceId, operationId, fileCount, bytes })).digest("hex");
}

export const releaseLine = (fileCount: number, bytes: number): string => `${fileCount} files of discard backup (${bytes} bytes) will be permanently erased.`;

export function createReleaseContentHook(deps: ReleaseContentDeps): ApprovalContentHook {
  return (context, payload) => {
    // Only the user's own attested connection sees a workspace's operations: anyone else gets the answer for an unknown one.
    if (context.identity.actor !== "user") throw notFound();
    if (!deps.ready()) throw new DaemonError("E_UNAVAILABLE", "Temporarily unavailable");
    const p = payload as { readonly id?: unknown; readonly operationId?: unknown };
    if (typeof p.id !== "string" || typeof p.operationId !== "string") throw new DaemonError("E_INVALID_ARGUMENT", "Invalid request");
    const workspaceId = p.id;
    const operationId = p.operationId;
    const ws = deps.journal.getWorkspace(workspaceId);
    if (ws === undefined) throw notFound();
    const target = `workspace:${workspaceId}`;
    return {
      target,
      withLock: <T>(fn: (contentDigest: string) => Promise<T>): Promise<T> =>
        deps.mutex.run(
          ws.projectId,
          async () => {
            // Read under the lock: a discard of THIS workspace (one answer for anything else, so no id is probed).
            const d = deps.journal.discardReads.detail(operationId);
            if (d === undefined || d.operation.kind !== "discard" || d.operation.workspaceId !== workspaceId) throw notFound();
            const files = deps.journal.discardReads.privateFiles(operationId);
            const bytes = files.reduce((n, f) => n + f.bytes, 0);
            const digest = releaseDigest(workspaceId, operationId, files.length, bytes);
            deps.onPreview?.(target, digest, releaseLine(files.length, bytes));
            return fn(digest);
          },
          context.signal,
        ),
    };
  };
}
