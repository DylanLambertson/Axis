// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { AxisError } from "@axis/audit";
import type { Handler, HandlerContext } from "@axis/daemon";
import {
  reviewBuildReasonSchema,
  reviewBuildRequestSchema,
  reviewBuildResponseSchema,
  reviewHunksFileLevelReasonSchema,
  reviewHunksReasonSchema,
  reviewHunksRequestSchema,
  reviewHunksResponseSchema,
  type ReviewHunksFileLevelReason,
} from "@axis/protocol";
import type { RoundHunk } from "../ports/review.js";
import type { ReviewHandlerDeps } from "./review.js";
import { fail, mapRefusal, NOT_AVAILABLE } from "./review-errors.js";
import { portCtxOf, resolveSelection, type Planned } from "./review-select.js";
import { hunksView, locate, type Located } from "./review-view.js";
import { AckSessions } from "./review-wire.js";

export { wireText } from "./review-view.js";

/**
 * `axis.review/1.hunks` and `axis.review/1.build` (DC-2, docs/design/review-hunks-build.md), both read at tier 1, user only.
 *
 * As `diff`: the actor is checked here as well as by the policy row, every request opens a new round, every error text is
 * fixed, and a handler never raises `E_POLICY_DENIED` (the core's policy refusals become `E_CONFLICT`, `review-errors.ts`).
 * `build` checks the selection in the note's order (`resolveSelection`, shared with the discard of hunks), validates its reply before any acceptance, audit or registration, and
 * registers the tree exactly as `diff` does (journal, then `ReviewedTrees`), so `axis.git/1.commit` is unchanged.
 */

const cancelled = (): never => fail("E_CANCELLED", "The request was cancelled.");

const fileLevel = (reason: string): ReviewHunksFileLevelReason => {
  const r = reviewHunksFileLevelReasonSchema.safeParse(reason);
  return r.success ? r.data : "unreadable";
};

export function createReviewHunksHandler(deps: ReviewHandlerDeps): Handler {
  return async (context: HandlerContext, payload: never) => {
    if (context.signal.aborted) return cancelled();
    if (context.identity.actor !== "user") return fail("E_NOT_FOUND", NOT_AVAILABLE);
    const request = reviewHunksRequestSchema.safeParse(payload);
    if (!request.success) return fail("E_INVALID_ARGUMENT", "The review request is invalid.");
    const { workspaceId, fileId } = request.data;
    let head: string;
    let found: Located | undefined;
    let loaded: { kind: "hunks"; hunks: readonly RoundHunk[] } | { kind: "file-level"; reason: string };
    try {
      const round = await deps.review.open(workspaceId, portCtxOf(context));
      head = round.head;
      found = locate(round).get(fileId);
      if (found === undefined) return fail("E_NOT_FOUND", "The file is not part of this review.", "file_not_found");
      // A file that cannot be accepted is never read for hunks.
      if (found.unsafe) loaded = { kind: "file-level", reason: "unsafe_path" };
      else if (found.filtered) loaded = { kind: "file-level", reason: "filtered_path" };
      else loaded = await round.hunks(found.file.path);
    } catch (e) {
      return mapRefusal(e, reviewHunksReasonSchema);
    }
    if (context.signal.aborted) return cancelled();
    const base = { head, fileId, versionId: found.versionId };
    if (loaded.kind === "hunks") {
      const view = hunksView(base, loaded.hunks);
      if (view !== undefined) return view;
      loaded = { kind: "file-level", reason: "over_view_budget" };
    }
    const answer = reviewHunksResponseSchema.safeParse({ ...base, fileLevelReason: fileLevel(loaded.reason) });
    if (!answer.success) return fail("E_INTERNAL", "The review could not be completed.");
    return answer.data;
  };
}

/**
 * Records a built tree in the journal as the user. Supplied by `review.ts`, the one file allowed to mint the `UserPrincipal`
 * (the import fence in `test/packages/imports.test.mjs`): this handler never holds the principal itself.
 */
export type RecordAsUser = (workspaceId: string, treeHash: string) => void;

