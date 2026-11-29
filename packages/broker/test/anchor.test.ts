// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 1: the anchored root (docs/design/files-contract.md sections 2 and 3.8). With an anchor, every lookup under the
// root goes through the descriptor, so a directory put at the root's path after admission is never read. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, mkdirSync, openSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BrokerError, nodeBrokerFs, readContained, resolveRoot, resolveTarget, type BrokerFs, type RootAnchor } from "../src/index.js";
import { canSymlink, makeWorld } from "./helpers.js";

const linux = process.platform === "linux";
const skip = linux ? false : "the anchor needs /proc/self/fd (Linux)";
const worlds: Array<{ cleanup(): void }> = [];
const fds: number[] = [];
after(() => {
  for (const fd of fds) {
    try {
      closeSync(fd);
    } catch {
      /* already closed by a test */
    }
  }
  worlds.forEach((w) => w.cleanup());
});
const world = (): ReturnType<typeof makeWorld> => {
  const w = makeWorld();
  worlds.push(w);
  return w;
};

/** A caller-owned anchor over `dir`, counting registrations, as the files admission will own one. */
function anchorOf(dir: string): RootAnchor & { pending: number; entered: number; closed: boolean; close(): void } {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  fds.push(fd);
  const st = fstatSync(fd, { bigint: true });
  const a = {
    fd,
    id: `${st.dev}:${st.ino}`,
    pending: 0,
    entered: 0,
    closed: false,
    live: () => !a.closed,
    enter: () => {
      a.pending++;
      a.entered++;
      let done = false;
      return () => {
        if (!done) a.pending--;
        done = true;
      };
    },
    close: () => {
      a.closed = true;
    },
  };
  return a;
}

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof BrokerError, String(e));
    return e.reason;
  }
  return "no-error";
}

/** A file system that records every path it is given, and can run a hook on a call. */
function recording(hook?: (op: string, p: string) => void): { fs: BrokerFs; calls: Array<[string, string]> } {
  const calls: Array<[string, string]> = [];
  const note = (op: string, p: string): void => {
    calls.push([op, p]);
    hook?.(op, p);
  };
  const fs: BrokerFs = {
    realpath: (p) => (note("realpath", p), nodeBrokerFs.realpath(p)),
    lstat: (p) => (note("lstat", p), nodeBrokerFs.lstat(p)),
    open: (p, m) => (note("open", p), nodeBrokerFs.open(p, m)),
  };
  return { fs, calls };
}

test("an anchored read goes through the descriptor for every lookup under the root, and settles every registration", { skip }, async () => {
  const w = world();
  mkdirSync(join(w.wt, "src"));
  writeFileSync(join(w.wt, "src", "a.txt"), "inside");
  const a = anchorOf(w.wt);
  const rec = recording();
  const data = await readContained({ registry: w.registry, fs: rec.fs, anchor: a }, "wt1", "src/a.txt", { maxBytes: 100 });
  assert.equal(data.toString(), "inside");
  assert.equal(a.pending, 0, "every registration released");
  assert.ok(a.entered > 0);
  const prefix = `/proc/self/fd/${a.fd}`;
  // Only the registered-path checks (the root itself) use the plain path; everything under the root goes through the anchor.
  const underRoot = rec.calls.filter(([, p]) => p.startsWith(`${w.wt}/`));
  assert.deepEqual(underRoot, [], "no lookup under the root by its path");
  assert.ok(rec.calls.some(([op, p]) => op === "open" && p === `${prefix}/src/a.txt`), "the open goes through the anchor");
});

test("a repository swapped in at the root's path after admission is never read: the call reads the anchored one or refuses", { skip }, async () => {
  const w = world();
  writeFileSync(join(w.wt, "f.txt"), "REPO-A");
  const a = anchorOf(w.wt);
  let swapped = false;
  const moved = `${w.wt}.aside`;
  // After the root checks, put B at the root's path for the rest of the call, as the review's swap-and-restore does.
  const rec = recording((op, p) => {
    if (!swapped && op === "lstat" && p === `/proc/self/fd/${a.fd}/f.txt`) {
      swapped = true;
      renameSync(w.wt, moved);
      mkdirSync(w.wt);
      writeFileSync(join(w.wt, "f.txt"), "REPO-B");
    }
  });
  let got: string;
  try {
    got = (await readContained({ registry: w.registry, fs: rec.fs, anchor: a }, "wt1", "f.txt", { maxBytes: 100 })).toString();
  } catch (e) {
    got = e instanceof BrokerError ? `refused:${e.reason}` : String(e);
  }
  assert.ok(swapped, "the swap happened");
  assert.notEqual(got, "REPO-B", "never the other repository");
  assert.ok(got === "REPO-A" || got.startsWith("refused:"), got);
  // The negative control: the same interleaving without the anchor reads B.
  renameSync(w.wt, `${w.wt}.b`);
  renameSync(moved, w.wt);
  let swapped2 = false;
  const rec2 = recording((op, p) => {
    if (!swapped2 && op === "lstat" && p === join(w.wt, "f.txt")) {
      swapped2 = true;
      renameSync(w.wt, moved);
      mkdirSync(w.wt);
      writeFileSync(join(w.wt, "f.txt"), "REPO-B");
    }
  });
  const plain = (await readContained({ registry: w.registry, fs: rec2.fs }, "wt1", "f.txt", { maxBytes: 100 })).toString();
  assert.equal(plain, "REPO-B", "without the anchor the path-based read is fooled: this is what the anchor closes");
});

