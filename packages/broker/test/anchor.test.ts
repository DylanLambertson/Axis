// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a: the anchored walk (docs/design/files-contract.md section 3.9). Every lookup under an anchored root is ONE name through
// an open handle, resolved by the kernel; no realpath on a descriptor path. Linux only; other platforms refuse.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BrokerError, nodeBrokerFs, readContained, resolveRoot, resolveTarget, swapContained, writeContained, type BrokerFs, type RootAnchor } from "../src/index.js";
import { canSymlink, makeWorld } from "./helpers.js";

const linux = process.platform === "linux";
const skip = linux ? false : "the anchored walk needs /proc/self/fd (Linux)";
const skipLinks = skip || (canSymlink() ? false : "no symlinks");
const worlds: Array<{ cleanup(): void }> = [];
const fds = new Set<number>();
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

type Anchor = RootAnchor & { pending: number; entered: number; closed: boolean; close(): void; closeFdOnly(): void };
/** A caller-owned anchor over `dir`, as the files admission owns one. */
function anchorOf(dir: string): Anchor {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  fds.add(fd);
  const st = fstatSync(fd, { bigint: true });
  const a: Anchor = {
    fd, id: `${st.dev}:${st.ino}`, pending: 0, entered: 0, closed: false,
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
    close: () => void (a.closed = true),
    // A faulty owner: closes the descriptor without flipping live(), so its number can be reused.
    closeFdOnly: () => {
      closeSync(fd);
      fds.delete(fd);
    },
  };
  return a;
}
async function refusal(p: Promise<unknown>): Promise<{ reason: string; code: string }> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof BrokerError, String(e));
    return { reason: e.reason, code: e.code };
  }
  return { reason: "no-error", code: "" };
}
const reason = async (p: Promise<unknown>): Promise<string> => (await refusal(p)).reason;

/** Records every call's path; `hook` runs before the call. */
function recording(hook?: (op: string, p: string) => void, over: Partial<BrokerFs> = {}): { fs: BrokerFs; calls: Array<[string, string]> } {
  const calls: Array<[string, string]> = [];
  const note = (op: string, p: string): void => {
    calls.push([op, p]);
    hook?.(op, p);
  };
  const n = nodeBrokerFs as Required<BrokerFs>;
  const fs: BrokerFs = {
    realpath: (p) => (note("realpath", p), n.realpath(p)),
    lstat: (p) => (note("lstat", p), n.lstat(p)),
    open: (p, m) => (note("open", p), n.open(p, m)),
    readlink: (p) => (note("readlink", p), n.readlink(p)),
    openDir: (p) => (note("openDir", p), n.openDir(p)),
    ...over,
  };
  return { fs, calls };
}
const PROC_ONE_NAME = /^\/proc\/self\/fd\/\d+(\/[^/]+)?$/;

test("every lookup under an anchored root is one name through a handle, and no realpath ever reads a descriptor path", { skip }, async () => {
  const w = world();
  mkdirSync(join(w.wt, "src", "deep"), { recursive: true });
  writeFileSync(join(w.wt, "src", "deep", "a.txt"), "inside");
  const a = anchorOf(w.wt);
  const rec = recording();
  const data = await readContained({ registry: w.registry, fs: rec.fs, anchor: a }, "wt1", "src/deep/a.txt", { maxBytes: 100 });
  assert.equal(data.toString(), "inside");
  assert.equal(a.pending, 0);
  assert.deepEqual(rec.calls.filter(([op, p]) => op === "realpath" && p.startsWith("/proc/")), [], "no realpath on a descriptor path");
  const underRoot = rec.calls.filter(([, p]) => p.startsWith(`${w.wt}/`));
  assert.deepEqual(underRoot, [], "no lookup under the root by its path");
  for (const [op, p] of rec.calls.filter(([, p]) => p.startsWith("/proc/"))) assert.match(p, PROC_ONE_NAME, `${op} ${p}: one name per lookup`);
});

