// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The selection of `axis.review/1.build`, resolved against a fresh round: ONE function, used by `build` and by the discard
// of hunks (docs/design/discard-hunks.md section 3), so the two cannot drift. In the note's order: the round's HEAD and
// the workspace's own branch, every file at the version the user saw, a usable path, then what the round would take for
// each item with the acknowledgement only where this round cuts. Every refusal is the closed one `build` answers.
import type { HandlerContext } from "@axis/daemon";
import { axisBranchSchema, type SelectionItem } from "@axis/protocol";
import type { PortContext } from "../ports/common.js";
import type { ReviewRound } from "../ports/review.js";
import type { ReviewHandlerDeps } from "./review.js";
import { fail } from "./review-errors.js";
import { hunksView, locate, type Located } from "./review-view.js";
import { mapLimit } from "./review-wire.js";

const LOAD_CONCURRENCY = 8;
const cancelled = (): never => fail("E_CANCELLED", "The request was cancelled.");
export const portCtxOf = (context: HandlerContext): PortContext => ({
  caller: { actor: context.identity.actor, connectionId: context.identity.connectionId, windowId: context.identity.windowId },
  signal: context.signal,
});

export interface Planned {
  readonly item: SelectionItem;
  readonly at: Located;
  /** Whole file: accept with this acknowledgement. Hunks: each id with its own. */
  readonly accepts: readonly { readonly hunkId?: string; readonly acceptTruncated: boolean }[];
  readonly acknowledged: boolean;
  readonly echo: SelectionItem;
}

export interface ResolvedSelection {
  readonly round: ReviewRound;
  /** The workspace's own branch, checked out in this round. */
  readonly ownBranch: string;
  readonly planned: readonly Planned[];
}

/**
 * Opens a round and resolves `selection` in it, or throws the closed refusal. The caller has already parsed the request
 * with its method's schema (`reviewBuildRequestSchema`, `discardHunksRequestSchema`): this function relies on it and
 * does not repeat it, so on its own it would take an empty selection, a file or hunk id twice, or an acknowledgement of a
 * hunk not selected. `refuse` maps a core refusal to the calling
 * method's reasons (`mapRefusal` with its schema). A request cancelled while the round was read answers `E_CANCELLED`.
 */
export async function resolveSelection(
  deps: { readonly review: ReviewHandlerDeps["review"]; readonly journal: Pick<ReviewHandlerDeps["journal"], "getWorkspace"> },
  context: HandlerContext,
  request: { readonly workspaceId: string; readonly head: string; readonly selection: readonly SelectionItem[] },
  refuse: (e: unknown) => never,
): Promise<ResolvedSelection> {
  const { workspaceId, head, selection } = request;
  let round: ReviewRound;
  try {
    round = await deps.review.open(workspaceId, portCtxOf(context));
  } catch (e) {
    return refuse(e);
  }
  // 1. The round's HEAD and the workspace's own branch.
  if (round.head !== head) return fail("E_CONFLICT", "HEAD moved since the hunks were read.", "head_moved");
  let ownBranch: string | undefined;
  try {
    ownBranch = deps.journal.getWorkspace(workspaceId)?.branch;
  } catch {
    return fail("E_INTERNAL", "The review could not be completed.");
  }
  if (!axisBranchSchema.safeParse(round.branch).success || round.branch !== ownBranch || ownBranch === undefined) {
    return fail("E_CONFLICT", "The workspace's own branch is not checked out.", "not_head");
  }
  // 2. Every file in this round, at the version the user saw.
  const files = locate(round);
  const located: Located[] = [];
  for (const item of selection) {
    const at = files.get(item.fileId);
    if (at === undefined) return fail("E_NOT_FOUND", "A selected file is not part of this review.", "file_not_found");
    if (at.versionId !== item.versionId) return fail("E_CONFLICT", "A selected file changed since it was shown.", "selection_stale");
    located.push(at);
  }
  // 3. Usable: no unusable path, no content filter.
  for (const at of located) {
    if (at.unsafe) return fail("E_CONFLICT", "A selected file cannot be accepted.", "unsafe_path");
    if (at.filtered) return fail("E_CONFLICT", "A selected file cannot be accepted.", "filtered_path");
  }
  // 4 and 5. What this round would accept for each item, with the acknowledgement only where this round cuts.
  let planned: Planned[];
  try {
    planned = await mapLimit(selection.map((item, i) => ({ item, at: located[i] as Located })), LOAD_CONCURRENCY, async ({ item, at }): Promise<Planned> => {
      if ("whole" in item) {
        const cut = await round.hasCutLines(at.file.path);
        if (cut && item.acknowledged !== true) throw new Refused("truncated_hunk");
        const ack = cut && item.acknowledged === true;
        return { item, at, accepts: [{ acceptTruncated: ack }], acknowledged: ack, echo: { fileId: item.fileId, versionId: item.versionId, whole: true, ...(ack ? { acknowledged: true as const } : {}) } };
      }
      const loaded = await round.hunks(at.file.path);
      // Exactly the files `hunks` offers hunks for: one over the reply's bounds was shown as a whole-file decision.
      if (loaded.kind !== "hunks" || hunksView({ head: round.head, fileId: at.fileId, versionId: at.versionId }, loaded.hunks) === undefined) throw new Refused("no_hunks");
      const byId = new Map(loaded.hunks.map((h) => [h.id, h]));
      const acked = new Set(item.acknowledgedHunkIds ?? []);
      const accepts: { hunkId: string; acceptTruncated: boolean }[] = [];
      for (const id of item.hunkIds) {
        const h = byId.get(id);
        if (h === undefined) throw new Refused("selection_stale");
        if (h.truncated && !acked.has(id)) throw new Refused("truncated_hunk");
        accepts.push({ hunkId: id, acceptTruncated: h.truncated && acked.has(id) });
      }
      const ackIds = accepts.filter((a) => a.acceptTruncated).map((a) => a.hunkId);
      // Every hunk selected is the whole file in the core (mode and rename included), so it is reported as one.
      // An acknowledged cut hunk makes the whole file acknowledged in the echo, so a client replaying it is not refused.
      const echo: SelectionItem =
        accepts.length === loaded.hunks.length
          ? { fileId: item.fileId, versionId: item.versionId, whole: true, ...(ackIds.length > 0 ? { acknowledged: true as const } : {}) }
          : { fileId: item.fileId, versionId: item.versionId, hunkIds: [...item.hunkIds], ...(ackIds.length > 0 ? { acknowledgedHunkIds: ackIds } : {}) };
      return { item, at, accepts, acknowledged: ackIds.length > 0, echo };
    });
  } catch (e) {
    if (e instanceof Refused) return refusedBy(e.reason);
    return refuse(e);
  }
  if (context.signal.aborted) return cancelled();
  return { round, ownBranch, planned };
}

/** A refusal decided while the selection is planned (inside the concurrent loads), turned into its wire error afterwards. */
class Refused extends Error {
  constructor(readonly reason: "truncated_hunk" | "no_hunks" | "selection_stale") {
    super("refused");
  }
}

function refusedBy(reason: Refused["reason"]): never {
  if (reason === "no_hunks") return fail("E_INVALID_ARGUMENT", "A selected file offers only a whole-file decision.", "no_hunks");
  if (reason === "selection_stale") return fail("E_CONFLICT", "A selected hunk is not part of this review.", "selection_stale");
  return fail("E_CONFLICT", "A selected line is longer than the view shows; acknowledge it first.", "truncated_hunk");
}
