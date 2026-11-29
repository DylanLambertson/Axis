// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 5a (docs/design/files-contract.md sections 2 and 3.8): the files handlers under a swapped root, cancellation and a
// slow file system: A or a refusal, never B; settlement and the slot on every exit; the descriptor peak; the project charged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nodeBrokerFs, type BrokerFs } from "../src/bindings/files-fs.js";
import { git, repo, skip } from "./files-admission-rig.js";
import { rig } from "./files-handlers-rig.js";

const P = { projectId: "p" };

function hooked(hook: { open?: () => void | Promise<void>; lstat?: (p: string) => void | Promise<void> }): BrokerFs {
  return {
    ...nodeBrokerFs,
    open: async (p, m) => {
      await hook.open?.();
      return nodeBrokerFs.open(p, m);
    },
    lstat: async (p) => {
      await hook.lstat?.(p);
      return nodeBrokerFs.lstat(p);
    },
  };
}

test("a root replaced by another repository during the read: refused after the last read, B never served", { skip }, async () => {
  let swap = (): void => undefined;
  const r = rig({ fs: hooked({ open: () => swap() }) });
  swap = () => {
    swap = () => undefined;
    renameSync(r.a.path, `${r.a.path}.aside`);
    repo("A", r.root, "REPO-B");
  };
  assert.equal(await r.outcome("read", { target: P, path: "f.txt" }), "E_NOT_FOUND:not_found", "the recheck refuses, and nothing read is sent");
  await r.drained();
});

test("a root swapped away and back around the open: A's bytes, never B's", { skip }, async () => {
  let swap = (): void => undefined;
  const r = rig({ fs: hooked({ open: () => swap() }) });
  const aside = `${r.a.path}.aside`;
  swap = () => {
    swap = () => undefined;
    renameSync(r.a.path, aside);
    const b = repo("A", r.root, "REPO-B");
    renameSync(b.path, `${b.path}.b`);
    renameSync(aside, r.a.path);
  };
  const out = (await r.call("read", { target: P, path: "f.txt" })) as { text: string };
  assert.equal(out.text, "REPO-A");
  await r.drained();
});

test("a workspace listing with links stays within 8 descriptors, and its slot is charged to the workspace's own project", { skip }, async () => {
  const r = rig();
  const wt = join(r.root, "ws1");
  git(r.a.path, "worktree", "add", "-q", "-b", "axis/ws1", wt);
  r.workspaces.set("w", { projectId: "p", worktreePath: wt, state: "READY" });
  mkdirSync(join(wt, "d1/d2/d3"), { recursive: true });
  writeFileSync(join(wt, "d1/d2/d3/deep.txt"), "deep");
  for (let i = 0; i < 5; i++) symlinkSync("d1/d2/d3/deep.txt", join(wt, `link${i}`));
  const out = (await r.call("list", { target: { workspaceId: "w" }, path: "" })) as { entries: Array<{ name: string; escapes?: boolean }> };
  assert.ok(out.entries.filter((e) => e.name.startsWith("link")).every((e) => e.escapes === false));
  assert.equal(((await r.call("read", { target: { workspaceId: "w" }, path: "link0" })) as { text: string }).text, "deep");
  await r.drained();
  assert.ok(r.calls.every((a) => a.projectId === "p"));
  assert.ok(r.calls.every((a) => a.peak >= 5 && a.peak <= 8), `the workspace holds its four and more, never over 8: ${r.calls.map((a) => a.peak)}`);
});

test("a cancel in the middle of a listing answers cancelled, and the call still settles and frees its slot", { skip }, async () => {
  const ac = new AbortController();
  let n = 0;
  const r = rig({ fs: hooked({ lstat: () => void (++n === 3 && ac.abort()) }) });
  assert.equal(await r.outcome("list", { target: P, path: "" }, r.ctx("user", ac.signal)), "E_CANCELLED");
  await r.drained();
  assert.equal(await r.outcome("list", { target: P, path: "" }, r.ctx("user", AbortSignal.abort())), "E_CANCELLED", "already cancelled");
  await r.drained();
});

test("a slow file system: the reply may wait, the slot stays charged until the lookup returns, then everything settles", { skip }, async () => {
  let release = (): void => undefined;
  const gate = new Promise<void>((res) => (release = res));
  let slow = false;
  const r = rig({ fs: hooked({ open: () => (slow ? gate : undefined) }) });
  slow = true;
  const pending = r.outcome("read", { target: P, path: "f.txt" });
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(r.limit.active, 1, "the slot is charged while the open is stuck");
  release();
  assert.equal(await pending, "ok");
  await r.drained();
});

test("refusals reach the wire as closed codes: unknown targets, a changed binding, a target of no project", { skip }, async () => {
  const r = rig();
  assert.equal(await r.outcome("read", { target: { projectId: "nope" }, path: "f.txt" }), "E_NOT_FOUND:not_found");
  assert.equal(await r.outcome("read", { target: { workspaceId: "nope" }, path: "f.txt" }), "E_NOT_FOUND:not_found");
  r.projects.set("p", { ...r.a, gitDirId: "1:1" });
  assert.equal(await r.outcome("list", { target: P, path: "" }), "E_NOT_FOUND:not_found");
  rmSync(join(r.a.path, ".git"), { recursive: true });
  r.projects.set("p", r.a);
  assert.equal(await r.outcome("stat", { target: P, path: "f.txt" }), "E_NOT_FOUND:not_found");
  await r.drained();
});
