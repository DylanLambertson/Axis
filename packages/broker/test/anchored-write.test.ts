// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4a (docs/design/discard-hunks.md section 0, files-contract.md section 3.2): the anchored durable replace. Every path is
// one name through a handle; the temporary file is never left behind before the rename and a failed removal is said; at
// or after the rename the write is possibly-written. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { ABSENT, BrokerError, contentDigest, nodeBrokerFs, replaceAnchored, TEMP_NAME_TRIES, type BrokerFile, type BrokerFs, type RootAnchor } from "../src/index.js";
import { makeWorld } from "./helpers.js";
import { cleanupWorlds, worlds } from "./rig.js";

const skip = process.platform === "linux" ? false : "the anchored replace needs /proc/self/fd (Linux)";
const fds: number[] = [];
after(() => {
  for (const fd of fds) closeSync(fd);
  cleanupWorlds();
});
type Anchor = RootAnchor & { closed: boolean };
function anchorOf(dir: string): Anchor {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  fds.push(fd);
  const st = fstatSync(fd, { bigint: true });
  const a: Anchor = { fd, id: `${st.dev}:${st.ino}`, closed: false, live: () => !a.closed, enter: () => () => undefined };
  return a;
}
function arena() {
  const w = makeWorld();
  worlds.push(w);
  const anchor = anchorOf(w.wt);
  const deps = (fs: BrokerFs = nodeBrokerFs) => ({ registry: { get: w.registry.get, repositoryRoots: () => [] }, fs, anchor });
  return { ...w, anchor, deps };
}
const dg = (t: string): string => contentDigest(Buffer.from(t));
const reason = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    assert.ok(e instanceof BrokerError, String(e));
    return e.reason;
  }
};
const temps = (dir: string): string[] => readdirSync(dir).filter((n) => n.startsWith(".axis-swap-"));
const err = (c: string): Error => Object.assign(new Error(c), { code: c });

/** Records every path the writer hands the file system, and can fail or hook one step of the temporary file. */
function traced(o: { failTemp?: "write" | "sync"; noSync?: boolean; fail?: "rename" | "link" | "unlink" | "syncDir"; collide?: number; onWrite?: () => void } = {}) {
  const paths: string[] = [];
  let collisions = o.collide ?? 0;
  const rec = (p: string): string => (paths.push(p), p);
  const fs: BrokerFs = {
    ...nodeBrokerFs,
    realpath: (p) => nodeBrokerFs.realpath(rec(p)),
    lstat: (p) => nodeBrokerFs.lstat(rec(p)),
    readlink: (p) => (nodeBrokerFs.readlink as NonNullable<BrokerFs["readlink"]>)(rec(p)),
    async openDir(p) {
      const d = await (nodeBrokerFs.openDir as NonNullable<BrokerFs["openDir"]>)(rec(p));
      return o.fail === "syncDir" ? { ...d, stat: () => d.stat(), fdPath: () => d.fdPath(), names: () => d.names(), childBase: () => d.childBase(), lstatChild: (r) => d.lstatChild(r), close: () => d.close(), sync: () => Promise.reject(err("EIO")) } : d;
    },
    async open(p, mode) {
      rec(p);
      if (mode === "create" && collisions > 0) {
        collisions--;
        throw err("EEXIST");
      }
      const f = await nodeBrokerFs.open(p, mode);
      if (mode !== "create") return f;
      const t: BrokerFile = {
        stat: () => f.stat(), read: (n) => f.read(n), truncate: (n) => f.truncate(n), fdPath: () => f.fdPath(), close: () => f.close(),
        chmod: (m) => (f.chmod as NonNullable<BrokerFile["chmod"]>)(m),
        write: async (d) => {
          o.onWrite?.();
          if (o.failTemp === "write") throw err("EIO");
          return f.write(d);
        },
        ...(o.noSync === true ? {} : { sync: () => (o.failTemp === "sync" ? Promise.reject(err("EIO")) : (f.sync as NonNullable<BrokerFile["sync"]>)()) }),
      };
      return t;
    },
    rename: (a, b) => (o.fail === "rename" ? Promise.reject(err("EIO")) : (nodeBrokerFs.rename as NonNullable<BrokerFs["rename"]>)(rec(a), rec(b))),
    link: (a, b) => (o.fail === "link" ? Promise.reject(err("EIO")) : (nodeBrokerFs.link as NonNullable<BrokerFs["link"]>)(rec(a), rec(b))),
    unlink: (p) => (o.fail === "unlink" ? Promise.reject(err("EIO")) : (nodeBrokerFs.unlink as NonNullable<BrokerFs["unlink"]>)(rec(p))),
  };
  return { fs, paths };
}

test("a replace and a create through the anchor: content, the replaced file's mode kept, a new file private, no temporary left", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/a.sh"), "old");
  chmodSync(join(w.wt, "d/a.sh"), 0o755);
  const r = await replaceAnchored(w.deps(), "wt1", "d/a.sh", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  assert.equal(r.digest, dg("new"));
  assert.equal(readFileSync(join(w.wt, "d/a.sh"), "utf8"), "new");
  assert.equal(statSync(join(w.wt, "d/a.sh")).mode & 0o777, 0o755);
  await replaceAnchored(w.deps(), "wt1", "top.txt", Buffer.from("t"), { base: ABSENT, maxBytes: 1024 });
  assert.equal(statSync(join(w.wt, "top.txt")).mode & 0o777, 0o600);
  assert.deepEqual([temps(w.wt), temps(join(w.wt, "d"))], [[], []]);
});

