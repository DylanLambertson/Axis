// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The positive proof that git's removal of a `REMOVING` workspace is done (DC-4f, docs/design/discard-workspace-removal.md):
// the recorded worktree path is ABSENT (lstat answers ENOENT; any other error is not absence) AND git no longer lists the
// worktree among the project's: no entry at the recorded path, none on the workspace's branch, none carrying its managed
// id. The branch and the id catch a worktree MOVED (`git worktree move`, inside the root or out of it, or through a
// symlinked parent): its old path is gone but git still has it. Paths compare case-folded and Unicode-normalised, so a
// case-insensitive or decomposing file system (macOS) cannot hide a match; a spurious match only refuses. Residual: a
// worktree with a DETACHED head moved outside the managed root has no branch and no id to match.
// A worktree that merely cannot be located is NOT that proof: the locator also fails for an unreadable `.git` file, a
// failed realpath, git timing out or a volume not mounted. Only with the proof may `remove` skip git's removal and erase,
// or startup recovery erase; anything else is refused (`needs_attention`) and nothing is erased.
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { Journal, Workspace } from "@axis/journal";
import type { ManagerShape } from "./shapes.js";

export interface RemovalProofDeps {
  readonly journal: Pick<Journal, "getProject">;
  readonly manager: Pick<ManagerShape, "list">;
}

/** True only when the recorded path is absent and git no longer lists it; false for anything unknown. */
const folded = (p: string): string => path.resolve(p).normalize("NFC").toLowerCase();
const HEADS = "refs/heads/";
const branchName = (b: string | null): string | null => (b === null ? null : b.startsWith(HEADS) ? b.slice(HEADS.length) : b);

export async function gitRemovalDone(deps: RemovalProofDeps, ws: Pick<Workspace, "id" | "projectId" | "worktreePath" | "branch">): Promise<boolean> {
  const recorded = ws.worktreePath;
  if (recorded === null) return false;
  const absent = await fs.lstat(recorded).then(() => false, (e: unknown) => (e as { code?: unknown }).code === "ENOENT");
  if (!absent) return false;
  const project = deps.journal.getProject(ws.projectId);
  if (project === undefined) return false;
  const listed = await deps.manager.list(project.path).catch(() => undefined);
  if (listed === undefined) return false;
  const target = folded(recorded);
  // A listed entry for it, even one git marks prunable (a half-done removal) or one moved elsewhere, means git's removal
  // is not done.
  return !listed.some((w) => folded(w.path) === target || (w.branch !== null && branchName(w.branch) === ws.branch) || (w.id !== null && w.id === ws.id));
}
