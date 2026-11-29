// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P1: the native terminal backend's pinned inputs and staging rule (scripts/native-stage.mjs), against the REAL installed
// node-pty 1.1.0 and the committed manifest. Mutants (scripts/mutation/os-3p-stage.mjs): a wrong lock integrity or version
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
  // The app depends on it with an EXACT pin.
  assert.equal(JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).dependencies["node-pty"], "1.1.0");
});

test("the install scripts never ran: no build directory; .npmrc ignores scripts; every install of this repo in CI passes --ignore-scripts (canary)", () => {
  // node-pty's `install` is `node scripts/prebuild.js || node-gyp rebuild`: on Linux there is no prebuild, so the fallback
  // would compile into build/. Its absence is the proof that neither script ran in this checkout.
  assert.equal(lock().packages["node_modules/node-pty"].hasInstallScript, true, "the scripts exist (so this canary is not vacuous)");
  assert.equal(existsSync(join(PKG, "build")), false, "node-pty's install script ran (build/ exists)");
  // (A developer's plain `npm ci` on Linux would otherwise compile with an ambient toolchain and fetch headers unpinned.)
  assert.match(readFileSync(join(REPO, ".npmrc"), "utf8"), /^ignore-scripts=true$/m, "the repo's .npmrc ignores install scripts");
  const dir = join(REPO, ".github", "workflows");
  let installs = 0;
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".yml"))) {
    const lines = readFileSync(join(dir, name), "utf8").split("\n");
    lines.forEach((l, k) => {
      if (l.trim().startsWith("#") || l.trim().startsWith("- name:") || !/\bnpm (ci|install|i|rebuild)\b/.test(l)) return;
      // The ONE exception: the Code OSS upstream tree's own install (outside this repo; it builds that tree's native modules).
      if (/cd "\$AXIS_CODE_OSS_VENDOR_DIR\/code-oss"/.test(lines[k - 1] ?? "")) return;
      installs++;
      assert.match(l, /--ignore-scripts/, `${name}:${k + 1}: an install without --ignore-scripts: ${l.trim()}`);
    });
  }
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
    ["a changed package.json", { ...pj, description: `${pj.description} ` }, /hash/],
  ]) {
    rmSync(dir, { recursive: true, force: true });
    cpSync(join(nodeRoot, m.builder.path), dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(body, null, 2));
    assert.throws(() => verifyBuilder({ manifest: m, nodeRoot: fake }), refused(re), what);
  }
  assert.throws(() => verifyBuilder({ manifest: m, nodeRoot: join(fake, "nowhere") }), refused(/missing/));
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
  const out = () => join(mkdtempSync(join(tmpdir(), "axis-native-out-")), "node-pty");
  assert.throws(() => stageNative({ manifest: m, pkgDir: copy, outDir: out(), platform: "darwin", arch: "arm64" }), refused(/does not match/), "one changed byte");
  rmSync(target);
  assert.throws(() => stageNative({ manifest: m, pkgDir: copy, outDir: out(), platform: "darwin", arch: "arm64" }), refused(/missing/));
  assert.throws(() => stageNative({ manifest: m, pkgDir: PKG, outDir: out(), platform: "linux", arch: "x64" }), refused(/no promoted native build/), "linux until its promotion");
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
  const out = () => join(mkdtempSync(join(tmpdir(), "axis-native-out-")), "node-pty");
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
  const linked = fresh();
  const real = join(linked, "lib/terminal.real.js");
  renameSync(join(linked, "lib/terminal.js"), real);
  symlinkSync(real, join(linked, "lib/terminal.js"));
  rmSync(real);
  assert.throws(() => stageNative({ manifest: m, pkgDir: linked, outDir: out(), platform: "darwin", arch: "arm64" }), refused(/terminal.js is not a regular file|missing/), "a symlink is never staged");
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