test("an internal symlink is followed through the anchor, and its target is checked inside the root", { skip: skip || (canSymlink() ? false : "no symlinks") }, async () => {
  const w = world();
  mkdirSync(join(w.wt, "real"));
  writeFileSync(join(w.wt, "real", "t.txt"), "target");
  symlinkSync(join(w.wt, "real", "t.txt"), join(w.wt, "link.txt"));
  symlinkSync(join(w.outside, "secret.txt"), join(w.wt, "out.txt"));
  const a = anchorOf(w.wt);
  const rec = recording();
  const deps = { registry: w.registry, fs: rec.fs, anchor: a };
  assert.equal((await readContained(deps, "wt1", "link.txt", { maxBytes: 100 })).toString(), "target");
  assert.ok(rec.calls.some(([op, p]) => op === "open" && p === `/proc/self/fd/${a.fd}/real/t.txt`), "the followed target is opened through the anchor");
  assert.equal(await reason(readContained(deps, "wt1", "out.txt", { maxBytes: 100 })), "symlink-escape");
  assert.equal(a.pending, 0);
});

test("the registered path must still name the anchored directory: moved away or replaced, the root refuses", { skip }, async () => {
  const w = world();
  const a = anchorOf(w.wt);
  renameSync(w.wt, `${w.wt}.moved`);
  assert.equal(await reason(resolveRoot({ registry: w.registry, fs: nodeBrokerFs, anchor: a }, "wt1")), "root-moved", "moved away");
  mkdirSync(w.wt);
  assert.equal(await reason(resolveRoot({ registry: w.registry, fs: nodeBrokerFs, anchor: a }, "wt1")), "root-moved", "another directory at the path");
});

test("a closed anchor forms no path: the call refuses anchor-closed and touches nothing through it", { skip }, async () => {
  const w = world();
  writeFileSync(join(w.wt, "a.txt"), "x");
  const a = anchorOf(w.wt);
  a.close();
  const rec = recording();
  assert.equal(await reason(readContained({ registry: w.registry, fs: rec.fs, anchor: a }, "wt1", "a.txt", { maxBytes: 10 })), "anchor-closed");
  assert.deepEqual(rec.calls.filter(([, p]) => p.startsWith("/proc/self/fd/")), [], "no descriptor path formed");
  assert.equal(a.entered, 0);
});

test("on any platform but Linux an anchor is refused as unsupported (a fake platform value, never a skip)", async () => {
  const w = world();
  const fake: RootAnchor = { fd: 99, id: "0:0", live: () => true, enter: () => () => undefined };
  for (const platform of ["darwin", "win32", "freebsd"] as const) {
    const root = platform === "win32" ? "C:\\wt" : w.wt;
    const registry = { get: () => ({ id: "wt1", root, gitDir: "g" }), repositoryRoots: () => [] };
    assert.equal(await reason(resolveRoot({ registry, fs: nodeBrokerFs, anchor: fake, platform }, "wt1")), "anchor-unsupported", platform);
    assert.equal(await reason(resolveTarget({ registry, fs: nodeBrokerFs, anchor: fake, platform }, "wt1", "a.txt", "read")), "anchor-unsupported", platform);
  }
});

test("without an anchor nothing changes: the composer's and the CLI's results stay as they were", async () => {
  // The no-option regression: the same calls, with no anchor, give the results the existing suites pin. The full containment,
  // swap and broker suites run unchanged beside this one.
  const w = world();
  mkdirSync(join(w.wt, "src"));
  writeFileSync(join(w.wt, "src", "a.txt"), "plain");
  const deps = w.deps();
  assert.equal((await readContained(deps, "wt1", "src/a.txt", { maxBytes: 100 })).toString(), "plain");
  assert.equal(await reason(readContained(deps, "wt1", "../outside/secret.txt", { maxBytes: 100 })), "dotdot");
  const t = await resolveTarget(deps, "wt1", "src/a.txt", "read");
  assert.deepEqual({ rel: t.rel, parent: t.parent, name: t.name }, { rel: "src/a.txt", parent: join(w.wt, "src"), name: "a.txt" }, "absolute parent, not a descriptor path");
  if (canSymlink()) {
    symlinkSync(join(w.wt, "src", "a.txt"), join(w.wt, "l.txt"));
    assert.equal((await readContained(deps, "wt1", "l.txt", { maxBytes: 100 })).toString(), "plain", "an internal link is still followed");
  }
});
