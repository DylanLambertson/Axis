// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The worktrees rig's discard, built the way the host builds it (`composeDiscard`, DC-4f): the composition's mutex and
// removal go to the worktrees binding, and its five handlers and the release's content hook are served on the rig's own
// daemon, with the rig's real approvals (and so main's native confirmation through the rig's control channel).
import type { Daemon } from "@axis/daemon";
import { createNodeRunner, type GitOpsDeps } from "@axis/git-ops";
import type { Journal } from "@axis/journal";
import type { DatabaseSync } from "node:sqlite";
import { mkdirSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { FilesCallLimit } from "../src/bindings/files-admission.js";
import { composeDiscard, type DiscardComposition, type DiscardServing } from "../src/compose-discard.js";
import type { ProjectTrustGate } from "../src/gate/project-trust.js";
import { fileIdOf, isProtected, versionIdOf } from "../src/handlers/review-wire.js";
import { createReviewService, createTempIndexProvider } from "../src/index.js";
import type { WorktreesBinding } from "../src/bindings/worktrees.js";
import { lockFor } from "./backup-store-lock.js";

export interface ComposedDiscard {
  readonly composition: DiscardComposition;
  /** Serves the five on `daemon`; returns what a test drives. */
  serve(o: { daemon: Daemon; binding: WorktreesBinding; gate: ProjectTrustGate; revoked: { isRevoked(s: { readonly windowId: string }): boolean }; onPreview?: (t: string, d: string, x: string) => void; env: Readonly<Record<string, string | undefined>> }): ComposedServed;
  readonly cleanups: Array<() => void>;
}
export interface ComposedServed extends DiscardServing {
  /** The files call limit given to the composition (the host's shared one). */
  readonly filesLimit: FilesCallLimit;
  /** The selection of `hunks` (by index) of `file` in `workspaceId`, as `axis.review/1.hunks` would have shown it. */
  select(workspaceId: string, file: string, hunks: readonly number[]): Promise<{ head: string; item: { fileId: string; versionId: string; hunkIds: string[] } }>;
}

export function composeForRig(o: { tmp: string; db: DatabaseSync; journal: Journal; audit: { append(e: never): unknown }; monotonic: () => number }): ComposedDiscard {
  const cleanups: Array<() => void> = [];
  const dataDir = realpathSync(o.tmp);
  const composition = composeDiscard({
    journal: o.journal, db: o.db, writer: { append: (e) => o.audit.append(e as never) }, dataDir, platform: process.platform, uid: process.getuid?.(),
    monotonic: o.monotonic, logger: undefined, cleanups,
  });
  return {
    composition,
    cleanups,
    serve(s) {
      const git: GitOpsDeps = { runner: createNodeRunner({ allowPtyContext: true, allowUnpinnedGit: true }), env: { daemon: s.env, pty: s.env }, runHooks: false, isCliRunActive: () => false, assertNoDrift: async () => undefined } as never;
      mkdirSync(path.join(dataDir, "review-index"), { recursive: true, mode: 0o700 });
      const review = createReviewService({ git, locator: s.binding.locator, tempIndex: createTempIndexProvider(path.join(dataDir, "review-index")), fileExists: async () => true });
      const filesLimit = new FilesCallLimit();
      const served = composition.serve({
        lock: lockFor(dataDir), filesLimit, review, runs: { hasActiveRun: () => false }, gate: s.gate, revoked: s.revoked,
        scan: async () => 0, gitRemovalDone: (ws) => s.binding.gitRemovalDone(ws), ...(s.onPreview === undefined ? {} : { onPreview: s.onPreview }),
      });
      s.daemon.register("axis.worktrees", 1, served.handlers, { content: served.content });
      const select: ComposedServed["select"] = async (workspaceId, file, hunks) => {
        const round = await review.open(workspaceId, { caller: { actor: "user", connectionId: "c".repeat(22), windowId: "win-1" }, signal: new AbortController().signal });
        const f = round.files.find((x) => x.path === file);
        if (f === undefined) throw new Error(`${file} is not in the round`);
        const loaded = await round.hunks(file);
        const ids = loaded.kind === "hunks" ? hunks.map((i) => loaded.hunks[i]?.id as string) : [];
        return { head: round.head, item: { fileId: fileIdOf(file), versionId: versionIdOf(f, isProtected(f)), hunkIds: ids } };
      };
      return { ...served, select, filesLimit };
    },
  };
}
