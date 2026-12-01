// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The positive proof that git's removal of a `REMOVING` workspace is done (DC-4f, docs/design/discard-workspace-removal.md):
// the recorded worktree path is ABSENT (lstat answers ENOENT) AND git no longer lists it among the project's worktrees.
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
export async function gitRemovalDone(deps: RemovalProofDeps, ws: Pick<Workspace, "projectId" | "worktreePath">): Promise<boolean> {
  const recorded = ws.worktreePath;
  if (recorded === null) return false;
  const absent = await fs.lstat(recorded).then(() => false, (e: unknown) => (e as { code?: unknown }).code === "ENOENT");
  if (!absent) return false;
  const project = deps.journal.getProject(ws.projectId);
  if (project === undefined) return false;
  const listed = await deps.manager.list(project.path).catch(() => undefined);
  if (listed === undefined) return false;
  const target = path.resolve(recorded);
  // A listed entry for it, even one git marks prunable (a half-done removal), means git's removal is not done.
  return !listed.some((w) => path.resolve(w.path) === target);
}
