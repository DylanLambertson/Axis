// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 2 (docs/design/files-contract.md sections 3.2 and 3.3): a listing comes from the directory that was opened, and a
// special file is inspected without being opened.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, mkdirSync, openSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BrokerError, nodeBrokerFs, openContainedDir, resolveTarget, type BrokerDir, type BrokerFs, type RootAnchor } from "../src/index.js";
import { canSymlink, makeWorld } from "./helpers.js";

const linux = process.platform === "linux";
const worlds: Array<{ cleanup(): void }> = [];
const fds: number[] = [];
after(() => {
  for (const fd of fds) {
    try {
      closeSync(fd);
    } catch {
      /* closed */
    }
  }
  worlds.forEach((w) => w.cleanup());
});
const world = (): ReturnType<typeof makeWorld> => {
  const w = makeWorld();
  worlds.push(w);
  return w;
};
async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof BrokerError, String(e));
    return e.reason;
  }
  return "no-error";
}
async function namesOf(dir: BrokerDir): Promise<string[]> {
  const out: string[] = [];
  for await (const n of dir.names()) out.push(n.raw.toString("utf8"));
  return out.sort();
}
/** A file system whose `openDir` runs a hook first: the interleaving seam. */
function withOpenDirHook(hook: (p: string) => void, over: Partial<BrokerFs> = {}): BrokerFs {
  return {
    ...nodeBrokerFs,
    openDir: async (p) => {
      hook(p);
      return (nodeBrokerFs.openDir as NonNullable<BrokerFs["openDir"]>)(p);
    },
    ...over,
  };
}

test("a directory is listed through its handle, children are lstat'ed without following, the root lists as '.'", async () => {
  const w = world();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d", "a.txt"), "a");
  mkdirSync(join(w.wt, "d", "sub"));
  if (canSymlink()) symlinkSync(join(w.outside, "secret.txt"), join(w.wt, "d", "out"));
  const deps = w.deps();
  const { dir } = await openContainedDir(deps, await resolveTarget(deps, "wt1", "d", "dir"));
  try {
    assert.deepEqual(await namesOf(dir), canSymlink() ? ["a.txt", "out", "sub"] : ["a.txt", "sub"]);
    assert.equal((await dir.lstatChild(Buffer.from("a.txt"))).kind, "file");
    assert.equal((await dir.lstatChild(Buffer.from("sub"))).kind, "dir");
    if (canSymlink()) assert.equal((await dir.lstatChild(Buffer.from("out"))).kind, "symlink", "never followed");
  } finally {
    await dir.close();
  }
  const root = await openContainedDir(deps, await resolveTarget(deps, "wt1", ".", "dir"));
  try {
    assert.deepEqual(await namesOf(root.dir), ["d"]);
  } finally {
    await root.dir.close();
  }
});

test("a directory swapped just before the open is refused, not listed", async () => {
  const w = world();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d", "mine.txt"), "a");
  mkdirSync(join(w.outside, "other"));
  writeFileSync(join(w.outside, "other", "theirs.txt"), "b");
  const target = await resolveTarget(w.deps(), "wt1", "d", "dir");
  let done = false;
  const fs = withOpenDirHook(() => {
    if (done) return;
    done = true;
    renameSync(join(w.wt, "d"), join(w.wt, "d.aside"));
    mkdirSync(join(w.wt, "d"));
    writeFileSync(join(w.wt, "d", "theirs.txt"), "b");
  });
  assert.equal(await reason(openContainedDir({ registry: w.registry, fs }, target)), "swapped", "another directory at the name");
  // A link at the name is refused by O_NOFOLLOW.
  if (canSymlink()) {
    const t2 = await resolveTarget(w.deps(), "wt1", "d.aside", "dir");
    const fs2 = withOpenDirHook(() => {
      renameSync(join(w.wt, "d.aside"), join(w.wt, "d.gone"));
      symlinkSync(join(w.outside, "other"), join(w.wt, "d.aside"));
    });
    assert.equal(await reason(openContainedDir({ registry: w.registry, fs: fs2 }, t2)), "swapped");
  }
});

