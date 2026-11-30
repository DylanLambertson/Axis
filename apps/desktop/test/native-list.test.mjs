// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P4: our lib/utils.js (native/node-pty-utils.js: one path, no search, no fallback), its staging in place of upstream's,
// the approved list bundled into the pty entry (nativeList), and the promoted hashes kept in step with their attestations
// (attestationGaps). Mutants: scripts/mutation/os-3p-load.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NativeInputError, REPLACED, attestationGaps, nativeList, readManifest, sha256, stageNative } from "../scripts/native-stage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..", "..", "..");
const MANIFEST = join(here, "..", "native", "node-pty.manifest.json");
const OURS = join(here, "..", "native", "node-pty-utils.js");
const PKG = join(REPO, "node_modules", "node-pty");
const refused = (re) => (e) => e instanceof NativeInputError && re.test(e.message);
const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), "axis-native-list-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

/** Our utils.js in a package tree, required with `.node` loads recorded (no real native code runs). */
function withUtils(t, files, fn, platform = "linux", arch = "x64") {
  const root = join(tmp(t), "node-pty");
  mkdirSync(join(root, "lib"), { recursive: true });
  cpSync(OURS, join(root, "lib", "utils.js"));
  for (const f of files) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), "x");
  }
  const loads = [];
  const saved = Module._extensions[".node"];
  const p = Object.getOwnPropertyDescriptor(process, "platform");
  const a = Object.getOwnPropertyDescriptor(process, "arch");
  Module._extensions[".node"] = (m, filename) => {
    loads.push(filename);
    m.exports = { loaded: filename };
  };
  Object.defineProperty(process, "platform", { value: platform });
  Object.defineProperty(process, "arch", { value: arch });
  try {
    return fn(createRequire(join(root, "package.json"))("./lib/utils.js"), loads, root);
  } finally {
    Module._extensions[".node"] = saved;
    Object.defineProperty(process, "platform", p);
    Object.defineProperty(process, "arch", a);
  }
}

test("our utils.js loads exactly build/Release/pty.node on linux-x64, with upstream's return shape, and never searches", (t) => {
  withUtils(t, ["build/Release/pty.node", "build/Debug/pty.node", "prebuilds/linux-x64/pty.node"], (u, loads, root) => {
    const r = u.loadNativeModule("pty");
    assert.equal(r.dir, "../build/Release/");
    assert.deepEqual(loads, [join(root, "build", "Release", "pty.node")], "one load, the approved path");
    assert.deepEqual(r.module, { loaded: join(root, "build", "Release", "pty.node") });
    assert.deepEqual(u.assign({ a: 1 }, { b: 2 }, { a: 3 }), { a: 3, b: 2 }, "upstream's assign");
  });
  // No fallback: without the approved file, the Debug build and the prebuild are never tried.
  withUtils(t, ["build/Debug/pty.node", "prebuilds/linux-x64/pty.node"], (u, loads) => {
    assert.throws(() => u.loadNativeModule("pty"), /Cannot find module/);
    assert.deepEqual(loads, []);
  });
});

test("every other name (the Windows callers' conpty, conpty_console_list, winpty) and every other platform: one closed refusal", (t) => {
  for (const name of ["conpty", "conpty_console_list", "winpty", "pty.node", "../pty", "__proto__"]) {
    withUtils(t, ["build/Release/pty.node"], (u, loads) => {
      assert.throws(() => u.loadNativeModule(name), /^Error: native module refused$/, name);
      assert.deepEqual(loads, [], name);
    });
  }
  // An inherited key never counts as a table entry (a polluted prototype cannot add a platform).
  Object.prototype["darwin-arm64"] = "build/Release";
  try {
    withUtils(t, ["build/Release/pty.node"], (u, loads) => {
      assert.throws(() => u.loadNativeModule("pty"), /^Error: native module refused$/, "an inherited darwin-arm64");
      assert.deepEqual(loads, []);
    }, "darwin", "arm64");
  } finally {
    delete Object.prototype["darwin-arm64"];
  }
  for (const [platform, arch] of [["win32", "x64"], ["darwin", "arm64"], ["darwin", "x64"], ["linux", "arm64"], ["linux", "toString"]]) {
    withUtils(t, ["build/Release/pty.node", `prebuilds/${platform}-${arch}/pty.node`], (u, loads) => {
      assert.throws(() => u.loadNativeModule("pty"), /^Error: native module refused$/, `${platform}-${arch}`);
      assert.deepEqual(loads, []);
    }, platform, arch);
  }
});

