// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 4 (docs/design/files-contract.md sections 2 and 3.8): admission by the recorded repository identity, and the
// descriptor owner's settlement. Real repositories; Linux only (other platforms refuse, tested with a fake platform).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Admission, AdmissionRefusal, admitCheckout, admitWorkspace, FilesCallLimit, MAX_CALL_DESCRIPTORS, type AdmissionJournal } from "../src/bindings/files-admission.js";

const linux = process.platform === "linux";
const skip = linux ? false : "files admission needs /proc/self/fd (Linux)";
const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "F", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "F", GIT_COMMITTER_EMAIL: "f@example.invalid" };
const git = (cwd: string, ...a: string[]): string => execFileSync("git", a, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function repo(name: string, root: string, content = name): { path: string; commonDir: string; gitDirId: string } {
  const path = join(root, name);
  mkdirSync(path);
  git(path, "init", "-q", "-b", "main");
  writeFileSync(join(path, "f.txt"), content);
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", "base");
  const st = lstatSync(join(path, ".git"), { bigint: true });
  return { path, commonDir: join(path, ".git"), gitDirId: `${st.dev}:${st.ino}` };
}
function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "axis-files-adm-")));
  roots.push(root);
  const a = repo("A", root, "REPO-A");
  const projects = new Map<string, { path: string; commonDir: string | null; gitDirId: string | null }>([["p", a]]);
  const workspaces = new Map<string, { projectId: string; worktreePath: string | null; state: string }>();
  const journal: AdmissionJournal = { getProject: (id) => projects.get(id), getWorkspace: (id) => workspaces.get(id) };
  const deps = { journal, platform: "linux" as NodeJS.Platform, uid: process.getuid?.() };
  return { root, a, projects, workspaces, journal, deps };
}
const openFds = (): number => readdirSync("/proc/self/fd").length;
async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof AdmissionRefusal, String(e));
    return `${e.code}:${e.reason}`;
  }
  return "admitted";
}

test("a checkout is admitted by its recorded identity, read through its anchor, and every descriptor is settled", { skip }, async () => {
  const w = world();
  const before = openFds();
  const limit = new FilesCallLimit();
  const adm = new Admission(limit);
  const got = await admitCheckout(w.deps, "p", adm);
  assert.equal(got.root, w.a.path);
  assert.equal(limit.active, 1);
  // The anchor names the admitted directory itself: one name through its descriptor reads A's file.
  assert.equal(readFileSync(`/proc/self/fd/${got.anchor.fd}/f.txt`, "utf8"), "REPO-A");
  await got.recheck();
  await adm.settle();
  assert.equal(adm.open, 0);
  assert.ok([...adm.closes.values()].every((n) => n === 1), "each descriptor closed exactly once");
  assert.equal(openFds(), before, "no descriptor left open");
  assert.equal(limit.active, 0, "the slot is released by settlement");
});

test("admission refuses a legacy row, a changed repository identity, a linked-tree registration and another repository at the path", { skip }, async () => {
  const w = world();
  const run = async (): Promise<string> => {
    const adm = new Admission(new FilesCallLimit());
    try {
      return await refusal(admitCheckout(w.deps, "p", adm));
    } finally {
      await adm.settle();
    }
  };
  assert.equal(await run(), "admitted");
  w.projects.set("p", { ...w.a, gitDirId: null });
  assert.equal(await run(), "E_NOT_FOUND:not_found", "a legacy row without a binding");
  w.projects.set("p", { ...w.a, gitDirId: "1:1" });
  assert.equal(await run(), "E_NOT_FOUND:not_found", "a stored identity that differs");
  // The registered repository moved aside and a different repository initialised at the same path.
  w.projects.set("p", w.a);
  renameSync(w.a.path, `${w.a.path}.aside`);
  repo("A", w.root, "REPO-B");
  assert.equal(await run(), "E_NOT_FOUND:not_found", "same path strings, another repository");
  // A project registered at a linked worktree has no binding.
  const lt = join(w.root, "lt");
  git(`${w.a.path}.aside`, "worktree", "add", "-q", lt);
  w.projects.set("p", { path: lt, commonDir: join(`${w.a.path}.aside`, ".git"), gitDirId: w.a.gitDirId });
  assert.equal(await run(), "E_NOT_FOUND:not_found", "a linked-tree registration");
  w.projects.delete("p");
  assert.equal(await run(), "E_NOT_FOUND:not_found", "an unknown project");
});

test("an untrusted, unchanged project is admitted: the trust flag is not read", { skip }, async () => {
  const w = world();
  w.projects.set("p", { ...w.a, trusted: false } as never);
  const adm = new Admission(new FilesCallLimit());
  assert.equal(await refusal(admitCheckout(w.deps, "p", adm)), "admitted");
  await adm.settle();
});

