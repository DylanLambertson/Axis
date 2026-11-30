// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P2: the Linux build's commands, asserted WHOLE through an injected exec (no container runtime is needed here; the real
// build runs in the advisory CI job). A small fixture stands in for the official Node release (its hashes are the fixture's).
// Mutants: scripts/mutation/os-3p-build.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HEADERS_HOSTS, NODE_RELEASE_LINKS, buildNative, checkListing, hardening, makeExec, makeFetch, sameImage } from "../scripts/build-native.mjs";
import { NativeInputError, readManifest, sha256, treeHash } from "../scripts/native-stage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..", "..", "..");
const MANIFEST = join(here, "..", "native", "node-pty.manifest.json");
const NODE_ROOT = dirname(dirname(process.execPath));
const PINNED = "docker.io/library/buildpack-deps@sha256:b765161432055d7be460cd148fd0b04e2ccafde49235e0e81bf95abc08295f1b";
const SHORT = "buildpack-deps@sha256:b765161432055d7be460cd148fd0b04e2ccafde49235e0e81bf95abc08295f1b"; // what docker reports
const TOOLS = "make 4.3-4.1\ng++ 4:12.2.0-3\ng++-12 12.2.0-14+deb12u1\ngcc-12 12.2.0-14+deb12u1\ncpp-12 12.2.0-14+deb12u1\nlibstdc++-12-dev 12.2.0-14+deb12u1\npython3 3.11.2-1+b1\npython3.11 3.11.2-6+deb12u9\nbinutils 2.40-2\nlibc6-dev 2.36-9+deb12u14\n";
const NODE_URL = "https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz";
const HEADERS_URL = "https://electronjs.org/headers/v45.3.2/node-v45.3.2-headers.tar.gz";
const FINAL = "https://artifacts.electronjs.org/headers/dist/v45.3.2/node-v45.3.2-headers.tar.gz";
const refused = (re) => (e) => e instanceof NativeInputError && re.test(e.message);

