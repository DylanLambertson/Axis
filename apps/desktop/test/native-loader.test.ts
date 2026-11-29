// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P4: the native terminal loader (pty/native-loader.ts) against staged fixture trees, with an injected require (the real
// native load is the conformance suite's, P5), and the pty entry's spawn choice (pty/pty-spawn.ts). Mutants:
// scripts/mutation/os-3p-load.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createNativeLoader, entryLoader, UNAVAILABLE, type NativeList, type NativeLoaderDeps } from "../pty/native-loader.js";
import { refusedSpawn, terminalSpawn } from "../pty/pty-spawn.js";

const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const FILES: Record<string, string> = {
  "package.json": '{"name":"node-pty","version":"1.1.0"}',
  "lib/index.js": "exports.spawn = () => 0;",
  "lib/utils.js": "// ours",
  "build/Release/pty.node": "native bytes",
};
const listOf = (files: Record<string, string> = FILES): NativeList => ({
  native: [{ path: "build/Release/pty.node", sha256: sha(files["build/Release/pty.node"] ?? "") }],
  runtime: Object.entries(files).filter(([p]) => p !== "build/Release/pty.node").map(([path, s]) => ({ path, sha256: sha(s) })),
});
const UID = process.getuid?.() ?? 0;
// Planted files and directories get no group or other write bit from the umask (each case must be refused for ITS reason).
process.umask(0o022);

function tree(t: { after(fn: () => void): void }, plant?: (root: string, base: string) => void): { root: string; base: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "axis-loader-")));
  t.after(() => {
    chmodAll(base);
    rmSync(base, { recursive: true, force: true });
  });
  const root = join(base, "native", "node-pty");
  for (const [p, s] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, p)), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, p), s, { mode: 0o644 });
  }
  for (const d of ["", "lib", "build", "build/Release"]) chmodSync(join(root, d), 0o700);
  plant?.(root, base);
  return { root, base };
}
function chmodAll(dir: string): void {
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* gone */
  }
}

interface Rig {
  load(): unknown;
  required: Array<[string, string]>;
  lines: string[];
}
function rig(root: string, over: Partial<NativeLoaderDeps> & { mod?: unknown; throws?: boolean } = {}): Rig {
  const required: Array<[string, string]> = [];
  const lines: string[] = [];
  const loader = createNativeLoader({
    list: listOf(),
    root,
    platform: "linux",
    arch: "x64",
    uid: UID,
    requireFrom: (pj) => (id) => {
      required.push([pj, id]);
      if (over.throws === true) throw new Error("ABI mismatch: /secret/path/pty.node");
      return over.mod ?? { spawn: () => "spawned" };
    },
    stderr: (l) => lines.push(l),
    ...over,
  });
  return { load: () => loader.load(), required, lines };
}

/** Refused with the one closed message, one stderr line, nothing required, and cached: a second load is refused at once. */
function refusedAndCached(r: Rig, what: string): void {
  for (let i = 0; i < 2; i++) assert.throws(() => r.load(), (e: unknown) => e instanceof Error && e.message === UNAVAILABLE, `${what} (load ${i + 1})`);
  assert.deepEqual(r.lines, [UNAVAILABLE], `${what}: one closed line, once`);
  assert.deepEqual(r.required, [], `${what}: nothing loaded`);
}

test("a verified tree: the package is required by its absolute package.json and ./lib/index.js, once, and its spawn returned", (t) => {
  const { root } = tree(t);
  const r = rig(root);
  const spawn = r.load() as () => string;
  assert.equal(spawn(), "spawned");
  assert.equal(r.load(), spawn, "cached");
  assert.deepEqual(r.required, [[join(root, "package.json"), "./lib/index.js"]], "never a bare node-pty, once");
  assert.deepEqual(r.lines, []);
});

test("the platform and the bundled list: only linux-x64, exactly the table's one native path, well-formed, else refused", (t) => {
  const { root } = tree(t);
  const l = listOf();
  for (const [what, over] of [
    ["darwin", { platform: "darwin", arch: "arm64" }],
    ["win32", { platform: "win32" }],
    ["linux-arm64", { arch: "arm64" }],
    ["an empty list", { list: { native: [], runtime: [] } }],
    ["another native path", { list: { ...l, native: [{ path: "build/Debug/pty.node", sha256: l.native[0]!.sha256 }] } }],
    ["two native entries", { list: { ...l, native: [...l.native, ...l.native] } }],
    ["no runtime files", { list: { ...l, runtime: [] } }],
    ["a hash that is not hex", { list: { ...l, runtime: [...l.runtime.slice(1), { path: "package.json", sha256: "X".repeat(64) }] } }],
    ["a duplicate path", { list: { ...l, runtime: [...l.runtime, l.runtime[0]!] } }],
    ["a path out of the tree", { list: { ...l, runtime: [...l.runtime, { path: "../x", sha256: sha("") }] } }],
  ] as Array<[string, Partial<NativeLoaderDeps>]>) refusedAndCached(rig(root, over), what);
});