test("a workspace is admitted as a linked worktree of its own project's bound repository, and only then", { skip }, async () => {
  const w = world();
  const wtPath = join(w.root, "ws1");
  git(w.a.path, "worktree", "add", "-q", "-b", "axis/ws1", wtPath);
  w.workspaces.set("w", { projectId: "p", worktreePath: wtPath, state: "READY" });
  const run = async (): Promise<string> => {
    const adm = new Admission(new FilesCallLimit());
    try {
      const r = await refusal(admitWorkspace(w.deps, "w", adm));
      assert.ok(adm.open <= MAX_CALL_DESCRIPTORS);
      return r;
    } finally {
      await adm.settle();
    }
  };
  assert.equal(await run(), "admitted");
  // The workspace root replaced by a valid linked worktree of ANOTHER repository, the journal row unchanged.
  const b = repo("B", w.root, "REPO-B");
  renameSync(wtPath, `${wtPath}.aside`);
  git(b.path, "worktree", "add", "-q", "-b", "axis/other", wtPath);
  assert.equal(await run(), "E_NOT_FOUND:not_found", "a linked worktree of B at the workspace's path");
  // The workspace's own .git retargeted to B's admin directory.
  rmSync(wtPath, { recursive: true, force: true });
  renameSync(`${wtPath}.aside`, wtPath);
  assert.equal(await run(), "admitted");
  const dotGit = join(wtPath, ".git");
  const original = readFileSync(dotGit, "utf8");
  writeFileSync(dotGit, `gitdir: ${join(b.commonDir, "worktrees", "ws1")}\n`);
  assert.equal(await run(), "E_NOT_FOUND:not_found", ".git retargeted to another repository");
  writeFileSync(dotGit, original);
  w.workspaces.set("w", { projectId: "p", worktreePath: wtPath, state: "FINALISED" });
  assert.equal(await run(), "E_NOT_FOUND:not_found", "not READY");
});

test("the recheck after the last read refuses a repository swapped in after admission", { skip }, async () => {
  const w = world();
  const adm = new Admission(new FilesCallLimit());
  const got = await admitCheckout(w.deps, "p", adm);
  renameSync(w.a.path, `${w.a.path}.aside`);
  repo("A", w.root, "REPO-B");
  assert.equal(await refusal(got.recheck()), "E_NOT_FOUND:not_found");
  await adm.settle();
});

test("settlement waits for every pending lookup, closes each descriptor once, and closes a late open on arrival", { skip }, async () => {
  const w = world();
  const adm = new Admission(new FilesCallLimit());
  const got = await admitCheckout(w.deps, "p", adm);
  const leave = got.anchor.enter();
  let settled = false;
  const settling = adm.settle().then(() => void (settled = true));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(got.anchor.live(), false, "live() is false before any close");
  assert.equal(settled, false, "no close while a lookup is pending");
  assert.ok(adm.open > 0);
  leave();
  await settling;
  assert.equal(adm.open, 0);
  assert.ok([...adm.closes.values()].every((n) => n === 1));
  // A lookup after settlement began is refused; a late open is closed on arrival.
  assert.throws(() => got.anchor.enter(), (e: unknown) => e instanceof AdmissionRefusal && e.reason === "anchor_closed");
  const { open } = await import("node:fs/promises");
  const late = await open(w.a.path, "r");
  await assert.rejects(adm.adopt(late), (e: unknown) => e instanceof AdmissionRefusal && e.reason === "anchor_closed");
  assert.equal(adm.closes.get(late), 1, "the late handle was closed");
  // The broker checks live() before forming any path (its own tests pin that it then refuses anchor-closed).
  assert.equal(got.anchor.live(), false);
});

test("the budgets: at most 8 descriptors per call and 32 calls daemon-wide", { skip }, async () => {
  const w = world();
  const adm = new Admission(new FilesCallLimit());
  const { open } = await import("node:fs/promises");
  for (let i = 0; i < MAX_CALL_DESCRIPTORS; i++) await adm.adopt(await open(w.a.path, "r"));
  const extra = await open(w.a.path, "r");
  await assert.rejects(adm.adopt(extra), (e: unknown) => e instanceof AdmissionRefusal && e.reason === "budget");
  assert.equal(adm.closes.get(extra), 1, "the refused handle is closed, not leaked");
  await adm.settle();
  const limit = new FilesCallLimit();
  const calls = Array.from({ length: 32 }, () => new Admission(limit));
  assert.throws(() => new Admission(limit), (e: unknown) => e instanceof AdmissionRefusal && e.reason === "budget", "the 33rd call opens nothing");
  for (const c of calls) await c.settle();
  assert.equal(limit.active, 0);
});

test("admission descriptors are close-on-exec: an exec'd child does not inherit the anchor", { skip }, async () => {
  const w = world();
  const adm = new Admission(new FilesCallLimit());
  const got = await admitCheckout(w.deps, "p", adm);
  const flags = /flags:\s+(\d+)/.exec(readFileSync(`/proc/self/fdinfo/${got.anchor.fd}`, "utf8"))?.[1] ?? "0";
  assert.ok((parseInt(flags, 8) & 0o2000000) !== 0, "O_CLOEXEC set");
  const child = spawnSync("ls", [`/proc/self/fd/${got.anchor.fd}`], { encoding: "utf8" });
  assert.notEqual(child.status, 0, "the child has no such descriptor");
  await adm.settle();
});

test("every platform but Linux is unavailable (a fake platform value)", async () => {
  const w = world();
  for (const platform of ["darwin", "win32"] as const) {
    const adm = new Admission(new FilesCallLimit());
    assert.equal(await refusal(admitCheckout({ ...w.deps, platform }, "p", adm)), "E_UNAVAILABLE:unavailable", platform);
    await adm.settle();
  }
});

test("axis.files/1 stays unserved until DC-1a PR 5: no served method, planned policy rows only", async () => {
  const { lookupMethod } = await import("@axis/protocol");
  const { PLANNED_RULES, RULES } = await import("../src/index.js");
  for (const m of ["list", "stat", "read"]) {
    assert.equal(lookupMethod("axis.files", 1, m), undefined, `${m} is not in the served registry`);
    assert.equal(RULES[`axis.files/1.${m}`], undefined, `${m} has no served policy row`);
    assert.ok(PLANNED_RULES[`axis.files/1.${m}`] !== undefined, `${m} keeps its planned row`);
  }
});