/**
 * An extra check of a candidate reply, on top of the schema (tests only: with a valid request the schema cannot refuse the
 * reply today, so this is how a test proves that a refused reply stops the build BEFORE any acceptance or audit).
 */
export type ReplyCheck = (candidate: unknown) => boolean;

export function createReviewBuildHandler(deps: ReviewHandlerDeps, recordAsUser: RecordAsUser, replyCheck: ReplyCheck = () => true): Handler {
  const acks = deps.acks ?? new AckSessions();
  return async (context: HandlerContext, payload: never) => {
    if (context.signal.aborted) return cancelled();
    const { identity } = context;
    if (identity.actor !== "user") return fail("E_NOT_FOUND", NOT_AVAILABLE);
    const request = reviewBuildRequestSchema.safeParse(payload);
    if (!request.success) return fail("E_INVALID_ARGUMENT", "The review request is invalid.");
    const { workspaceId, head, selection } = request.data;
    const refuse = (e: unknown): never => mapRefusal(e, reviewBuildReasonSchema);

    const { round, ownBranch, planned } = await resolveSelection(deps, context, { workspaceId, head, selection }, refuse);

    // The reply must be one the contract accepts BEFORE anything is accepted, audited or recorded.
    const reply = (treeHash: string) => {
      const candidate = { head: round.head, branch: ownBranch, treeHash, selection: planned.map((p) => p.echo) };
      const parsed = reviewBuildResponseSchema.safeParse(candidate);
      return parsed.success && replyCheck(candidate) ? parsed : undefined;
    };
    if (reply("0".repeat(round.head.length)) === undefined) return fail("E_INTERNAL", "The review could not be completed.");

    try {
      for (const p of planned) {
        for (const a of p.accepts) {
          if (a.hunkId === undefined) round.accept(p.at.file.path, { acceptTruncated: a.acceptTruncated });
          else round.acceptHunk(p.at.file.path, a.hunkId, { acceptTruncated: a.acceptTruncated });
        }
      }
    } catch (e) {
      return refuse(e);
    }
    // One audit event per acknowledgement applied, by fileId only, written BEFORE the tree is built (as `diff` does): it records
    // the user's acknowledgement, and a build whose audit cannot be written fails closed. The session marks the event as
    // recorded only once the tree is registered (below), so an acknowledgement whose build was then refused never stops the
    // build that does produce a tree from writing its own event; it can only add an event, never lose one.
    const session = `build\u0000${workspaceId}\u0000${identity.connectionId}\u0000${round.head}`;
    const audited: Planned[] = [];
    for (const p of planned) {
      if (!p.acknowledged || !acks.isFirst(session, p.at.fileId, p.at.versionId)) continue;
      try {
        deps.audit.append({ action: "review.acknowledge", actor: "user", workspaceId, connectionId: identity.connectionId, fileId: p.at.fileId });
      } catch {
        return fail("E_INTERNAL", "The review could not be recorded.");
      }
      audited.push(p);
    }
    let built;
    try {
      built = await round.build();
    } catch (e) {
      return refuse(e);
    }
    // A request that timed out or was cancelled while the tree was built records nothing.
    if (context.signal.aborted) return cancelled();
    if (built.branch !== ownBranch || built.head !== round.head) return fail("E_CONFLICT", "The workspace's own branch is not checked out.", "not_head");
    // The reply with the real tree is checked before the tree is registered: a tree no one can be shown is not recorded.
    const answer = reply(built.reviewedTree);
    if (answer === undefined) return fail("E_INTERNAL", "The review could not be completed.");
    try {
      // Journal first (it needs the minted principal and a READY workspace); the lookup is filled only when it succeeded.
      recordAsUser(workspaceId, built.reviewedTree);
    } catch (e) {
      if (e instanceof AxisError && e.code === "E_CONFLICT") return fail("E_CONFLICT", "The review could not be recorded for this workspace.");
      return fail("E_INTERNAL", "The review could not be recorded.");
    }
    deps.trees.record({ workspaceId, treeHash: built.reviewedTree, parent: built.head, branch: built.branch, handle: built.handle });
    for (const p of audited) acks.commit(session, p.at.fileId, p.at.versionId);
    return answer.data;
  };
}
