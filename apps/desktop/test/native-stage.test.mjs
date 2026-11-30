// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P1: the native terminal backend's pinned inputs and staging rule (scripts/native-stage.mjs), against the REAL installed
// node-pty 1.1.0 and the committed manifest. The install canary is Linux-only (vacuous on macOS, where prebuild.js exits 0). Mutants (scripts/mutation/os-3p-stage.mjs): a wrong lock integrity or version
// accepted; another node-gyp, or a changed one, accepted; a wrong headers hash accepted; one changed byte of a native file
// staged; an unlisted native file staged; an unsupported or unpromoted platform staged; the helper's execute bit dropped; an
// existing output directory reused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { NativeInputError, readManifest, sha256, stageNative, verifyBuilder, verifyHeaders, verifyPackage } from "../scripts/native-stage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..", "..", "..");
const MANIFEST = join(here, "..", "native", "node-pty.manifest.json");
const PKG = join(REPO, "node_modules", "node-pty");
const lock = () => JSON.parse(readFileSync(join(REPO, "package-lock.json"), "utf8"));
const refused = (re) => (e) => e instanceof NativeInputError && re.test(e.message);
const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), "axis-native-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));

test("the manifest pins node-pty 1.1.0 as the lock does, and the installed package is that version", () => {
  const m = readManifest(MANIFEST);
  assert.equal(m.package.version, "1.1.0");
  verifyPackage({ manifest: m, lock: lock(), pkgDir: PKG });
  const bad = lock();
  bad.packages["node_modules/node-pty"].integrity = bad.packages["node_modules/node-pty"].integrity.replace(/^sha512-./, "sha512-A");
  assert.throws(() => verifyPackage({ manifest: m, lock: bad, pkgDir: PKG }), refused(/integrity/), "a changed integrity");
  const older = lock();
  older.packages["node_modules/node-pty"].version = "1.0.0";
  assert.throws(() => verifyPackage({ manifest: m, lock: older, pkgDir: PKG }), refused(/version/), "another version");
  const none = lock();
  delete none.packages["node_modules/node-pty"];
  assert.throws(() => verifyPackage({ manifest: m, lock: none, pkgDir: PKG }), refused(/exactly one node-pty/));
  const nested = lock();
  nested.packages["apps/desktop/node_modules/node-pty"] = nested.packages["node_modules/node-pty"];
  assert.throws(() => verifyPackage({ manifest: m, lock: nested, pkgDir: PKG }), refused(/exactly one node-pty/), "a second node-pty anywhere in the lock");
  const addon = lock();
  addon.packages["node_modules/node-addon-api"].version = "7.1.0";
  assert.throws(() => verifyPackage({ manifest: m, lock: addon, pkgDir: PKG }), refused(/node-addon-api/), "node-addon-api is pinned too (it is compiled into the build)");
  for (const [what, edit, re] of [
    ["an npm alias", (l) => (l.packages["node_modules/node-pty"].name = "not-node-pty"), /alias/],
    ["another source", (l) => (l.packages["node_modules/node-pty"].resolved = "https://example.invalid/node-pty-1.1.0.tgz"), /source/],
    ["an extra dependency", (l) => (l.packages["node_modules/node-pty"].dependencies = { "node-addon-api": "^7.1.0", evil: "1.0.0" }), /dependencies/],
    ["a nested package", (l) => (l.packages["node_modules/node-pty/node_modules/node-addon-api"] = l.packages["node_modules/node-addon-api"]), /exactly one node-addon-api|nested/],
    ["a second node-addon-api under another package", (l) => (l.packages["node_modules/other/node_modules/node-addon-api"] = l.packages["node_modules/node-addon-api"]), /exactly one node-addon-api/],
    ["node-addon-api from elsewhere", (l) => (l.packages["node_modules/node-addon-api"].resolved = "https://example.invalid/a.tgz"), /node-addon-api/],
  ]) {
    const x = lock();
    edit(x);
    assert.throws(() => verifyPackage({ manifest: m, lock: x, pkgDir: PKG }), refused(re), what);
  }
  // The integrity literal is pinned here as the headers' is (it is the note's).
  assert.equal(m.package.integrity, "sha512-20JqtutY6JPXTUnL0ij1uad7Qe1baT46lyolh2sSENDd4sTzKZ4nmAFkeAARDKwmlLjPx6XKRlwRUxwjOy+lUg==");
  // The app depends on it with an EXACT pin.
  assert.equal(JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).dependencies["node-pty"], "1.1.0");
});

