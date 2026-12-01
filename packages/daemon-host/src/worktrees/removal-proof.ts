// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The positive proof that git's removal of a `REMOVING` workspace is done (DC-4f, docs/design/discard-workspace-removal.md):
// the recorded worktree path is ABSENT (lstat answers ENOENT; any other error is not absence) AND git no longer lists the
// worktree among the project's: no entry at the recorded path, none on the workspace's branch, none carrying its managed
// id, AND no admin directory of the repository (`<common dir>/worktrees/<name>/`) still holding Axis's metadata with this
// workspace's id. The branch, the id and the admin directory catch a worktree MOVED (`git worktree move`, inside the root
// or out of it, through a symlinked parent, on a branch or detached): its old path is gone but git still has it, and git
// keeps the admin directory (and Axis's metadata in it) across a move, deleting it only with the worktree (remove or
// prune). Paths compare case-folded and Unicode-normalised, so a case-insensitive or decomposing file system (macOS)
// cannot hide a match; a spurious match, or an admin file that cannot be read, only refuses.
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
/** Axis's metadata file in a worktree's admin directory (`@axis/worktrees` meta.ts). */
const META_FILE = "axis-workspace.json";
const META_MAX = 64 * 1024;

/**
 * Whether an admin directory under `<commonDir>/worktrees/` still holds Axis's metadata for `id`. Fails closed (true) on
 * anything but a clean answer: an unreadable directory listing (other than none at all), or a metadata file that is not a
 * small regular file or cannot be read or parsed. Never follows a link.
 */
async function adminHolds(commonDir: string, id: string): Promise<boolean> {
  const root = path.join(commonDir, "worktrees");
  const names = await fs.readdir(root).catch((e: unknown) => ((e as { code?: unknown }).code === "ENOENT" ? [] : undefined));
  if (names === undefined) return true;
  for (const name of names) {
    const file = path.join(root, name, META_FILE);
    const st = await fs.lstat(file).catch((e: unknown) => ((e as { code?: unknown }).code === "ENOENT" ? null : undefined));
    if (st === null) continue; // an admin directory with no Axis metadata: not an Axis worktree
    if (st === undefined || !st.isFile() || st.size > META_MAX) return true;
    const text = await fs.readFile(file, "utf8").catch(() => undefined);
    if (text === undefined) return true;
    let held: unknown;
    try {
      held = (JSON.parse(text) as { id?: unknown } | null)?.id;
    } catch {
      return true;
    }
    if (held === id) return true;
  }
  return false;
}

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
  if (await adminHolds(project.commonDir ?? path.join(project.path, ".git"), ws.id)) return false;
  const target = folded(recorded);
  // A listed entry for it, even one git marks prunable (a half-done removal) or one moved elsewhere, means git's removal
  // is not done.
  return !listed.some((w) => folded(w.path) === target || (w.branch !== null && branchName(w.branch) === ws.branch) || (w.id !== null && w.id === ws.id));
}