test("staging puts OUR utils.js in place of upstream's, and refuses a changed upstream copy or a changed replacement", (t) => {
  const m = readManifest(MANIFEST);
  const entry = m.runtimeFiles.find((f) => f.path === "lib/utils.js");
  assert.deepEqual([entry.replacedBy, entry.sha256, entry.upstreamSha256], [REPLACED.replacedBy, sha256(readFileSync(OURS)), sha256(readFileSync(join(PKG, "lib", "utils.js")))]);
  const out = join(tmp(t), "staged");
  stageNative({ manifest: m, pkgDir: PKG, outDir: out, platform: "darwin", arch: "arm64" });
  assert.deepEqual(readFileSync(join(out, "lib", "utils.js")), readFileSync(OURS), "ours, byte for byte");
  // Upstream's copy changed (a new package under the same pin): refused, though ours is untouched.
  const pkg = join(tmp(t), "pkg");
  cpSync(PKG, pkg, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(pkg, "lib", "utils.js"), "changed");
  assert.throws(() => stageNative({ manifest: m, pkgDir: pkg, outDir: join(tmp(t), "o"), platform: "darwin", arch: "arm64" }), refused(/lib\/utils.js does not match its sha256 \(upstream\)/));
  // Our replacement changed without its hash: refused.
  const repo = tmp(t);
  mkdirSync(join(repo, "apps", "desktop", "native"), { recursive: true });
  writeFileSync(join(repo, REPLACED.replacedBy), "changed");
  assert.throws(() => stageNative({ manifest: m, pkgDir: PKG, outDir: join(tmp(t), "o"), platform: "darwin", arch: "arm64", repoRoot: repo }), refused(/does not match its sha256 \(replacement\)/));
  // The manifest may replace exactly lib/utils.js, by exactly our file.
  for (const [what, edit] of [
    ["another file replaced", (x) => Object.assign(x.runtimeFiles.find((f) => f.path === "lib/index.js"), { replacedBy: REPLACED.replacedBy, upstreamSha256: "0".repeat(64) })],
    ["another replacement", (x) => (x.runtimeFiles.find((f) => f.path === "lib/utils.js").replacedBy = "lib/utils.js")],
    ["no upstream hash", (x) => delete x.runtimeFiles.find((f) => f.path === "lib/utils.js").upstreamSha256],
  ]) {
    const raw = JSON.parse(readFileSync(MANIFEST, "utf8"));
    edit(raw);
    const p = join(tmp(t), "m.json");
    writeFileSync(p, JSON.stringify(raw));
    assert.throws(() => readManifest(p), refused(/replaced runtime file/), what);
  }
});

test("the bundled list: exactly one promoted entry at the table's path gives the list; anything else gives an EMPTY list", () => {
  const m = readManifest(MANIFEST);
  const h = "e".repeat(64);
  const runtime = m.runtimeFiles.map((f) => ({ path: f.path, sha256: f.sha256 }));
  const at = (v) => nativeList({ ...m, native: { ...m.native, "linux-x64": v } }, "linux-x64");
  assert.deepEqual(at([{ path: "build/Release/pty.node", sha256: h }]), { native: [{ path: "build/Release/pty.node", sha256: h }], runtime });
  const EMPTY = { native: [], runtime: [] };
  assert.deepEqual(at("unpromoted"), EMPTY, "unpromoted");
  const promoted = m.native["linux-x64"];
  assert.ok(Array.isArray(promoted) && promoted.length === 1, "the committed manifest has linux-x64 promoted");
  assert.deepEqual(nativeList(m, "linux-x64"), { native: [{ path: "build/Release/pty.node", sha256: promoted[0].sha256 }], runtime }, "the committed manifest's list");
  for (const [what, v] of [
    ["another path", [{ path: "build/Debug/pty.node", sha256: h }]],
    ["two entries", [{ path: "build/Release/pty.node", sha256: h }, { path: "build/Release/pty.node", sha256: h }]],
    ["no entry", []],
    ["a short hash", [{ path: "build/Release/pty.node", sha256: "e".repeat(63) }]],
    ["an extra field", [{ path: "build/Release/pty.node", sha256: h, executable: true }]],
  ]) assert.deepEqual(at(v), EMPTY, what);
  for (const key of ["darwin-arm64", "darwin-x64", "win32-x64", "linux-arm64", "__proto__", "toString"]) assert.deepEqual(nativeList(m, key), EMPTY, key);
  // A platform outside the table gives nothing even with one entry at the Linux path.
  assert.deepEqual(nativeList({ ...m, native: { ...m.native, "darwin-arm64": [{ path: "build/Release/pty.node", sha256: h }] } }, "darwin-arm64"), EMPTY, "darwin with a Linux-shaped entry");
});

test("every promoted Linux hash has its committed attestation (the record and the manifest kept in step)", (t) => {
  const m = readManifest(MANIFEST);
  const real = join(here, "..", "native", "attestations");
  // linux-x64 is promoted: its one hash must have its committed attestation, matching it.
  assert.equal(Array.isArray(m.native["linux-x64"]), true, "not vacuous");
  assert.deepEqual(attestationGaps(m, real), [], "the repository's own manifest and attestations");
  const h = "e".repeat(64);
  const promoted = { ...m, native: { ...m.native, "linux-x64": [{ path: "build/Release/pty.node", sha256: h }] } };
  const dir = tmp(t);
  assert.deepEqual(attestationGaps(promoted, dir), [`linux-x64: no attestation for ${h}`]);
  const good = { kind: "axis.native-build/1", platform: "linux-x64", file: "build/Release/pty.node", sha256: h };
  for (const [field, value] of [["sha256", "0".repeat(64)], ["kind", "other"], ["platform", "darwin-arm64"], ["file", "build/Debug/pty.node"]]) {
    writeFileSync(join(dir, `linux-x64-${h}.json`), JSON.stringify({ ...good, [field]: value }));
    assert.deepEqual(attestationGaps(promoted, dir), [`linux-x64: the attestation does not match ${h}`], `another ${field}`);
  }
  writeFileSync(join(dir, `linux-x64-${h}.json`), JSON.stringify({ kind: "axis.native-build/1", platform: "linux-x64", file: "build/Release/pty.node", sha256: h }));
  assert.deepEqual(attestationGaps(promoted, dir), []);
});