test("the install scripts never ran: no build directory; .npmrc ignores scripts; every install of this repo in CI passes --ignore-scripts (canary)", () => {
  // node-pty's `install` is `node scripts/prebuild.js || node-gyp rebuild`: on Linux there is no prebuild, so the fallback
  // would compile into build/. Its absence is the proof that neither script ran in this checkout.
  assert.equal(lock().packages["node_modules/node-pty"].hasInstallScript, true, "the scripts exist (so this canary is not vacuous)");
  assert.equal(existsSync(join(PKG, "build")), false, "node-pty's install script ran (build/ exists)");
  // (A developer's plain `npm ci` on Linux would otherwise compile with an ambient toolchain and fetch headers unpinned.)
  // On macOS this canary is VACUOUS (prebuild.js exits 0 there and post-install leaves no trace): CI runs the desktop tests on
  // Linux only, and the .npmrc below keeps the scripts off everywhere.
  const npmrc = readFileSync(join(REPO, ".npmrc"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith(";"));
  assert.deepEqual(npmrc.filter((l) => /^ignore-scripts\s*=/.test(l)), ["ignore-scripts=true"], "exactly one ignore-scripts line, and it is true");
  // Any npm install form, flags anywhere before or after the verb; the flag must be a real token outside a comment.
  const INSTALL = /\bnpm\b(?:\s+-{1,2}[\w-]+(?:=\S+)?)*\s+(ci|cit|clean-install|install-clean|install-ci-test|install-test|it|install|i|add|rebuild|rb)\b/;
  const dir = join(REPO, ".github", "workflows");
  let installs = 0;
  const exceptions = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".yml"))) {
    const lines = readFileSync(join(dir, name), "utf8").split("\n");
    lines.forEach((raw, k) => {
      const l = raw.replace(/\s#.*$/, "");
      if (l.trim().startsWith("#") || l.trim().startsWith("- name:") || !INSTALL.test(l)) return;
      // The Code OSS upstream tree's own install (outside this repo; it builds that tree's native modules), named and counted.
      if (/cd "\$AXIS_CODE_OSS_VENDOR_DIR\/code-oss"/.test(lines[k - 1] ?? "")) return void exceptions.push(`${name}:${k + 1}`);
      installs++;
      assert.match(l, /(^|\s)--ignore-scripts(\s|$)/, `${name}:${k + 1}: an install without --ignore-scripts: ${raw.trim()}`);
      assert.doesNotMatch(l, /--ignore-scripts=(false|0)/, `${name}:${k + 1}: scripts turned back on`);
    });
  }
  assert.deepEqual(exceptions, ["overlay-tests.yml:129"], "exactly the named vendor-tree exception in the workflows");
  // The second named exception: code-oss-build.yml runs scripts/code-oss/build.sh, whose `npm ci` runs inside the vendor tree.
  const build = readFileSync(join(REPO, "scripts", "code-oss", "build.sh"), "utf8");
  assert.match(build, /\(cd "\$TREE_DIR" && "\$@"\)/, "build.sh runs its steps inside the vendor tree");
  assert.match(build, /step "npm ci" npm ci/, "build.sh's install is the vendor tree's own");
  assert.ok(installs >= 5, "the repo's installs were found");
});

