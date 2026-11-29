// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Shared fixtures for the files admission tests: real repositories under a scratch root and a journal over two maps.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { Admission, AdmissionRefusal, FilesCallLimit, type AdmissionJournal, type Admitted } from "../src/bindings/files-admission.js";

export const skip = process.platform === "linux" ? false : "files admission needs /proc/self/fd (Linux)";
const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "F", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "F", GIT_COMMITTER_EMAIL: "f@example.invalid" };
export const git = (cwd: string, ...a: string[]): string => execFileSync("git", a, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export interface Repo {
  readonly path: string;
  readonly commonDir: string;
  readonly gitDirId: string;
}
export function repo(name: string, root: string, content = name): Repo {
  const path = join(root, name);
  mkdirSync(path);
  git(path, "init", "-q", "-b", "main");
  writeFileSync(join(path, "f.txt"), content);
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", "base");
  const st = lstatSync(join(path, ".git"), { bigint: true });
  return { path, commonDir: join(path, ".git"), gitDirId: `${st.dev}:${st.ino}` };
}
export function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "axis-files-adm-")));
  roots.push(root);
  const a = repo("A", root, "REPO-A");
  const projects = new Map<string, { path: string; commonDir: string | null; gitDirId: string | null }>([["p", a]]);
  const workspaces = new Map<string, { projectId: string; worktreePath: string | null; state: string }>();
  const journal: AdmissionJournal = { getProject: (id) => projects.get(id), getWorkspace: (id) => workspaces.get(id) };
  const deps = { journal, platform: "linux" as NodeJS.Platform, uid: process.getuid?.() };
  return { root, a, projects, workspaces, journal, deps };
}
export const openFds = (): number => readdirSync("/proc/self/fd").length;
export async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof AdmissionRefusal, String(e));
    return `${e.code}:${e.reason}`;
  }
  return "admitted";
}
/** One admission in its own call, always settled; returns the outcome and the peak descriptor count seen after admission. */
export async function once(f: (adm: Admission) => Promise<Admitted>): Promise<string> {
  const adm = new Admission(new FilesCallLimit(), "p");
  try {
    return await refusal(f(adm));
  } finally {
    await adm.settle();
  }
}