test("every path is the registered root or one name under a /proc/self/fd handle: no absolute path, no slash, no dot-dot", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d/e"), { recursive: true });
  writeFileSync(join(w.wt, "d/e/a.txt"), "old");
  const t = traced();
  await replaceAnchored(w.deps(t.fs), "wt1", "d/e/a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  await replaceAnchored(w.deps(t.fs), "wt1", "d/e/b.txt", Buffer.from("b"), { base: ABSENT, maxBytes: 1024 });
  assert.ok(t.paths.length > 10);
  for (const p of t.paths) {
    if (p === w.wt) continue;
    const m = /^\/proc\/self\/fd\/\d+(?:\/([^/]+))?$/.exec(p);
    assert.ok(m !== null && m[1] !== "..", p);
  }
});

test("the base is compared through the parent handle: a stale base or a vanished file refuses, unchanged, no temporary", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "a.txt", Buffer.from("new"), { base: dg("other"), maxBytes: 1024 })), "stale");
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "a.txt", Buffer.from("new"), { base: ABSENT, maxBytes: 1024 })), "stale");
  // Changed after the temporary file is written: the check runs after it, before the rename.
  const t = traced({ onWrite: () => writeFileSync(join(w.wt, "a.txt"), "theirs") });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "stale");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "theirs");
  assert.deepEqual(temps(w.wt), []);
});

test("a failure before the rename refuses with no temporary left; a missing sync refuses; a failed removal is temp-left", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  for (const failTemp of ["write", "sync"] as const) {
    assert.notEqual(await reason(replaceAnchored(w.deps(traced({ failTemp }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written");
    assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old");
    assert.deepEqual(temps(w.wt), [], failTemp);
  }
  assert.equal(await reason(replaceAnchored(w.deps(traced({ noSync: true }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "fs-error");
  assert.deepEqual(temps(w.wt), []);
  assert.equal(await reason(replaceAnchored(w.deps(traced({ failTemp: "sync", fail: "unlink" }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "temp-left");
  assert.equal(temps(w.wt).length, 1, "the leftover is real and was reported");
});

test("the rename, the link or the directory sync failing is possibly-written", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/a.txt"), "old");
  writeFileSync(join(w.wt, "a.txt"), "old");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "rename" }).fs), "wt1", "d/a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "link" }).fs), "wt1", "d/n.txt", Buffer.from("new"), { base: ABSENT, maxBytes: 1024 })), "possibly-written");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "syncDir" }).fs), "wt1", "d/a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written");
  assert.equal(readFileSync(join(w.wt, "d/a.txt"), "utf8"), "new", "the rename happened; only its durability is unknown");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "syncDir" }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written", "at the root, through the anchor");
});

test("temporary names collide at most a bounded number of times", { skip }, async () => {
  const w = arena();
  assert.equal(TEMP_NAME_TRIES, 4, "the bound is pinned, not read from the code under test");
  await replaceAnchored(w.deps(traced({ collide: 3 }).fs), "wt1", "a.txt", Buffer.from("x"), { base: ABSENT, maxBytes: 1024 });
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "x");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ collide: 4 }).fs), "wt1", "b.txt", Buffer.from("x"), { base: ABSENT, maxBytes: 1024 })), "exists");
});

test("a link at the name is refused, never written through; a parent swapped during the write gets the bytes in the walked directory", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "real.txt"), "old");
  symlinkSync("real.txt", join(w.wt, "ln"));
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "ln", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "symlink-escape");
  assert.equal(readFileSync(join(w.wt, "real.txt"), "utf8"), "old");
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/a.txt"), "old");
  const t = traced({ onWrite: () => (renameSync(join(w.wt, "d"), join(w.wt, "d.aside")), mkdirSync(join(w.wt, "d")), writeFileSync(join(w.wt, "d/a.txt"), "decoy")) });
  await replaceAnchored(w.deps(t.fs), "wt1", "d/a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  assert.equal(readFileSync(join(w.wt, "d.aside/a.txt"), "utf8"), "new", "capability traversal: the walked directory, wherever it is now");
  assert.equal(readFileSync(join(w.wt, "d/a.txt"), "utf8"), "decoy", "the directory now at the path is never written");
});

test("no anchor, another platform, a closed owner and a Git directory are refused", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  assert.equal(await reason(replaceAnchored({ registry: w.registry, fs: nodeBrokerFs }, "wt1", "a.txt", Buffer.from("x"), { base: dg("old"), maxBytes: 1024 })), "invalid-call");
  assert.equal(await reason(replaceAnchored({ ...w.deps(), platform: "darwin" }, "wt1", "a.txt", Buffer.from("x"), { base: dg("old"), maxBytes: 1024 })), "anchor-unsupported");
  mkdirSync(join(w.wt, "sub/.git"), { recursive: true });
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "sub/.git/config", Buffer.from("x"), { base: ABSENT, maxBytes: 1024 })), "protected-path");
  w.anchor.closed = true;
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "a.txt", Buffer.from("x"), { base: dg("old"), maxBytes: 1024 })), "anchor-closed");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old");
});

test("nothing but the broker itself imports the anchored replace (it is DC-4's core primitive)", () => {
  const root = new URL("../../../../", import.meta.url).pathname;
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const n of readdirSync(dir)) {
      if (n === "node_modules" || n === "dist" || n.startsWith(".")) continue;
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|mts|mjs|js)$/.test(n) && readFileSync(p, "utf8").includes("replaceAnchored")) hits.push(p.slice(root.length));
    }
  };
  walk(join(root, "packages"));
  assert.deepEqual(hits.sort(), ["packages/broker/src/contain-anchored-write.ts", "packages/broker/src/index.ts", "packages/broker/test/anchored-write.test.ts"]);
});