test("the builder is the pinned toolchain's own node-gyp 12.4.0, byte for byte", (t) => {
  const m = readManifest(MANIFEST);
  const nodeRoot = dirname(dirname(process.execPath));
  verifyBuilder({ manifest: m, nodeRoot });
  const fake = tmp(t);
  const dir = join(fake, m.builder.path);
  cpSync(join(nodeRoot, m.builder.path, "package.json"), join(fake, "pj.json"));
  const pj = JSON.parse(readFileSync(join(fake, "pj.json"), "utf8"));
  for (const [what, body, re] of [
    ["another version", { ...pj, version: "12.3.0" }, /version/],
    ["a changed package.json", { ...pj, description: `${pj.description} ` }, /package.json hash/],
  ]) {
    rmSync(dir, { recursive: true, force: true });
    cpSync(join(nodeRoot, m.builder.path), dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(body, null, 2));
    assert.throws(() => verifyBuilder({ manifest: m, nodeRoot: fake }), refused(re), what);
  }
  assert.throws(() => verifyBuilder({ manifest: m, nodeRoot: join(fake, "nowhere") }), refused(/missing/));
  // The whole node-gyp tree and the node binary are pinned too (the CI toolchain is setup-node's, not the gate's).
  const tree = join(tmp(t), "node");
  cpSync(nodeRoot, tree, { recursive: true, verbatimSymlinks: true });
  verifyBuilder({ manifest: m, nodeRoot: tree });
  const lib = join(tree, m.builder.path, "lib", "node-gyp.js");
  writeFileSync(lib, `${readFileSync(lib, "utf8")}\n// changed`);
  assert.throws(() => verifyBuilder({ manifest: m, nodeRoot: tree }), refused(/tree hash/), "one changed node-gyp file");
  const bin = join(tmp(t), "node2");
  cpSync(nodeRoot, bin, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(bin, "bin", "node"), "#!/bin/sh\n");
  assert.throws(() => verifyBuilder({ manifest: m, nodeRoot: bin }), refused(/bin\/node hash/), "a swapped node binary");
});

test("a headers tarball is accepted only against the committed literal", () => {
  const m = readManifest(MANIFEST);
  assert.equal(m.headers.sha256, "34a9cbe0cb9851b657b676fef9ce3913d0bf9ff8fe29a84f405ad3836e612493");
  assert.throws(() => verifyHeaders({ manifest: m, bytes: Buffer.from("not the headers") }), refused(/headers/));
  verifyHeaders({ manifest: { ...m, headers: { ...m.headers, sha256: sha256(Buffer.from("x")) } }, bytes: Buffer.from("x") });
});

test("staging copies exactly the runtime JS and the approved native files, by hash, with the helper executable", (t) => {
  const m = readManifest(MANIFEST);
  for (const arch of ["arm64", "x64"]) {
    const out = join(tmp(t), "node-pty");
    const staged = stageNative({ manifest: m, pkgDir: PKG, outDir: out, platform: "darwin", arch });
    const files = walk(out).map((f) => relative(out, f)).sort();
    const want = ["package.json", ...readdirSync(join(PKG, "lib")).filter((n) => n.endsWith(".js") && !n.endsWith(".test.js")).map((n) => `lib/${n}`), ...m.native[`darwin-${arch}`].map((f) => f.path)].sort();
    assert.deepEqual(files, want, "nothing else: no tests, maps, sources, other platforms or build files");
    for (const f of m.native[`darwin-${arch}`]) assert.equal(sha256(readFileSync(join(out, f.path))), f.sha256);
    const helper = join(out, `prebuilds/darwin-${arch}/spawn-helper`);
    assert.equal(statSync(helper).mode & 0o111, 0o111, "the helper is executable (the tarball's is not)");
    assert.equal(statSync(join(out, `prebuilds/darwin-${arch}/pty.node`)).mode & 0o111, 0, "the module is not");
    assert.ok(staged.some((s) => s.executable === true));
  }
});