test("after the open, a swap of the path does not change what is listed (Linux: through the descriptor)", { skip: linux ? false : "descriptor enumeration is Linux only" }, async () => {
  const w = world();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d", "mine.txt"), "a");
  const deps = w.deps();
  const { dir } = await openContainedDir(deps, await resolveTarget(deps, "wt1", "d", "dir"));
  try {
    renameSync(join(w.wt, "d"), join(w.wt, "d.aside"));
    mkdirSync(join(w.wt, "d"));
    writeFileSync(join(w.wt, "d", "theirs.txt"), "b");
    assert.deepEqual(await namesOf(dir), ["mine.txt"], "the opened directory's names, not the new one's");
    assert.equal((await dir.lstatChild(Buffer.from("mine.txt"))).kind, "file");
  } finally {
    await dir.close();
  }
});

test("on Linux a directory handle whose descriptor path cannot be read is refused: no path-only fallback", { skip: linux ? false : "Linux only" }, async () => {
  const w = world();
  mkdirSync(join(w.wt, "d"));
  const target = await resolveTarget(w.deps(), "wt1", "d", "dir");
  const fs: BrokerFs = {
    ...nodeBrokerFs,
    openDir: async (p) => ({ ...(await (nodeBrokerFs.openDir as NonNullable<BrokerFs["openDir"]>)(p)), fdPath: async () => undefined }),
  };
  assert.equal(await reason(openContainedDir({ registry: w.registry, fs }, target)), "swapped");
  const noDir: BrokerFs = { realpath: nodeBrokerFs.realpath, lstat: nodeBrokerFs.lstat, open: nodeBrokerFs.open };
  assert.equal(await reason(openContainedDir({ registry: w.registry, fs: noDir }, target)), "fs-error", "a file system that cannot list");
});

test("an anchored listing opens the directory through the anchor", { skip: linux ? false : "Linux only" }, async () => {
  const w = world();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d", "x"), "x");
  const fd = openSync(w.wt, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  fds.push(fd);
  const st = fstatSync(fd, { bigint: true });
  let pending = 0;
  const anchor: RootAnchor = { fd, id: `${st.dev}:${st.ino}`, live: () => true, enter: () => (pending++, () => void pending--) };
  const opened: string[] = [];
  const fs = withOpenDirHook((p) => void opened.push(p));
  const deps = { registry: w.registry, fs, anchor };
  const { dir } = await openContainedDir(deps, await resolveTarget(deps, "wt1", "d", "dir"));
  try {
    assert.deepEqual(opened, [`/proc/self/fd/${fd}/d`]);
    assert.deepEqual(await namesOf(dir), ["x"]);
  } finally {
    await dir.close();
  }
  const root = await openContainedDir(deps, await resolveTarget(deps, "wt1", ".", "dir"));
  await root.dir.close();
  assert.equal(opened[1], `/proc/self/fd/${fd}/.`, "the root through the anchor");
  assert.equal(pending, 0);
});

test("inspect: a FIFO, a socket path or a directory is described from lstat and never opened; read still refuses them", async () => {
  const w = world();
  let fifo = false;
  try {
    execFileSync("mkfifo", [join(w.wt, "pipe")]);
    fifo = true;
  } catch {
    /* no mkfifo on this host */
  }
  mkdirSync(join(w.wt, "d"));
  let opens = 0;
  const fs: BrokerFs = { ...nodeBrokerFs, open: async (p, m) => (opens++, nodeBrokerFs.open(p, m)) };
  const deps = { registry: w.registry, fs };
  if (fifo) {
    const t = await resolveTarget(deps, "wt1", "pipe", "inspect");
    assert.equal(t.before?.kind, "other");
    assert.equal(await reason(resolveTarget(deps, "wt1", "pipe", "read")), "not-regular");
  }
  assert.equal((await resolveTarget(deps, "wt1", "d", "inspect")).before?.kind, "dir");
  assert.equal(await reason(resolveTarget(deps, "wt1", "missing", "inspect")), "not-found");
  assert.equal(await reason(resolveTarget(deps, "wt1", ".", "inspect")), "not-regular", "the root is not inspected");
  assert.equal(opens, 0, "inspect opens nothing");
});
