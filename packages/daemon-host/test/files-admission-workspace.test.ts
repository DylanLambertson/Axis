// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 4 (docs/design/files-contract.md section 2): a workspace is admitted only as a linked worktree of its own project's
// bound repository, reached through descriptors. Real repositories; Linux only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Admission, admitWorkspace, FilesCallLimit } from "../src/bindings/files-admission.js";
import { git, once, refusal, repo, skip, world } from "./files-admission-rig.js";

function withWorkspace() {
  const w = world();
  const wt = join(w.root, "ws1");
  git(w.a.path, "worktree", "add", "-q", "-b", "axis/ws1", wt);
  w.workspaces.set("w", { projectId: "p", worktreePath: wt, state: "READY" });
  const admin = join(w.a.commonDir, "worktrees", "ws1");
  const run = (id = "w"): Promise<string> => once((adm) => admitWorkspace(w.deps, id, adm));
  return { ...w, wt, admin, run };
}

test("a workspace is admitted, holding 4 descriptors, and refused for B's tree at its path, a retargeted .git, or not READY", { skip }, async () => {
  const w = withWorkspace();
  const adm = new Admission(new FilesCallLimit(), "p");
  const got = await admitWorkspace(w.deps, "w", adm);
  assert.equal(got.root, w.wt);
  assert.equal(adm.open, 4, "project root, common dir, workspace root, admin dir; worktrees and every small read closed early");
  assert.equal(readFileSync(`/proc/self/fd/${got.anchor.fd}/f.txt`, "utf8"), "REPO-A");
  await got.recheck();
  await adm.settle();
  assert.ok([...adm.closes.values()].every((n) => n === 1));
  const b = repo("B", w.root, "REPO-B");
  renameSync(w.wt, `${w.wt}.aside`);
  git(b.path, "worktree", "add", "-q", "-b", "axis/other", w.wt);
  assert.equal(await w.run(), "E_NOT_FOUND:not_found", "a linked worktree of B at the workspace's path");
  rmSync(w.wt, { recursive: true, force: true });
  renameSync(`${w.wt}.aside`, w.wt);
  assert.equal(await w.run(), "admitted");
  const dotGit = join(w.wt, ".git");
  const original = readFileSync(dotGit, "utf8");
  writeFileSync(dotGit, `gitdir: ${join(b.commonDir, "worktrees", "ws1")}\n`);
  assert.equal(await w.run(), "E_NOT_FOUND:not_found", ".git retargeted to another repository");
  writeFileSync(dotGit, original);
  w.workspaces.set("w", { projectId: "p", worktreePath: w.wt, state: "FINALISED" });
  assert.equal(await w.run(), "E_NOT_FOUND:not_found", "not READY");
});

test("another repository's worktree is refused when the bound repository's worktrees directory is a link to its own", { skip }, async () => {
  const w = world();
  const b = repo("B", w.root, "REPO-B");
  const ws = join(w.root, "ws");
  git(b.path, "worktree", "add", "-q", ws);
  const name = readdirSync(join(b.commonDir, "worktrees"))[0] as string;
  w.workspaces.set("w", { projectId: "p", worktreePath: ws, state: "READY" });
  writeFileSync(join(ws, ".git"), `gitdir: ${join(w.a.commonDir, "worktrees", name)}\n`);
  symlinkSync(join(b.commonDir, "worktrees"), join(w.a.commonDir, "worktrees"));
  assert.equal(await once((adm) => admitWorkspace(w.deps, "w", adm)), "E_NOT_FOUND:not_found", "B's files are never served as A's workspace");
});

test("a plain directory borrowing another worktree's admin directory is refused by the gitdir back-pointer", { skip }, async () => {
  const w = withWorkspace();
  const fake = join(w.root, "fake");
  mkdirSync(fake);
  writeFileSync(join(fake, ".git"), `gitdir: ${w.admin}\n`);
  w.workspaces.set("w2", { projectId: "p", worktreePath: fake, state: "READY" });
  assert.equal(await w.run("w2"), "E_NOT_FOUND:not_found");
  assert.equal(await w.run(), "admitted", "the owner of that admin directory still is");
});

test("the admin directory's commondir must lead back to the bound common directory, read within 4 KiB", { skip }, async () => {
  const w = withWorkspace();
  const file = join(w.admin, "commondir");
  const original = readFileSync(file, "utf8");
  const b = repo("B", w.root);
  writeFileSync(file, `${b.commonDir}\n`);
  assert.equal(await w.run(), "E_NOT_FOUND:not_found", "commondir naming another repository");
  writeFileSync(file, `${original.trim()}${" ".repeat(5000)}\n`);
  assert.equal(await w.run(), "E_NOT_FOUND:not_found", "an oversized file is refused, whatever trimming would leave");
  writeFileSync(file, original);
  assert.equal(await w.run(), "admitted");
});

test("the workspace's .git is read without following a link", { skip }, async () => {
  const w = withWorkspace();
  const elsewhere = join(w.root, "pointer");
  writeFileSync(elsewhere, readFileSync(join(w.wt, ".git")));
  rmSync(join(w.wt, ".git"));
  symlinkSync(elsewhere, join(w.wt, ".git"));
  assert.equal(await w.run(), "E_NOT_FOUND:not_found");
});

test("the recheck after the last read refuses a changed pointer, a replaced root, or a moved admin directory", { skip }, async () => {
  const w = withWorkspace();
  const call = async (change: () => void, undo: () => void): Promise<string> => {
    const adm = new Admission(new FilesCallLimit(), "p");
    try {
      const got = await admitWorkspace(w.deps, "w", adm);
      change();
      try {
        return await refusal(got.recheck());
      } finally {
        undo();
      }
    } finally {
      await adm.settle();
    }
  };
  const dotGit = join(w.wt, ".git");
  const original = readFileSync(dotGit, "utf8");
  assert.equal(await call(() => writeFileSync(dotGit, `gitdir: ${join(w.root, "x")}\n`), () => writeFileSync(dotGit, original)), "E_NOT_FOUND:not_found", "pointer");
  assert.equal(
    await call(
      () => {
        renameSync(w.wt, `${w.wt}.aside`);
        mkdirSync(w.wt);
      },
      () => {
        rmSync(w.wt, { recursive: true });
        renameSync(`${w.wt}.aside`, w.wt);
      },
    ),
    "E_NOT_FOUND:not_found",
    "root",
  );
  assert.equal(await call(() => renameSync(w.admin, `${w.admin}.x`), () => renameSync(`${w.admin}.x`, w.admin)), "E_NOT_FOUND:not_found", "admin moved");
  assert.equal(await w.run(), "admitted", "and every change was undone");
});