test("staging refuses one changed byte, a missing file, an unpromoted or unknown platform, and an existing output directory", (t) => {
  const m = readManifest(MANIFEST);
  const copy = join(tmp(t), "pkg");
  cpSync(PKG, copy, { recursive: true });
  const target = join(copy, "prebuilds/darwin-arm64/pty.node");
  const bytes = readFileSync(target);
  bytes[bytes.length - 1] ^= 0x01;
  writeFileSync(target, bytes);
  const out = () => join(tmp(t), "node-pty");
  assert.throws(() => stageNative({ manifest: m, pkgDir: copy, outDir: out(), platform: "darwin", arch: "arm64" }), refused(/does not match/), "one changed byte");
  rmSync(target);
  assert.throws(() => stageNative({ manifest: m, pkgDir: copy, outDir: out(), platform: "darwin", arch: "arm64" }), refused(/missing/));
  assert.throws(() => stageNative({ manifest: { ...m, native: { ...m.native, "linux-x64": "unpromoted" } }, pkgDir: PKG, outDir: out(), platform: "linux", arch: "x64" }), refused(/no promoted native build/), "an unpromoted platform");
  assert.throws(() => stageNative({ manifest: m, pkgDir: PKG, outDir: out(), platform: "linux", arch: "x64" }), refused(/missing build\/Release\/pty\.node/), "promoted linux-x64 with no build output given");
  // A replaced file (lib/utils.js, replaced by our own copy): upstream's copy must still be the pinned one, or nothing stages.
  const upstream = join(tmp(t), "pkg-upstream");
  cpSync(PKG, upstream, { recursive: true });
  const utils = join(upstream, "lib/utils.js");
  writeFileSync(utils, Buffer.concat([readFileSync(utils), Buffer.from("\n")]));
  assert.throws(() => stageNative({ manifest: m, pkgDir: upstream, outDir: out(), platform: "darwin", arch: "arm64" }), refused(/does not match/), "a changed upstream copy of a replaced file");
  for (const [platform, arch] of [["win32", "x64"], ["linux", "arm64"], ["freebsd", "x64"]]) {
    assert.throws(() => stageNative({ manifest: m, pkgDir: PKG, outDir: out(), platform, arch }), refused(/not a supported platform/), `${platform}-${arch}`);
  }
  const existing = mkdtempSync(join(tmpdir(), "axis-native-existing-"));
  t.after(() => rmSync(existing, { recursive: true, force: true }));
  writeFileSync(join(existing, "stale.node"), "x");
  assert.throws(() => stageNative({ manifest: m, pkgDir: PKG, outDir: existing, platform: "darwin", arch: "arm64" }), refused(/already exists/), "no stale file beside the staged ones");
});

test("a manifest with a path escaping the package, or a malformed hash, is refused before anything reads it", (t) => {
  const m = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const d = tmp(t);
  for (const [what, edit] of [
    ["a traversal", (x) => (x.native["darwin-arm64"][0].path = "../../etc/passwd")],
    ["an absolute path", (x) => (x.native["darwin-arm64"][0].path = "/etc/passwd")],
    ["a short hash", (x) => (x.native["darwin-arm64"][0].sha256 = "abc")],
    ["a headers hash in upper case", (x) => (x.headers.sha256 = x.headers.sha256.toUpperCase())],
    ["another package", (x) => (x.package.name = "node-pty-fork")],
    ["another builder", (x) => (x.builder.name = "prebuildify")],
    ["a builder hash missing", (x) => delete x.builder.packageJsonSha256],
    ["node-addon-api unpinned", (x) => delete x.nodeAddonApi.integrity],
    ["an empty runtime list", (x) => (x.runtimeFiles = [])],
    ["a native file outside the allowlist", (x) => (x.native["darwin-arm64"][0].path = "prebuilds/darwin-arm64/other.node")],
    ["a runtime file outside lib", (x) => (x.runtimeFiles[1].path = "scripts/post-install.js")],
    ["a package from another registry", (x) => (x.package.resolved = "https://example.invalid/x.tgz")],
  ]) {
    const x = structuredClone(m);
    edit(x);
    writeFileSync(join(d, "m.json"), JSON.stringify(x));
    assert.throws(() => readManifest(join(d, "m.json")), NativeInputError, what);
  }
});

test("the notices carry node-pty's three copyright lines and node-addon-api's licence", () => {
  const notices = readFileSync(join(here, "..", "THIRD-PARTY-NOTICES.txt"), "utf8");
  const pty = notices.slice(notices.indexOf("node-pty 1.1.0 (MIT)"));
  for (const line of ["Copyright (c) 2012-2015, Christopher Jeffrey", "Copyright (c) 2016, Daniel Imms", "Copyright (c) 2018 - present Microsoft Corporation"]) assert.ok(pty.includes(line), line);
  assert.ok(notices.includes("node-addon-api 7.1.1 (MIT)"));
});