test("an exchange race of A and B at the root path never yields B's content, layout or metadata", { skip: skipLinks, timeout: 180_000 }, async () => {
  const w = world();
  const A = w.wt;
  const B = `${w.wt}.b`;
  for (const [dir, tag] of [[A, "A"], [B, "B"]] as const) {
    mkdirSync(join(dir, "real"), { recursive: true });
    mkdirSync(join(dir, "other"), { recursive: true });
    writeFileSync(join(dir, "real", "u.txt"), `${tag}-U`);
    writeFileSync(join(dir, "other", "x.txt"), `${tag}-X`);
  }
  symlinkSync("real/u.txt", join(A, "link.txt"));
  symlinkSync("other/x.txt", join(B, "link.txt"));
  const a = anchorOf(A);
  const stop = join(w.base, "stop");
  // A child swaps the two directories in a tight loop (three renames: windows where the root path names B).
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const [a, b, t, stop] = process.argv.slice(1);
    for (let i = 0; i < 200000 && !fs.existsSync(stop); i++) {
      try { fs.renameSync(a, t); fs.renameSync(b, a); fs.renameSync(t, b); } catch {}
    }
  `, A, B, `${A}.t`, stop], { stdio: "ignore" });
  const results = new Map<string, number>();
  const deadline = Date.now() + 90_000;
  let calls = 0;
  while (calls < 2000 && Date.now() < deadline) {
    for (const p of ["real/u.txt", "link.txt"]) {
      calls++;
      let r: string;
      try {
        r = (await readContained({ registry: w.registry, fs: nodeBrokerFs, anchor: a }, "wt1", p, { maxBytes: 100 })).toString();
      } catch (e) {
        r = e instanceof BrokerError ? `refused` : `error:${String(e)}`;
      }
      results.set(r, (results.get(r) ?? 0) + 1);
    }
  }
  writeFileSync(stop, "");
  await new Promise((r) => child.on("exit", r));
  for (const k of results.keys()) assert.ok(k === "A-U" || k === "refused", `${k} (${results.get(k)} of ${calls})`);
  assert.ok(calls >= 500, `${calls} calls`);
  assert.equal(a.pending, 0);
  if (!existsSync(A)) renameSync(`${A}.t`, A);
});

test("a parent that is a link, at resolve time or swapped in before the open, is refused and nothing is read or created through it", { skip: skipLinks }, async () => {
  const w = world();
  mkdirSync(join(w.wt, "other"));
  writeFileSync(join(w.wt, "other", "file.txt"), "unselected");
  symlinkSync(join(w.wt, "other"), join(w.wt, "selected"));
  symlinkSync(w.outside, join(w.wt, "outlink"));
  const a = anchorOf(w.wt);
  const deps = { registry: w.registry, fs: nodeBrokerFs, anchor: a };
  assert.equal(await reason(readContained(deps, "wt1", "selected/file.txt", { maxBytes: 100 })), "symlink-escape", "an in-root parent link");
  assert.equal(await reason(readContained(deps, "wt1", "outlink/secret.txt", { maxBytes: 100 })), "symlink-escape", "a parent link out of the root");
  // Swapped in between resolve and open: a create must create nothing in the other directory.
  rmSync(join(w.wt, "selected"));
  mkdirSync(join(w.wt, "selected"));
  const target = await resolveTarget(deps, "wt1", "selected/new.txt", "create");
  rmSync(join(w.wt, "selected"), { recursive: true });
  symlinkSync(join(w.wt, "other"), join(w.wt, "selected"));
  const { openContained } = await import("../src/index.js");
  assert.equal(await reason(openContained(deps, target, "create")), "symlink-escape");
  assert.equal(existsSync(join(w.wt, "other", "new.txt")), false, "nothing created in the unselected directory");
  rmSync(join(w.wt, "selected"));
  symlinkSync(w.outside, join(w.wt, "selected"));
  assert.equal(await reason(openContained(deps, target, "create")), "symlink-escape");
  assert.equal(existsSync(join(w.outside, "new.txt")), false, "nothing created outside");
  assert.equal(a.pending, 0);
});

test("a final link is re-walked from the anchor: inside is read, above the root or absolute outside is refused, a loop stops", { skip: skipLinks }, async () => {
  const w = world();
  mkdirSync(join(w.wt, "real"));
  writeFileSync(join(w.wt, "real", "t.txt"), "target");
  symlinkSync(join(w.wt, "real", "t.txt"), join(w.wt, "abs.txt"));
  symlinkSync("real/t.txt", join(w.wt, "rel.txt"));
  symlinkSync("../../outside/secret.txt", join(w.wt, "up.txt"));
  symlinkSync(join(w.outside, "secret.txt"), join(w.wt, "out.txt"));
  symlinkSync("loop2", join(w.wt, "loop1"));
  symlinkSync("loop1", join(w.wt, "loop2"));
  const a = anchorOf(w.wt);
  const rec = recording();
  const deps = { registry: w.registry, fs: rec.fs, anchor: a };
  assert.equal((await readContained(deps, "wt1", "abs.txt", { maxBytes: 100 })).toString(), "target");
  assert.equal((await readContained(deps, "wt1", "rel.txt", { maxBytes: 100 })).toString(), "target");
  assert.equal((await resolveTarget(deps, "wt1", "rel.txt", "read")).rel, "real/t.txt");
  assert.equal(await reason(readContained(deps, "wt1", "up.txt", { maxBytes: 100 })), "symlink-escape");
  assert.equal(await reason(readContained(deps, "wt1", "out.txt", { maxBytes: 100 })), "symlink-escape");
  assert.equal(await reason(readContained(deps, "wt1", "loop1", { maxBytes: 100 })), "symlink-escape");
  assert.deepEqual(rec.calls.filter(([, p]) => p.startsWith(`${w.wt}/`)), [], "the followed target too goes through the anchor");
  assert.equal(a.pending, 0, "released after every refusal too");
});

test("the anchor is checked on every use: a reused descriptor number with B at the root path is refused, never B", { skip }, async () => {
  const w = world();
  writeFileSync(join(w.wt, "f.txt"), "REPO-A");
  const a = anchorOf(w.wt);
  const deps = { registry: w.registry, fs: nodeBrokerFs, anchor: a };
  const target = await resolveTarget(deps, "wt1", "f.txt", "read");
  // A faulty owner closes the number without flipping live(); B takes the root path and the same descriptor number.
  a.closeFdOnly();
  renameSync(w.wt, `${w.wt}.a`);
  mkdirSync(w.wt);
  writeFileSync(join(w.wt, "f.txt"), "REPO-B");
  const reused = openSync(w.wt, constants.O_RDONLY | constants.O_DIRECTORY);
  fds.add(reused);
  assert.equal(reused, a.fd, "the kernel reused the number (the scenario under test)");
  const { openContained } = await import("../src/index.js");
  assert.equal(await reason(openContained(deps, target, "read")), "root-moved");
  assert.equal(await reason(readContained(deps, "wt1", "f.txt", { maxBytes: 100 })), "root-moved");
  assert.equal(await reason(openContained(deps, await resolveTarget({ registry: w.registry, fs: nodeBrokerFs }, "wt1", "g.txt", "create"), "create")), "root-moved");
  assert.equal(existsSync(join(w.wt, "g.txt")), false, "nothing created in B");
});

test("a closed anchor or an unusable /proc refuses as unavailable, with no fallback to a path lookup", { skip }, async () => {
  const w = world();
  writeFileSync(join(w.wt, "a.txt"), "x");
  const a = anchorOf(w.wt);
  a.close();
  const rec = recording();
  assert.deepEqual(await refusal(readContained({ registry: w.registry, fs: rec.fs, anchor: a }, "wt1", "a.txt", { maxBytes: 10 })), { reason: "anchor-closed", code: "E_UNAVAILABLE" });
  assert.equal(a.entered, 0);
  const b = anchorOf(w.wt);
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  const noProc = recording(undefined, {
    lstat: (p) => (p.startsWith("/proc/") ? Promise.reject(denied) : nodeBrokerFs.lstat(p)),
    readlink: (p) => (p.startsWith("/proc/") ? Promise.reject(denied) : (nodeBrokerFs.readlink as NonNullable<BrokerFs["readlink"]>)(p)),
  });
  assert.deepEqual(await refusal(readContained({ registry: w.registry, fs: noProc.fs, anchor: b }, "wt1", "a.txt", { maxBytes: 10 })), { reason: "anchor-unavailable", code: "E_UNAVAILABLE" });
  assert.deepEqual(noProc.calls.filter(([, p]) => p.startsWith(`${w.wt}/`)), [], "no path lookup instead");
  assert.equal(b.pending, 0, "released after the throw");
});

test("the registered path must still name the anchored directory", { skip }, async () => {
  const w = world();
  const a = anchorOf(w.wt);
  renameSync(w.wt, `${w.wt}.moved`);
  assert.equal(await reason(resolveRoot({ registry: w.registry, fs: nodeBrokerFs, anchor: a }, "wt1")), "root-moved", "moved away");
  mkdirSync(w.wt);
  assert.equal(await reason(resolveRoot({ registry: w.registry, fs: nodeBrokerFs, anchor: a }, "wt1")), "root-moved", "another directory at the path");
});

test("on any platform but Linux an anchor is refused (fake platform values, never a skip); the swap refuses an anchor", async () => {
  const w = world();
  const fake: RootAnchor = { fd: 99, id: "0:0", live: () => true, enter: () => () => undefined };
  for (const platform of ["darwin", "win32", "freebsd"] as const) {
    const registry = { get: () => ({ id: "wt1", root: w.wt, gitDir: "g" }), repositoryRoots: () => [] };
    assert.equal(await reason(resolveRoot({ registry, fs: nodeBrokerFs, anchor: fake, platform }, "wt1")), "anchor-unsupported", platform);
    assert.equal(await reason(resolveTarget({ registry, fs: nodeBrokerFs, anchor: fake, platform }, "wt1", "a.txt", "read")), "anchor-unsupported", platform);
  }
  assert.equal(await reason(swapContained({ registry: w.registry, fs: nodeBrokerFs, anchor: fake }, "wt1", "a.txt", Buffer.from("x"), { base: "absent", maxBytes: 10 })), "invalid-call");
});

test("without an anchor nothing changes: the composer's and the CLI's results stay as they were", async () => {
  const w = world();
  mkdirSync(join(w.wt, "src"));
  writeFileSync(join(w.wt, "src", "a.txt"), "plain");
  const deps = w.deps();
  assert.equal((await readContained(deps, "wt1", "src/a.txt", { maxBytes: 100 })).toString(), "plain");
  assert.equal(await reason(readContained(deps, "wt1", "../outside/secret.txt", { maxBytes: 100 })), "dotdot");
  const t = await resolveTarget(deps, "wt1", "src/a.txt", "read");
  assert.deepEqual({ rel: t.rel, parent: t.parent, name: t.name }, { rel: "src/a.txt", parent: join(w.wt, "src"), name: "a.txt" });
  if (canSymlink()) {
    symlinkSync(join(w.wt, "src"), join(w.wt, "srclink"));
    assert.equal((await readContained(deps, "wt1", "srclink/a.txt", { maxBytes: 100 })).toString(), "plain", "an internal parent link is still followed without an anchor");
  }
});

test("the legacy writers refuse an anchor before any file system effect", async () => {
  const w = world();
  const fake: RootAnchor = { fd: 99, id: "0:0", live: () => true, enter: () => () => undefined };
  const rec = recording();
  const deps = { registry: w.registry, fs: rec.fs, anchor: fake };
  assert.equal(await reason(writeContained(deps, "wt1", "a.txt", Buffer.from("x"), { mode: "create", maxBytes: 10 })), "invalid-call");
  assert.equal(await reason(swapContained(deps, "wt1", "a.txt", Buffer.from("x"), { base: "absent", maxBytes: 10 })), "invalid-call");
  assert.deepEqual(rec.calls, [], "refused before touching the file system");
});

test("a sibling sharing the root's prefix is outside: an absolute link to <root>-evil is refused", { skip: skipLinks }, async () => {
  const w = world();
  mkdirSync(`${w.wt}-evil`);
  writeFileSync(join(`${w.wt}-evil`, "x"), "EVIL");
  symlinkSync(join(`${w.wt}-evil`, "x"), join(w.wt, "sib.txt"));
  const a = anchorOf(w.wt);
  assert.equal(await reason(readContained({ registry: w.registry, fs: nodeBrokerFs, anchor: a }, "wt1", "sib.txt", { maxBytes: 10 })), "symlink-escape");
});

test("a chain of 40 final links is followed, 41 is refused", { skip: skipLinks }, async () => {
  const w = world();
  writeFileSync(join(w.wt, "end.txt"), "END");
  const chain = (n: number, tag: string): string => {
    let next = "end.txt";
    for (let i = n - 1; i >= 0; i--) {
      const name = `${tag}${i}`;
      symlinkSync(next, join(w.wt, name));
      next = name;
    }
    return next;
  };
  const a = anchorOf(w.wt);
  const deps = { registry: w.registry, fs: nodeBrokerFs, anchor: a };
  assert.equal((await readContained(deps, "wt1", chain(40, "a"), { maxBytes: 10 })).toString(), "END", "40 links");
  assert.equal(await reason(readContained(deps, "wt1", chain(41, "b"), { maxBytes: 10 })), "symlink-escape", "41 links");
});

test("a final link swapped in before an anchored create is refused and creates nothing at its target", { skip: skipLinks }, async () => {
  const w = world();
  mkdirSync(join(w.wt, "sub"));
  const a = anchorOf(w.wt);
  const deps = { registry: w.registry, fs: nodeBrokerFs, anchor: a };
  const target = await resolveTarget(deps, "wt1", "new.txt", "create");
  symlinkSync("sub/created.txt", join(w.wt, "new.txt"));
  const { openContained } = await import("../src/index.js");
  assert.notEqual(await reason(openContained(deps, target, "create")), "no-error");
  assert.equal(existsSync(join(w.wt, "sub", "created.txt")), false, "nothing created where the link points");
});

test("an owner that closes right after the open is reported as anchor-closed, not as a swap", { skip }, async () => {
  const w = world();
  writeFileSync(join(w.wt, "a.txt"), "x");
  const a = anchorOf(w.wt);
  const n = nodeBrokerFs as Required<BrokerFs>;
  const fs: BrokerFs = { ...n, open: async (p, m) => {
    const f = await n.open(p, m);
    a.close();
    return f;
  } };
  assert.deepEqual(await refusal(readContained({ registry: w.registry, fs, anchor: a }, "wt1", "a.txt", { maxBytes: 10 })), { reason: "anchor-closed", code: "E_UNAVAILABLE" });
});
