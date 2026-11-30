// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The recovery reads `discardOperations` and `discardOperation` (DC-4e, docs/design/discard-hunks.md sections 2 and 5):
// user only, tier 0, no trust gate and no mutex (a journal snapshot). Any workspace the journal knows is readable (a
// finalised or removing one's history stays visible until removal prunes it); an unknown one is `workspace_not_ready`, one
// answer, so no id is probed. Files are named by review's `fileId`, derived from the journal's path (`fileIdOf`), never by
// the journal's own id. Every reply is checked against its schema before it leaves; a reply that fails is a defect.
import { AxisError } from "@axis/audit";
import { DaemonError, type Handler, type HandlerContext } from "@axis/daemon";
import type { Journal } from "@axis/journal";
import { discardOperationRequestSchema, discardOperationResponseSchema, discardOperationsRequestSchema, discardOperationsResponseSchema } from "@axis/protocol";
import { fileIdOf } from "../handlers/review-wire.js";
import { discardError } from "./errors.js";
import { toWire } from "./wire.js";

export interface DiscardReadsDeps {
  readonly journal: Pick<Journal, "getWorkspace" | "discardReads">;
  /** Told a defect's closed name (never text). */
  readonly onDefect?: (kind: "not_allowed" | "journal_refused" | "internal") => void;
}

/** A non-user caller: the bare refusal of section 2, never through `toWire`. */
export const notAvailable = (): DaemonError => new DaemonError("E_NOT_FOUND", "Not found");

type Summary = ReturnType<Journal["discardReads"]["list"]>["items"][number];

export function createDiscardReads(deps: DiscardReadsDeps): { readonly discardOperations: Handler; readonly discardOperation: Handler } {
  const { journal } = deps;
  const known = (workspaceId: string): void => {
    if (journal.getWorkspace(workspaceId) === undefined) throw discardError("workspace_not_ready");
  };
  /** A summary on the wire: its per-state counts from the journal's file rows. */
  const summaryOf = (s: Summary): Record<string, unknown> => {
    const d = journal.discardReads.detail(s.operationId);
    if (d === undefined) throw new AxisError("E_INTERNAL", "a listed operation has no detail");
    const counts: Record<string, number> = {};
    for (const f of d.files) counts[f.state] = (counts[f.state] ?? 0) + 1;
    return {
      operationId: s.operationId, kind: s.kind, state: s.state, ...(s.sourceOperationId === null ? {} : { sourceOperationId: s.sourceOperationId }),
      fileCount: s.fileCount, counts, secretInBackup: s.secretInBackup, release: s.release,
    };
  };
  const answer = <T>(schema: { safeParse(v: unknown): { success: boolean; data?: T } }, candidate: unknown): T => {
    const parsed = schema.safeParse(candidate);
    if (!parsed.success) throw new AxisError("E_INTERNAL", "a reply did not fit its schema");
    return parsed.data as T;
  };
  const run = <T>(method: "discardOperations" | "discardOperation", context: HandlerContext, fn: () => T): T => {
    if (context.identity.actor !== "user") throw notAvailable();
    if (context.signal.aborted) throw new DaemonError("E_CANCELLED", "The discard was cancelled");
    try {
      return fn();
    } catch (e) {
      // The handler's own bare answers (an invalid request) pass as they are; everything else is mapped and checked.
      throw e instanceof DaemonError ? e : toWire(method, e, deps.onDefect);
    }
  };

  return {
    discardOperations: async (context, payload: never) =>
      run("discardOperations", context, () => {
        const req = discardOperationsRequestSchema.safeParse(payload);
        if (!req.success) throw new DaemonError("E_INVALID_ARGUMENT", "The request is not valid");
        known(req.data.id);
        const page = journal.discardReads.list(req.data.id, req.data.cursor === undefined ? {} : { cursor: req.data.cursor });
        return answer(discardOperationsResponseSchema, { operations: page.items.map(summaryOf), ...(page.next === null ? {} : { nextCursor: page.next }) });
      }),
    discardOperation: async (context, payload: never) =>
      run("discardOperation", context, () => {
        const req = discardOperationRequestSchema.safeParse(payload);
        if (!req.success) throw new DaemonError("E_INVALID_ARGUMENT", "The request is not valid");
        known(req.data.id);
        const d = journal.discardReads.detail(req.data.operationId);
        // Another workspace's operation answers as a missing one: no id of another workspace is confirmed.
        if (d === undefined || d.operation.workspaceId !== req.data.id) throw discardError("operation_not_found");
        const paths = new Map(journal.discardReads.privateFiles(req.data.operationId).map((f) => [f.fileId, f.path] as const));
        const files = d.files.map((f) => {
          const path = paths.get(f.fileId);
          if (path === undefined) throw new AxisError("E_INTERNAL", "a file row has no path");
          return { fileId: fileIdOf(path), state: f.state, ...(f.consistentWith === null ? {} : { consistentWith: f.consistentWith, observedAt: f.observedAt }) };
        });
        return answer(discardOperationResponseSchema, { summary: summaryOf(d.operation), files });
      }),
  };
}