test("the runtime JavaScript is staged only as listed by hash: a changed, an unlisted or a symlinked file refuses", (t) => {
  const m = readManifest(MANIFEST);
  const out = () => join(tmp(t), "node-pty");
  const fresh = () => {
    const copy = join(tmp(t), "pkg");
    cpSync(PKG, copy, { recursive: true });
    return copy;
  };
  const changed = fresh();
  writeFileSync(join(changed, "lib/index.js"), `${readFileSync(join(changed, "lib/index.js"), "utf8")}\n// changed`);
  assert.throws(() => stageNative({ manifest: m, pkgDir: changed, outDir: out(), platform: "darwin", arch: "arm64" }), refused(/lib\/index.js does not match/), "a changed lib file");
  const extra = fresh();
  writeFileSync(join(extra, "lib/evil.js"), "module.exports = 1;");
  assert.throws(() => stageNative({ manifest: m, pkgDir: extra, outDir: out(), platform: "darwin", arch: "arm64" }), refused(/lib\/evil.js is not listed/), "an unlisted lib file");
  // A link to an EXISTING file with the right hash: only lstat can tell it from the file (stat would accept it).
  const linked = fresh();
  const elsewhere = join(tmp(t), "terminal.js");
  cpSync(join(PKG, "lib/terminal.js"), elsewhere);
  rmSync(join(linked, "lib/terminal.js"));
  symlinkSync(elsewhere, join(linked, "lib/terminal.js"));
  assert.throws(() => stageNative({ manifest: m, pkgDir: linked, outDir: out(), platform: "darwin", arch: "arm64" }), refused(/lib\/terminal.js is a symlink/), "a linked file with the right bytes");
  // An intermediate symlinked directory whose files all have the right hashes.
  const viaDir = fresh();
  const realDir = join(tmp(t), "darwin-arm64");
  cpSync(join(viaDir, "prebuilds/darwin-arm64"), realDir, { recursive: true });
  rmSync(join(viaDir, "prebuilds/darwin-arm64"), { recursive: true });
  symlinkSync(realDir, join(viaDir, "prebuilds/darwin-arm64"));
  assert.throws(() => stageNative({ manifest: m, pkgDir: viaDir, outDir: out(), platform: "darwin", arch: "arm64" }), refused(/prebuilds\/darwin-arm64 is a symlink/), "a linked directory on the path");
});

test("a refused stage leaves nothing behind, and a dangling link at the output refuses", (t) => {
  const m = readManifest(MANIFEST);
  const parent = tmp(t);
  const copy = join(tmp(t), "pkg");
  cpSync(PKG, copy, { recursive: true });
  rmSync(join(copy, "prebuilds/darwin-arm64/spawn-helper"));
  assert.throws(() => stageNative({ manifest: m, pkgDir: copy, outDir: join(parent, "node-pty"), platform: "darwin", arch: "arm64" }), NativeInputError);
  assert.deepEqual(readdirSync(parent), [], "no partial output and no staging directory left");
  symlinkSync(join(parent, "nowhere"), join(parent, "node-pty"));
  assert.throws(() => stageNative({ manifest: m, pkgDir: PKG, outDir: join(parent, "node-pty"), platform: "darwin", arch: "arm64" }), refused(/already exists/), "a dangling link");
  assert.deepEqual(readdirSync(parent), ["node-pty"], "the staging directory is removed after a refusal");
});

test("exact modes whatever the umask: directories 0700, the module 0644, the helper 0755", (t) => {
  const m = readManifest(MANIFEST);
  const previous = process.umask();
  try {
    for (const mask of [0o002, 0o022, 0o077]) {
      process.umask(mask);
      const out = join(tmp(t), "node-pty");
      stageNative({ manifest: m, pkgDir: PKG, outDir: out, platform: "darwin", arch: "arm64" });
      const mode = (p) => statSync(p).mode & 0o7777;
      assert.equal(mode(out), 0o700, `the staged root under umask ${mask.toString(8)}`);
      for (const d of ["lib", "prebuilds", "prebuilds/darwin-arm64"]) assert.equal(mode(join(out, d)), 0o700, `${d} under umask ${mask.toString(8)}`);
      assert.equal(mode(join(out, "prebuilds/darwin-arm64/pty.node")), 0o644);
      assert.equal(mode(join(out, "prebuilds/darwin-arm64/spawn-helper")), 0o755, "no setuid, no group or world write");
      assert.equal(mode(join(out, "lib/index.js")), 0o644);
    }
  } finally {
    process.umask(previous);
  }
});

test("a duplicate manifest entry is refused as such", (t) => {
  const x = JSON.parse(readFileSync(MANIFEST, "utf8"));
  x.native["darwin-arm64"].push(x.native["darwin-arm64"][0]);
  const p = join(tmp(t), "m.json");
  writeFileSync(p, JSON.stringify(x));
  assert.throws(() => readManifest(p), refused(/duplicate/));
});