test("a list that matches its own tree but breaks the list's rules: refused by the list check alone", (t) => {
  const l = listOf();
  const n = l.native[0]!;
  // The tree holds exactly what each bad list names, so only the list's own rule can refuse it.
  const debug = tree(t, (r) => { rmSync(join(r, "build/Release"), { recursive: true }); mkdirSync(join(r, "build/Debug"), { mode: 0o700 }); writeFileSync(join(r, "build/Debug/pty.node"), FILES["build/Release/pty.node"]!); });
  refusedAndCached(rig(debug.root, { list: { ...l, native: [{ path: "build/Debug/pty.node", sha256: n.sha256 }] } }), "another native path, present in the tree");
  const two = tree(t, (r) => { mkdirSync(join(r, "build/Debug"), { mode: 0o700 }); writeFileSync(join(r, "build/Debug/pty.node"), FILES["build/Release/pty.node"]!); });
  refusedAndCached(rig(two.root, { list: { ...l, native: [n, { path: "build/Debug/pty.node", sha256: n.sha256 }] } }), "two native entries, both present");
  const bare = tree(t, (r) => { for (const p of ["package.json", "lib/index.js", "lib/utils.js"]) rmSync(join(r, p)); rmSync(join(r, "lib"), { recursive: true }); });
  refusedAndCached(rig(bare.root, { list: { native: [n], runtime: [] } }), "no runtime files, and none in the tree");
  const spaced = tree(t, (r) => writeFileSync(join(r, "lib/a b.js"), "x"));
  refusedAndCached(rig(spaced.root, { list: { ...l, runtime: [...l.runtime, { path: "lib/a b.js", sha256: sha("x") }] } }), "a listed name outside the safe shape, present in the tree");
});

test("the root: absolute, its own realpath, owned by this uid, not writable by group or other", (t) => {
  const { root, base } = tree(t);
  refusedAndCached(rig("native/node-pty"), "a relative root");
  for (const odd of [`${root}/`, `${base}/native/../native/node-pty`, `${base}//native/node-pty`]) refusedAndCached(rig(odd), `a root not in its canonical form: ${odd}`);
  // A root inside an asar archive (directories named like one here, which plain fs reads as usual): any path part ending in
  // .asar refuses, the root's own name included; an .asar.unpacked directory is plain files and loads.
  const copyTo = (dir: string): string => {
    mkdirSync(dirname(join(base, dir)), { recursive: true, mode: 0o700 });
    cpSync(root, join(base, dir), { recursive: true });
    return join(base, dir);
  };
  assert.equal(typeof rig(copyTo("u/foo.asar.unpacked/native/node-pty")).load(), "function", "an .asar.unpacked path loads");
  for (const dir of ["app.asar/native/node-pty", "a.asar/x/native/node-pty", "v/x.asar"]) refusedAndCached(rig(copyTo(dir)), `a root inside an archive: ${dir}`);
  // An ancestor owned by another (non-root) user refuses: the owner is injected through lstat.
  const asOwner = (path: string, owner: number) => (p: string): Stats => {
    const st = lstatSync(p);
    return p === path ? (new Proxy(st, { get: (o, k) => (k === "uid" ? owner : Reflect.get(o, k, o)) }) as Stats) : st;
  };
  assert.equal(typeof rig(root, { lstat: asOwner(join(base, "native"), UID) }).load(), "function", "the injected lstat alone loads");
  assert.equal(typeof rig(root, { lstat: asOwner(join(base, "native"), 0) }).load(), "function", "a root-owned ancestor loads");
  refusedAndCached(rig(root, { lstat: asOwner(join(base, "native"), UID + 4242) }), "an ancestor owned by another user");

  symlinkSync(root, join(base, "linked"));
  refusedAndCached(rig(join(base, "linked")), "a symlinked root");
  symlinkSync(join(base, "native"), join(base, "via"));
  refusedAndCached(rig(join(base, "via", "node-pty")), "a root under a symlinked ancestor (only its realpath shows it)");
  refusedAndCached(rig(root, { uid: UID + 1000 }), "another owner");
  // A tree directly under a root-owned sticky directory (like /tmp): the chain above it passes for any uid, so only the tree's own
  // owner check can refuse another owner.
  const tmp = tmpdir();
  const t0 = statSync(tmp);
  if (t0.uid === 0 && (t0.mode & 0o1000) !== 0 && realpathSync(tmp) === tmp && statSync("/").uid === 0) {
    const direct = mkdtempSync(join(tmp, "axis-loader-direct-"));
    t.after(() => rmSync(direct, { recursive: true, force: true }));
    for (const [p, s] of Object.entries(FILES)) {
      mkdirSync(dirname(join(direct, p)), { recursive: true, mode: 0o700 });
      writeFileSync(join(direct, p), s, { mode: 0o644 });
    }
    chmodSync(direct, 0o700);
    assert.equal(typeof rig(direct).load(), "function", "the direct tree loads for its owner");
    refusedAndCached(rig(direct, { uid: UID + 1000 }), "another owner of the tree alone");
  }
  chmodSync(root, 0o720);
  refusedAndCached(rig(root), "a group-writable root");
  chmodSync(root, 0o700);
  // The chain above the root: a group- or other-writable ancestor refuses unless it is sticky; another owner refuses.
  chmodSync(join(base, "native"), 0o770);
  refusedAndCached(rig(root), "a group-writable parent");
  chmodSync(join(base, "native"), 0o707);
  refusedAndCached(rig(root), "an other-writable parent");
  chmodSync(join(base, "native"), 0o1777);
  const sticky = rig(root);
  assert.equal(typeof sticky.load(), "function", "a sticky world-writable parent, like /tmp, is accepted");
  chmodSync(join(base, "native"), 0o700);
  chmodSync(base, 0o770);
  refusedAndCached(rig(root), "a group-writable grandparent");
  chmodSync(base, 0o700);
  chmodSync(root, 0o702);
  refusedAndCached(rig(root), "an other-writable root");
});

