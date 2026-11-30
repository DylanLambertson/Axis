// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import type { CommitInput } from "@axis/git-ops";
import type { PortContext } from "./common.js";

/**
 * The review port: a review of one workspace, opened by id (the implementation resolves the path itself). It is
 * deliberately free of `@axis/review` types (only `src/bindings/review.ts` may import that package): the handler sees
 * plain facts about the snapshot and an opaque handle for the reviewed tree.
 *
 * Everything in a `ReviewRound` comes from ONE read of the worktree (the snapshot the `reviewedTree` is built from), so
 * the mode and object id a handler turns into a `contentId` are the entries of that same tree.
 */
export const REVIEW_CHANGE_STATUSES = ["A", "M", "D", "R", "T"] as const;
export const REVIEW_CHANGE_KINDS = ["text", "binary", "symlink", "submodule", "too-large", "filtered"] as const;

export interface RoundFile {
  /** Repository-relative, as git has it and as the host decoded it. Never put on the wire; use for ids and operations. */
  readonly path: string;
  readonly oldPath?: string;
  readonly status: (typeof REVIEW_CHANGE_STATUSES)[number];
  readonly kind: (typeof REVIEW_CHANGE_KINDS)[number];
  /** The file's mode and object id in the base (HEAD) tree: `000000` and a null id for an added file. Part of the `versionId`. */
  readonly oldMode: string;
  readonly oldOid: string;
  /** The file's mode and object id in the snapshot tree. */
  readonly newMode: string;
  readonly newOid: string;
  readonly similarity?: number;
  readonly additions?: number;
  readonly deletions?: number;
  /** The review itself judged the path unusable (it cannot be accepted). */
  readonly unsafePath: boolean;
  readonly protectedRules: readonly string[];
  readonly fileLevelReason?: string;
  readonly warnings: readonly string[];
}

export interface RoundSkipped {
  readonly path: string;
  readonly size: number;
}

/** Opaque: what the git handler hands back to its own binding (`prepareCommit`). Nothing in the host reads inside it. */
declare const handleBrand: unique symbol;
export interface ReviewHandle {
  readonly [handleBrand]: true;
}

export interface BuiltTree {
  /** The tree a commit of everything accepted would hold. */
  readonly reviewedTree: string;
  /** The commit the review was built against: the `expectedParent` of the commit. */
  readonly head: string;
  /** The short branch name (`axis/<slug>`), never null here. */
  readonly branch: string;
  readonly handle: ReviewHandle;
}

/** One hunk as `@axis/review`'s view shows it (`HunkView`): escaped text, the cut marked only by the flags. */
export interface RoundHunk {
  readonly id: string;
  readonly header: string;
  readonly lines: readonly { readonly kind: " " | "-" | "+"; readonly text: string; readonly eol: "lf" | "crlf" | "none"; readonly truncated: boolean }[];
  readonly truncated: boolean;
}

/** The hunks of a file, or why only a whole-file decision is offered (the core's own reason string). */
export type RoundHunks = { readonly kind: "hunks"; readonly hunks: readonly RoundHunk[] } | { readonly kind: "file-level"; readonly reason: string };

export interface ReviewRound {
  /** The commit HEAD pointed at when the round opened. */
  readonly head: string;
  /** The checked-out branch in the short form, or null when HEAD is detached. */
  readonly branch: string | null;
  readonly files: readonly RoundFile[];
  readonly skipped: readonly RoundSkipped[];
  readonly skippedCount: number;
  /** Whether accepting this file whole would accept text the view cuts (`hasCutLines`). */
  hasCutLines(path: string): Promise<boolean>;
  /**
   * The bytes this file would commit: the snapshot tree's entry (the one `build` uses), read from the object store, never
   * from the work tree. A file or a link target only. The whole object when its size is at most `bound.wholeUpTo`, else
   * only its first `bound.prefix` bytes (`complete` false): the size decides before any byte is held.
   */
  readNewBlob(path: string, bound: { readonly wholeUpTo: number; readonly prefix: number }): Promise<{ readonly size: number; readonly bytes: Uint8Array; readonly complete: boolean }>;
  /** Accepts a whole file. `acceptTruncated` only for a file the user acknowledged. */
  accept(path: string, options: { readonly acceptTruncated: boolean }): void;
  /** The hunks of one file of this round (loaded once and kept for `acceptHunk` and `build`). */
  hunks(path: string): Promise<RoundHunks>;
  /** Accepts one hunk of a file whose hunks were loaded. `acceptTruncated` only for a hunk the user acknowledged. */
  acceptHunk(path: string, hunkId: string, options: { readonly acceptTruncated: boolean }): void;
  /** Builds the reviewed tree from what was accepted. Refuses (`ReviewRefusal`) for anything the review would not commit. */
  build(): Promise<BuiltTree>;
  /**
   * The file with the hunks `hunkIds` discarded and every other hunk kept (`ReviewSession.discardPlan`): its bytes, nothing
   * written, no decision of the round changed. Refuses `not_hunk_discardable`, `no_hunks`, `truncated_hunk` (a cut hunk not
   * in `acknowledged`), `unsafe_path` and `filtered_path`.
   */
  discardPlan(path: string, hunkIds: readonly string[], options: { readonly acknowledged?: readonly string[] }): Promise<{ readonly bytes: Uint8Array; readonly hunkCount: number }>;
}

/** The failure of a review, as plain data: an error code of the closed set and an optional closed `reason`. */
export class ReviewRefusal extends Error {
  constructor(
    readonly code: string,
    readonly reason?: string,
  ) {
    super("review refused");
    this.name = "ReviewRefusal";
  }
}

export interface ReviewService {
  /** Rejects `ReviewRefusal` (or `E_NOT_FOUND` from the locator) and never with a message that holds a path. */
  open(workspaceId: string, ctx: PortContext): Promise<ReviewRound>;
}

/**
 * A review that was checked for commit: the input of the commit. Nothing was staged (DC-0, ADR 0011 S1): the person's own index
 * is never written by a commit or a refusal, so there is nothing to put back.
 */
export interface PreparedCommitPort {
  /** Re-checks HEAD, the branch and any operation in progress, and returns what `executeCommit` takes (`expectedParent` and `expectedBranch` included). */
  handoff(message: string, author?: { readonly name: string; readonly email: string }): Promise<CommitInput>;
}

/**
 * The review package's `prepareCommit` and `checkFresh` behind the opaque handle `diff` minted. The handle is only ever
 * passed in here: nothing outside the binding reads a field of it before `prepare` has checked it is a real binding.
 */
export interface CommitPreparer {
  /** Under the project lock. Refuses with a `ReviewRefusal` when anything moved or changed since the review. */
  prepare(handle: ReviewHandle, ctx: PortContext): Promise<PreparedCommitPort>;
  /** The freshness check of `GitOpsDeps.assertReviewFresh`: refuses by throwing, resolves with `undefined`. */
  assertFresh(handle: ReviewHandle): Promise<void>;
}