/** The fixture: a headers tarball, and a small "official Node release" holding bin/node, npm's link and the real node-gyp. */
function fixture(t, { headers, node } = {}) {
  const root = mkdtempSync(join(tmpdir(), "axis-native-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hsrc = join(root, "hsrc");
  mkdirSync(join(hsrc, "node_headers", "include", "node"), { recursive: true });
  writeFileSync(join(hsrc, "node_headers", "include", "node", "node.h"), "// headers\n");
  headers?.(hsrc);
  const htar = join(root, "h.tgz");
  execFileSync("tar", ["-czf", htar, "-C", hsrc, ...execFileSync("ls", [hsrc], { encoding: "utf8" }).trim().split("\n")]);
  const manifest = readManifest(MANIFEST);
  const nsrc = join(root, "nsrc");
  const tree = join(nsrc, "node-v24.22.1-linux-x64");
  mkdirSync(join(tree, "bin"), { recursive: true });
  writeFileSync(join(tree, "bin", "node"), "#!/bin/sh\n# the fixture's node\n");
  cpSync(join(NODE_ROOT, manifest.builder.path), join(tree, manifest.builder.path), { recursive: true, filter: (p) => !p.includes("__pycache__") && !p.endsWith(".pyc") });
  mkdirSync(join(tree, "lib/node_modules/npm/bin"), { recursive: true });
  writeFileSync(join(tree, "lib/node_modules/npm/bin/npm-cli.js"), "");
  symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", join(tree, "bin", "npm"));
  const goodTree = treeHash(join(tree, manifest.builder.path));
  const goodNode = sha256(readFileSync(join(tree, "bin", "node")));
  node?.(tree, nsrc);
  const ntar = join(root, "n.tar.xz");
  execFileSync("tar", ["-cJf", ntar, "-C", nsrc, ...execFileSync("ls", [nsrc], { encoding: "utf8" }).trim().split("\n")]);
  const hbytes = readFileSync(htar);
  const nbytes = readFileSync(ntar);
  manifest.headers = { ...manifest.headers, sha256: sha256(hbytes) };
  // The release's own hash is the (possibly edited) archive's, so only the later checks can refuse an edit.
  manifest.builder = { ...manifest.builder, nodeBinarySha256: goodNode, treeSha256: goodTree, nodeRelease: { ...manifest.builder.nodeRelease, sha256: sha256(nbytes) } };
  return { root, hbytes, nbytes, manifest, workDir: join(root, "work") };
}

/** A fake docker (every call recorded with its options); `tar` runs for real. The build writes into the writable mount. */
function rig(over = {}) {
  const calls = [];
  const exec = async (argv, options) => {
    calls.push({ argv, options });
    if (argv[0] === "tar") {
      try {
        return { code: 0, stdout: execFileSync(argv[0], argv.slice(1), { encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C" } }) };
      } catch (e) {
        return { code: 1, stdout: "", stderr: String(e) };
      }
    }
    if (argv[1] === "pull") return over.pull ?? { code: 0, stdout: "" };
    if (argv[1] === "image") return over.inspect ?? { code: 0, stdout: JSON.stringify([SHORT]) };
    if (argv.includes("dpkg-query")) return over.tools ?? { code: 0, stdout: TOOLS };
    if (argv.includes("-c")) {
      if (over.buildFails === true) return { code: 2, stdout: "", stderr: "gyp ERR! build error\n" };
      const out = argv.find((a) => a.endsWith(",dst=/out")).match(/src=([^,]+),dst=\/out/)[1];
      if (over.layout !== undefined) over.layout(out);
      else {
        const release = join(out, "node-pty", "build", "Release");
        mkdirSync(release, { recursive: true });
        (over.output ?? ((p) => writeFileSync(join(p, "pty.node"), "built")))(release);
      }
      return { code: 0, stdout: "gyp info ok\n" };
    }
    return { code: 99, stdout: "" };
  };
  const fetches = [];
  const fetchOf = (f, { headersUrl = FINAL, headersBytes, nodeBytes } = {}) => async (url, opts) => {
    fetches.push({ url, opts });
    if (url === NODE_URL) return { url, redirects: [], bytes: nodeBytes ?? f.nbytes };
    return { url: headersUrl, redirects: ["https://www.electronjs.org/x", headersUrl], bytes: headersBytes ?? f.hbytes };
  };
  return { calls, exec, fetchOf, fetches };
}
const go = (f, r, over = {}) => buildNative({ manifest: f.manifest, repoRoot: over.repoRoot ?? REPO, workDir: f.workDir, exec: r.exec, fetch: over.fetch ?? r.fetchOf(f), uid: 1001, gid: 1001 });

test("the build: every command WHOLE, in order, with its time bound and an empty DOCKER_CONFIG for docker", async (t) => {
  const f = fixture(t);
  const r = rig();
  const out = await go(f, r);
  const w = f.workDir;
  const h = hardening({ uid: 1001, gid: 1001 });
  assert.deepEqual(h, ["--rm", "--pull=never", "--init", "--network", "none", "--read-only", "--user", "1001:1001", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g", "--cpus", "2", "--memory", "4g", "--pids-limit", "512"]);
  const gyp = "/in/node-release/node-v24.22.1-linux-x64/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js";
  assert.deepEqual(r.calls.map((c) => c.argv), [
    ["docker", "pull", PINNED],
    ["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", PINNED],
    ["docker", "run", ...h, PINNED, "dpkg-query", "-W", "-f", "${Package} ${Version}\\n", "make", "g++", "g++-12", "gcc-12", "cpp-12", "libstdc++-12-dev", "python3", "python3.11", "binutils", "libc6-dev"],
    ["tar", "-tvJf", `${w}/node-release.tar.xz`],
    ["tar", "-xJf", `${w}/node-release.tar.xz`, "--no-same-owner", "-C", `${w}/in/node-release`],
    ["tar", "-tvzf", `${w}/node-v45.3.2-headers.tar.gz`],
    ["tar", "-xzf", `${w}/node-v45.3.2-headers.tar.gz`, "--no-same-owner", "--no-same-permissions", "-C", `${w}/in/headers`],
    ["docker", "run", ...h, "--mount", `type=bind,src=${w}/in,dst=/in,readonly`, "--mount", `type=bind,src=${w}/out,dst=/out`,
      "--env", "HOME=/tmp/home", "--env", "PATH=/in/node-release/node-v24.22.1-linux-x64/bin:/usr/bin:/bin", "--env", "PYTHONDONTWRITEBYTECODE=1",
      "--workdir", "/out", "--entrypoint", "/bin/sh", PINNED, "-c",
      `set -eu && mkdir -p "$HOME" && cp -R /in/src/. /out/ && cd /out/node-pty && /in/node-release/node-v24.22.1-linux-x64/bin/node ${gyp} rebuild --release --nodedir=/in/headers/node_headers`],
  ], "exactly these commands, in this order: nothing of the image runs before its digest is checked; exactly two mounts");
  assert.deepEqual(r.calls.map((c) => c.options.timeoutMs), [600_000, 120_000, 120_000, 120_000, 300_000, 120_000, 120_000, 1_800_000], "every step is time-bounded");
  for (const c of r.calls) assert.deepEqual(c.options.env, c.argv[0] === "docker" ? { DOCKER_CONFIG: `${w}/docker-config` } : {}, "an empty client config for docker, nothing for tar");
  assert.deepEqual(r.fetches.map((x) => [x.url, x.opts]), [
    [NODE_URL, { allowedHosts: ["nodejs.org"], maxBytes: 64 * 1024 * 1024, timeoutMs: 300_000 }],
    [HEADERS_URL, { allowedHosts: HEADERS_HOSTS, maxBytes: 4 * 1024 * 1024, timeoutMs: 120_000 }],
  ], "each download's hosts, size cap and time bound");
  assert.equal(statSync(w).mode & 0o777, 0o700, "the work directory is private");
  assert.equal(out.sha256, sha256(Buffer.from("built")));
  assert.equal(out.output, `${w}/artifact/pty.node`, "a copy of the verified bytes is what is kept");
  assert.equal(readFileSync(out.output, "utf8"), "built");
  assert.equal(sha256(readFileSync(join(w, "build.log"))), out.logSha256);
  assert.match(readFileSync(join(w, "build.log"), "utf8"), /headers redirects: https:\/\/electronjs.org\/.* -> .*artifacts.electronjs.org/);
  // P1's canary still holds: the build compiles a COPY in its own work directory, never node_modules/node-pty.
  assert.equal(existsSync(join(REPO, "node_modules", "node-pty", "build")), false);
});

test("a wrong digest, a wrong tool, a wrong release or headers hash: refused before anything after it, nothing written early", async (t) => {
  for (const [what, over, re, steps] of [
    ["another digest", { inspect: { code: 0, stdout: JSON.stringify([`buildpack-deps@sha256:${"0".repeat(64)}`]) } }, /pinned digest/, 2],
    ["a failed pull", { pull: { code: 1, stdout: "" } }, /image pull/, 1],
    ["another g++-12", { tools: { code: 0, stdout: TOOLS.replace("g++-12 12.2.0-14+deb12u1", "g++-12 12.2.0-15") } }, /g\+\+-12 is/, 3],
  ]) {
    const f = fixture(t);
    const r = rig(over);
    await assert.rejects(go(f, r), refused(re), what);
    assert.equal(r.calls.length, steps, `${what}: nothing ran after it`);
  }
  const f = fixture(t);
  const r = rig();
  await assert.rejects(go(f, r, { fetch: r.fetchOf(f, { nodeBytes: Buffer.from("not node") }) }), refused(/node release: sha256/));
  assert.equal(existsSync(join(f.workDir, "node-release.tar.xz")), false, "a release with the wrong hash is never written");
  const g = fixture(t);
  const s = rig();
  await assert.rejects(go(g, s, { fetch: s.fetchOf(g, { headersBytes: Buffer.from("not the headers") }) }), refused(/headers: sha256/));
  assert.equal(existsSync(join(g.workDir, "node-v45.3.2-headers.tar.gz")), false, "headers with the wrong hash are never written");
  const k = fixture(t);
  const u = rig();
  await assert.rejects(go(k, u, { fetch: u.fetchOf(k, { headersUrl: "https://artifacts.electronjs.org:8443/h.tar.gz" }) }), refused(/final host artifacts.electronjs.org:8443/), "the host with its port");
});

test("the toolchain is the verified release: a changed node-gyp, a swapped node or Python bytecode in it refuses", async (t) => {
  for (const [what, node, re] of [
    ["a changed node-gyp file", (tree) => writeFileSync(join(tree, "lib/node_modules/npm/node_modules/node-gyp/lib/node-gyp.js"), "evil"), /tree hash/],
    ["Python bytecode", (tree) => writeFileSync(join(tree, "lib/node_modules/npm/node_modules/node-gyp/gyp/x.pyc"), "x"), /bytecode/],
    ["a swapped node binary", (tree) => writeFileSync(join(tree, "bin", "node"), "evil"), /bin\/node hash/],
  ]) {
    const f = fixture(t, { node });
    const r = rig();
    await assert.rejects(go(f, r), refused(re), what);
    assert.ok(!r.calls.some((c) => c.argv.includes("-c")), `${what}: no build`);
    assert.deepEqual(r.fetches.map((x) => x.url), [NODE_URL], `${what}: refused before the headers are even fetched`);
  }
});

test("an unsafe archive is refused from its listing; the headers must be one top-level directory", async (t) => {
  const f = fixture(t, { headers: (src) => symlinkSync("/etc/passwd", join(src, "node_headers", "include", "evil")) });
  const r = rig();
  await assert.rejects(go(f, r), refused(/not an allowed link/), "the headers may hold no link at all");
  assert.ok(!r.calls.some((c) => c.argv[1] === "-xzf"), "never extracted");
  const g = fixture(t, { headers: (src) => mkdirSync(join(src, "other")) });
  await assert.rejects(go(g, rig()), refused(/headers: the archive must hold exactly one top-level directory/));
  const L = (type, path) => `${type}rw-r--r-- 0/0 1 2026-01-01 00:00 ${path}`;
  const N = NODE_RELEASE_LINKS;
  for (const [line, links] of [[L("-", "/etc/passwd"), {}], [L("-", "a/../../x"), {}], [L("h", "a link to b"), N], [L("-", "a -> b"), {}],
    [L("l", "top/x -> .."), N], [L("l", "top/x/y -> .."), N], [L("l", "top/bin/npm -> ../../../etc/passwd"), N], [L("l", "top/bin/npm2 -> ../lib/node_modules/npm/bin/npm-cli.js"), N],
    [L("l", "top/bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js"), {}], [L("c", "dev"), N], ["a bsdtar line: a/b", {}]]) {
    assert.throws(() => checkListing(line, { links }), NativeInputError, line);
  }
  assert.throws(() => checkListing(""), refused(/empty/));
  checkListing(`${L("d", "node_headers/")}\n${L("-", "node_headers/include/node/node.h")}`);
  // Exactly the three known links of the release, each with its exact target; a chain through an earlier link is refused above.
  checkListing(Object.entries(N).map(([p, t]) => L("l", `node-v24.22.1-linux-x64/${p} -> ${t}`)).join("\n"), { links: N });
});

test("the output is read without following a link the container planted, bounded, as a regular file", async (t) => {
  const secret = join(tmpdir(), `axis-host-file-${process.pid}`);
  writeFileSync(secret, "a host file");
  t.after(() => rmSync(secret, { force: true }));
  for (const [what, output, re] of [
    ["a symlink to a host file", (p) => symlinkSync(secret, join(p, "pty.node")), /symlink on its path/],
    ["a directory", (p) => mkdirSync(join(p, "pty.node")), /regular file of bounded size/],
    ["an empty file", (p) => writeFileSync(join(p, "pty.node"), ""), /regular file of bounded size/],
    ["nothing", () => undefined, /no pty.node/],
  ]) {
    const f = fixture(t);
    await assert.rejects(go(f, rig({ output })), refused(re), what);
    assert.equal(existsSync(join(f.workDir, "artifact", "pty.node")), false, `${what}: nothing kept`);
  }
});

test("a failed build keeps its log; an existing or unsafe work directory refuses; a missing build section refuses", async (t) => {
  const f = fixture(t);
  await assert.rejects(go(f, rig({ buildFails: true })), refused(/build: exit 2\ngyp ERR! build error/));
  assert.match(readFileSync(join(f.workDir, "build.log"), "utf8"), /gyp ERR! build error/);
  const g = fixture(t);
  mkdirSync(g.workDir);
  await assert.rejects(go(g, rig()), refused(/work directory already exists/));
  const h = fixture(t);
  await assert.rejects(buildNative({ manifest: h.manifest, repoRoot: REPO, workDir: `${h.workDir},dst=/x`, exec: rig().exec, fetch: rig().fetchOf(h), uid: 1, gid: 1 }), refused(/absolute plain path/));
  const k = fixture(t);
  delete k.manifest.build;
  await assert.rejects(go(k, rig()), refused(/manifest: build/));
});

test("the digest check accepts docker's short and long forms of the SAME repository only", () => {
  const img = "docker.io/library/buildpack-deps";
  const dg = "sha256:b765161432055d7be460cd148fd0b04e2ccafde49235e0e81bf95abc08295f1b";
  for (const d of [SHORT, PINNED, `library/buildpack-deps@${dg}`]) assert.equal(sameImage([d], img, dg), true, d);
  for (const d of [`evil/buildpack-deps@${dg}`, `buildpack-deps@sha256:${"0".repeat(64)}`, `docker.io/library/buildpack-deps-x@${dg}`, "buildpack-deps:bookworm"]) assert.equal(sameImage([d], img, dg), false, d);
});

test("the real exec passes only PATH, HOME and the call's own additions; the real download allow-lists every hop, caps and bounds", async () => {
  const { spawnSync } = await import("node:child_process");
  const exec = makeExec(spawnSync, { PATH: process.env.PATH, HOME: "/tmp", npm_config_build_from_source: "true", HTTPS_PROXY: "http://proxy", GITHUB_TOKEN: "x" });
  const out = await exec([process.execPath, "-e", "console.log(JSON.stringify(Object.keys(process.env).sort()))"], { timeoutMs: 10_000, env: { DOCKER_CONFIG: "/x" } });
  assert.deepEqual(JSON.parse(out.stdout), ["DOCKER_CONFIG", "HOME", "PATH"]);
  const inits = [];
  const res = (status, { location, body = "bytes", length } = {}) => ({ status, ok: status < 300, headers: { get: (n) => (n === "location" ? location : n === "content-length" ? (length ?? String(body.length)) : null) }, body: (async function* () { yield Buffer.from(body); })() });
  const chain = { "https://electronjs.org/h": res(301, { location: "https://www.electronjs.org/h" }), "https://www.electronjs.org/h": res(302, { location: "https://artifacts.electronjs.org/h" }), "https://artifacts.electronjs.org/h": res(200) };
  const fetch = makeFetch(async (u, init) => (inits.push(init), chain[u]));
  const opts = { allowedHosts: HEADERS_HOSTS, maxBytes: 1024, timeoutMs: 5_000 };
  const got = await fetch("https://electronjs.org/h", opts);
  assert.deepEqual([got.url, got.redirects, got.bytes.toString()], ["https://artifacts.electronjs.org/h", ["https://www.electronjs.org/h", "https://artifacts.electronjs.org/h"], "bytes"]);
  assert.ok(inits.length === 3 && inits.every((i) => i.redirect === "manual" && i.signal instanceof AbortSignal), "redirects by hand, with a time bound");
  await assert.rejects(makeFetch(async () => res(302, { location: "http://artifacts.electronjs.org/h" }))("https://electronjs.org/h", opts), refused(/not https/));
  await assert.rejects(makeFetch(async () => res(302, { location: "https://evil.example/h" }))("https://electronjs.org/h", opts), refused(/evil.example is not an allowed host/), "every hop's host");
  await assert.rejects(makeFetch(async () => res(200))("http://electronjs.org/h", opts), refused(/not https/), "the first URL too");
  await assert.rejects(makeFetch(async () => res(200))("https://evil.example/h", opts), refused(/not an allowed host/), "the first host too");
  let hops = 0;
  await assert.rejects(makeFetch(async (u) => (hops++, res(302, { location: `${u}x` })))("https://electronjs.org/h", opts), refused(/too many redirects/));
  assert.equal(hops, 4);
  await assert.rejects(makeFetch(async () => res(200, { body: "x".repeat(2000), length: "10" }))("https://electronjs.org/h", opts), refused(/larger than its cap/), "a body over the cap");
  await assert.rejects(makeFetch(async () => res(200, { length: "99999" }))("https://electronjs.org/h", opts), refused(/larger than its cap/), "a declared size over the cap");
  await assert.rejects(makeFetch(async () => res(404))("https://electronjs.org/h", opts), refused(/HTTP 404/));
});

test("the release's listing is checked: an extra link in the release refuses before extraction", async (t) => {
  const f = fixture(t, { node: (tree) => symlinkSync("../lib", join(tree, "bin", "evil")) });
  const r = rig();
  await assert.rejects(go(f, r), refused(/not an allowed link/));
  assert.ok(!r.calls.some((c) => c.argv[1] === "-xJf"), "the release is never extracted");
});

test("the build cannot skip the source change (RR-120): a changed pty.cc, or one without an anchor, refuses before the build", async (t) => {
  const f = fixture(t);
  const repo = join(f.root, "repo");
  mkdirSync(join(repo, "node_modules"), { recursive: true });
  mkdirSync(join(repo, "apps", "desktop", "native"), { recursive: true });
  cpSync(join(REPO, "package-lock.json"), join(repo, "package-lock.json"));
  cpSync(join(REPO, "apps", "desktop", "native", "pty-close-fds.inc"), join(repo, "apps", "desktop", "native", "pty-close-fds.inc"));
  for (const p of ["node-pty", "node-addon-api"]) cpSync(join(REPO, "node_modules", p), join(repo, "node_modules", p), { recursive: true, verbatimSymlinks: true });
  const cc = join(repo, "node_modules", "node-pty", "src", "unix", "pty.cc");
  const without = readFileSync(cc, "utf8").replace("        char **old = environ;\n", "");
  writeFileSync(cc, without);
  const r = rig();
  await assert.rejects(go(f, r, { repoRoot: repo }), refused(/not the pinned original/));
  assert.ok(!r.calls.some((c) => c.argv.includes("-c")), "no build");
  // Even with the hash made to match, the missing anchor refuses.
  const f2 = fixture(t);
  f2.manifest.patch = { ...f2.manifest.patch, originalSha256: sha256(without) };
  const r2 = rig();
  await assert.rejects(go(f2, r2, { repoRoot: repo }), refused(/the call anchor must occur exactly once/));
  assert.ok(!r2.calls.some((c) => c.argv.includes("-c")), "no build");
});

test("bytecode in the copied sources refuses; a symlink on a MIDDLE part of the output path refuses; the output is capped", async (t) => {
  // A throwaway copy of the repository's install, with a .pyc planted in node-pty.
  const f = fixture(t);
  const repo = join(f.root, "repo");
  mkdirSync(join(repo, "node_modules"), { recursive: true });
  cpSync(join(REPO, "package-lock.json"), join(repo, "package-lock.json"));
  for (const p of ["node-pty", "node-addon-api"]) cpSync(join(REPO, "node_modules", p), join(repo, "node_modules", p), { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(repo, "node_modules", "node-pty", "scripts", "x.pyc"), "x");
  const r = rig();
  await assert.rejects(go(f, r, { repoRoot: repo }), refused(/bytecode/));
  assert.ok(!r.calls.some((c) => c.argv.includes("-c")), "no build");
  for (const [what, layout, re] of [
    ["build/ a symlink", (out) => { mkdirSync(join(out, "node-pty", "elsewhere", "Release"), { recursive: true }); writeFileSync(join(out, "node-pty", "elsewhere", "Release", "pty.node"), "built"); symlinkSync("elsewhere", join(out, "node-pty", "build")); }, /symlink on its path/],
    ["Release/ a symlink", (out) => { mkdirSync(join(out, "node-pty", "build", "real"), { recursive: true }); writeFileSync(join(out, "node-pty", "build", "real", "pty.node"), "built"); symlinkSync("real", join(out, "node-pty", "build", "Release")); }, /symlink on its path/],
    ["a file over 16 MiB", (out) => { mkdirSync(join(out, "node-pty", "build", "Release"), { recursive: true }); writeFileSync(join(out, "node-pty", "build", "Release", "pty.node"), Buffer.alloc(16 * 1024 * 1024 + 1)); }, /regular file of bounded size/],
  ]) {
    const g = fixture(t);
    await assert.rejects(go(g, rig({ layout })), refused(re), what);
    assert.equal(existsSync(join(g.workDir, "artifact", "pty.node")), false, `${what}: nothing kept`);
  }
});

test("names from the manifest that enter a path or the container's script must match their exact pattern", async (t) => {
  for (const [what, edit, re] of [
    ["a headers file name with a path", (m) => (m.headers.file = "../../x-headers.tar.gz"), /headers file name/],
    ["another node-gyp path", (m) => (m.builder.path = "lib/node_modules/npm/node_modules/node-gyp; rm -rf /"), /node-gyp path/],
  ]) {
    const f = fixture(t);
    edit(f.manifest);
    const r = rig();
    await assert.rejects(go(f, r), refused(re), what);
    assert.equal(r.calls.length, 0, `${what}: refused before anything runs`);
  }
});