test("any entry beyond the listed files and their directories refuses: every extra candidate, under any name or case", (t) => {
  for (const [what, plant] of [
    ["build/Debug/pty.node", (r: string) => { mkdirSync(join(r, "build/Debug"), { mode: 0o700 }); writeFileSync(join(r, "build/Debug/pty.node"), "x"); }],
    ["a prebuild", (r: string) => { mkdirSync(join(r, "prebuilds/linux-x64"), { recursive: true, mode: 0o700 }); writeFileSync(join(r, "prebuilds/linux-x64/pty.node"), "x"); }],
    ["an uppercase PTY.NODE beside the approved one", (r: string) => writeFileSync(join(r, "build/Release/PTY.NODE"), "x")],
    ["an empty extra directory", (r: string) => mkdirSync(join(r, "build/Debug"), { mode: 0o700 })],
    ["an unlisted lib/evil.js", (r: string) => writeFileSync(join(r, "lib/evil.js"), "x")],
    ["upstream's spawn-helper", (r: string) => writeFileSync(join(r, "build/Release/spawn-helper"), "x")],
    ["a listed file missing", (r: string) => rmSync(join(r, "lib/utils.js"))],
  ] as Array<[string, (r: string) => void]>) {
    const { root } = tree(t, plant);
    refusedAndCached(rig(root), what);
  }
});

test("links, other owners' modes, hard links and unreadable files refuse; a mismatched hash refuses", (t) => {
  for (const [what, plant] of [
    ["a symlinked file", (r: string, b: string) => { writeFileSync(join(b, "real.js"), FILES["lib/index.js"]!); rmSync(join(r, "lib/index.js")); symlinkSync(join(b, "real.js"), join(r, "lib/index.js")); }],
    ["a symlinked middle directory", (r: string, b: string) => { mkdirSync(join(b, "elsewhere/Release"), { recursive: true, mode: 0o700 }); writeFileSync(join(b, "elsewhere/Release/pty.node"), FILES["build/Release/pty.node"]!); rmSync(join(r, "build"), { recursive: true }); symlinkSync(join(b, "elsewhere"), join(r, "build")); }],
    ["an other-writable file", (r: string) => chmodSync(join(r, "lib/index.js"), 0o646)],
    ["a group-writable directory", (r: string) => chmodSync(join(r, "lib"), 0o770)],
    ["a sticky group-writable directory inside the tree (sticky is accepted above the root only)", (r: string) => chmodSync(join(r, "lib"), 0o1770)],
    ["a hard link to a file outside", (r: string, b: string) => linkSync(join(r, "lib/index.js"), join(b, "outside.js"))],
    ["an unreadable file (EACCES)", (r: string) => chmodSync(join(r, "lib/index.js"), 0o000)],
    ["a changed native file", (r: string) => writeFileSync(join(r, "build/Release/pty.node"), "other native bytes")],
    ["upstream's utils.js in place of ours", (r: string) => writeFileSync(join(r, "lib/utils.js"), "function loadNativeModule(name) { /* search */ }")],
  ] as Array<[string, (r: string, b: string) => void]>) {
    const { root } = tree(t, plant);
    refusedAndCached(rig(root), what);
  }
  // A listed file over 64 MiB refuses even with the matching hash (a sparse file: no real bytes written).
  const big = Buffer.alloc(64 * 1024 * 1024 + 1);
  const huge = tree(t, (r) => {
    writeFileSync(join(r, "lib/utils.js"), "");
    truncateSync(join(r, "lib/utils.js"), big.length);
  });
  const l = listOf();
  refusedAndCached(rig(huge.root, { list: { ...l, runtime: l.runtime.map((f) => (f.path === "lib/utils.js" ? { path: f.path, sha256: sha(big) } : f)) } }), "a file over 64 MiB");
  // An empty listed file refuses even with the matching hash.
  const { root } = tree(t, (r) => writeFileSync(join(r, "lib/utils.js"), ""));
  refusedAndCached(rig(root, { list: listOf({ ...FILES, "lib/utils.js": "" }) }), "an empty file");
});

test("a require that throws, or a package without spawn: refused, cached, the same closed message, no detail anywhere", (t) => {
  const { root } = tree(t);
  const r = rig(root, { throws: true });
  assert.throws(() => r.load(), (e: unknown) => e instanceof Error && e.message === UNAVAILABLE && !e.message.includes("secret"));
  assert.throws(() => r.load(), (e: unknown) => e instanceof Error && e.message === UNAVAILABLE);
  assert.equal(r.required.length, 1, "no retry after a cached failure");
  assert.deepEqual(r.lines, [UNAVAILABLE]);
  const m = rig(root, { mod: { spawn: "not a function" } });
  assert.throws(() => m.load(), (e: unknown) => e instanceof Error && e.message === UNAVAILABLE);
  assert.throws(() => m.load(), (e: unknown) => e instanceof Error && e.message === UNAVAILABLE);
  assert.equal(m.required.length, 1);
});

test("the entry's spawn: off is exactly today's refusal and never builds the loader; on builds one loader and asks it per spawn", () => {
  let made = 0;
  const off = terminalSpawn(false, () => {
    made++;
    return { load: () => assert.fail("never") };
  });
  assert.equal(off, refusedSpawn, "the same function as before the loader existed");
  assert.throws(() => off({ argv: ["/bin/sh"], cwd: "/", env: {}, cols: 80, rows: 24 } as never), /^Error: no terminal backend$/);
  assert.equal(made, 0, "the loader is never built");
  let loads = 0;
  const on = terminalSpawn(true, () => {
    made++;
    return { load: () => { loads++; throw new Error(UNAVAILABLE); } };
  }, "linux");
  const req = { argv: ["/bin/sh"], cwd: "/", env: {}, cols: 80, rows: 24 } as never;
  assert.throws(() => on(req), (e: unknown) => e instanceof Error && e.message === UNAVAILABLE);
  assert.throws(() => on(req), (e: unknown) => e instanceof Error && e.message === UNAVAILABLE);
  assert.deepEqual([made, loads], [1, 2], "one loader; each spawn asks it (the loader caches its own failure)");
  const win = terminalSpawn(true, () => ({ load: () => assert.fail("never on win32") }), "win32");
  assert.throws(() => win(req), /unsupported platform/);
});

test("the entry's loader: the staged copy beside the entry's own file, required through the real createRequire", (t) => {
  if (`${process.platform}-${process.arch}` !== "linux-x64") return t.skip("the table's one platform");
  const { root, base } = tree(t);
  const lines: string[] = [];
  const log = (l: string): void => void lines.push(l);
  const spawn = entryLoader(listOf(), base, log).load() as unknown as () => number;
  assert.equal(spawn(), 0, "the fixture package's own spawn, through the real require");
  assert.deepEqual(lines, []);
  assert.throws(() => entryLoader(listOf(), join(base, "elsewhere"), log).load(), (e: unknown) => e instanceof Error && e.message === UNAVAILABLE);
  assert.deepEqual(lines, [UNAVAILABLE]);
  void root;
});
