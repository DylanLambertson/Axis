// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P2: the Linux build's commands, asserted whole through an injected exec (no container runtime is needed here; the real
// build runs in the advisory CI job). Mutants (scripts/mutation/os-3p-build.mjs): the image pulled by tag, or its digest not
// checked; a tool version not checked; the headers' final host not pinned, or their hash not checked; an unsafe tar entry
// extracted; any hardening flag dropped; a third mount, or a writable input; an environment variable leaking in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildNative, checkListing, hardening } from "../scripts/build-native.mjs";
import { NativeInputError, readManifest, sha256 } from "../scripts/native-stage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..", "..", "..");
const MANIFEST = join(here, "..", "native", "node-pty.manifest.json");
const NODE_ROOT = dirname(dirname(process.execPath));
const PINNED = "docker.io/library/buildpack-deps@sha256:b765161432055d7be460cd148fd0b04e2ccafde49235e0e81bf95abc08295f1b";
const TOOLS = "make 4.3-4.1\ng++ 4:12.2.0-3\ng++-12 12.2.0-14+deb12u1\ngcc-12 12.2.0-14+deb12u1\ncpp-12 12.2.0-14+deb12u1\nlibstdc++-12-dev 12.2.0-14+deb12u1\npython3 3.11.2-1+b1\npython3.11 3.11.2-6+deb12u9\nbinutils 2.40-2\nlibc6-dev 2.36-9+deb12u14\n";
// What docker actually reports: the SHORT form of the repository.
const SHORT = "buildpack-deps@sha256:b765161432055d7be460cd148fd0b04e2ccafde49235e0e81bf95abc08295f1b";
const refused = (re) => (e) => e instanceof NativeInputError && re.test(e.message);

/** A small headers tarball (`node_headers/include/node/node.h`), and a manifest whose literal is its hash. */
function fixture(t, { tarEntries, twoTops } = {}) {
  const root = mkdtempSync(join(tmpdir(), "axis-native-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, "hsrc");
  mkdirSync(join(src, "node_headers", "include", "node"), { recursive: true });
  writeFileSync(join(src, "node_headers", "include", "node", "node.h"), "// headers\n");
  tarEntries?.(src);
  const tarball = join(root, "h.tgz");
  if (twoTops === true) mkdirSync(join(src, "other"));
  execFileSync("tar", ["-czf", tarball, "-C", src, "node_headers", ...(twoTops === true ? ["other"] : [])]);
  const bytes = readFileSync(tarball);
  const manifest = readManifest(MANIFEST);
  manifest.headers = { ...manifest.headers, sha256: sha256(bytes) };
  return { root, bytes, manifest, workDir: join(root, "work") };
}

/** A fake docker: records every call; `tar` runs for real. The build writes a pty.node into the writable mount. */
function rig(over = {}) {
  const calls = [];
  const exec = async (argv) => {
    calls.push(argv);
    if (argv[0] === "tar") {
      try {
        return { code: 0, stdout: execFileSync(argv[0], argv.slice(1), { encoding: "utf8" }) };
      } catch (e) {
        return { code: 1, stdout: "", stderr: String(e) };
      }
    }
    if (argv[1] === "pull") return over.pull ?? { code: 0, stdout: "" };
    if (argv[1] === "image") return over.inspect ?? { code: 0, stdout: JSON.stringify([SHORT]) };
    if (argv.includes("dpkg-query")) return over.tools ?? { code: 0, stdout: TOOLS };
    if (argv.includes("-c")) {
      if (over.buildFails === true) return { code: 2, stdout: "", stderr: "gyp ERR! build error\n" };
      const out = argv[argv.indexOf("--mount", argv.indexOf("--mount") + 1) + 1].match(/src=([^,]+),dst=\/out/)[1];
      if (over.noOutput !== true) {
        mkdirSync(join(out, "node-pty", "build", "Release"), { recursive: true });
        writeFileSync(join(out, "node-pty", "build", "Release", "pty.node"), "built");
      }
      return { code: 0, stdout: "gyp info ok\n" };
    }
    return { code: 99, stdout: "" };
  };
  const fetches = [];
  const fetch = (bytes, finalUrl = "https://artifacts.electronjs.org/headers/dist/v45.3.2/node-v45.3.2-headers.tar.gz") => async (url) => {
    fetches.push(url);
    return { url: finalUrl, redirects: [finalUrl], bytes };
  };
  return { calls, exec, fetch, fetches };
}
const go = (f, r, over = {}) => buildNative({ manifest: f.manifest, repoRoot: REPO, nodeRoot: NODE_ROOT, workDir: f.workDir, exec: r.exec, fetch: over.fetch ?? r.fetch(f.bytes), uid: 1001, gid: 1001, ...over.args });

test("the build: pull by digest, check the digest, check the tools, one headers fetch, a safe listing, then ONE hardened offline build", async (t) => {
  const f = fixture(t);
  const r = rig();
  const out = await go(f, r);
  const kinds = r.calls.map((a) => (a[0] === "tar" ? `tar ${a[1]}` : a.includes("dpkg-query") ? "tools" : a.includes("-c") ? "build" : `docker ${a[1]}`));
  assert.deepEqual(kinds, ["docker pull", "docker image", "tools", "tar -tvzf", "tar -xzf", "build"], "in this order: nothing of the image runs before its digest is checked");
  assert.deepEqual(r.calls[0], ["docker", "pull", PINNED], "by digest, never by tag");
  assert.deepEqual(r.fetches, ["https://electronjs.org/headers/v45.3.2/node-v45.3.2-headers.tar.gz"], "exactly one fetch");
  const build = r.calls.at(-1);
  const h = hardening({ uid: 1001, gid: 1001 });
  assert.deepEqual(build.slice(0, 2 + h.length), ["docker", "run", ...h]);
  assert.deepEqual(h, ["--rm", "--pull=never", "--init", "--network", "none", "--read-only", "--user", "1001:1001", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g", "--cpus", "2", "--memory", "4g", "--pids-limit", "512"]);
  const mounts = build.flatMap((a, k) => (a === "--mount" ? [build[k + 1]] : []));
  assert.equal(mounts.length, 2, "exactly two bind mounts");
  assert.match(mounts[0], /^type=bind,src=.+\/work\/in,dst=\/in,readonly$/, "the inputs, read-only");
  assert.match(mounts[1], /^type=bind,src=.+\/work\/out,dst=\/out$/, "one writable output");
  const env = build.flatMap((a, k) => (a === "--env" ? [build[k + 1]] : []));
  assert.deepEqual(env, ["HOME=/tmp/home", "PATH=/in/node/bin:/usr/bin:/bin"], "only these: no npm_config_*, no proxy, no cache dir from the host");
  assert.ok(!build.some((a) => /npm_config|proxy|NODE_PATH/i.test(a)));
  assert.deepEqual(build.slice(-7), ["--workdir", "/out", "--entrypoint", "/bin/sh", PINNED, "-c",
    'set -eu && mkdir -p "$HOME" && cp -R /in/src/. /out/ && cd /out/node-pty && /in/node/bin/node /in/node/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --release --nodedir=/in/headers/node_headers'], "the build's command, whole");
  // The tools ran offline and hardened too.
  const tools = r.calls[2];
  assert.deepEqual(tools, ["docker", "run", ...h, PINNED, "dpkg-query", "-W", "-f", "${Package} ${Version}\\n", "make", "g++", "g++-12", "gcc-12", "cpp-12", "libstdc++-12-dev", "python3", "python3.11", "binutils", "libc6-dev"], "the tools check, whole");
  assert.deepEqual(r.calls[1], ["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", PINNED]);
  assert.equal(out.sha256, sha256(Buffer.from("built")));
  assert.match(out.logSha256, /^[0-9a-f]{64}$/);
  assert.equal(sha256(readFileSync(join(f.workDir, "build.log"))), out.logSha256, "the recorded log is the hashed one");
  // The canary of P1 still holds: the build compiles a COPY in its own work directory, never node_modules/node-pty.
  assert.equal(existsSync(join(REPO, "node_modules", "node-pty", "build")), false);
  assert.match(readFileSync(join(f.workDir, "build.log"), "utf8"), /headers redirects: https:\/\/electronjs.org\/.* -> https:\/\/artifacts.electronjs.org\//);
});

test("a wrong digest, a wrong tool, a wrong final host or a wrong headers hash stops everything after it", async (t) => {
  for (const [what, over, re] of [
    ["another digest", { inspect: { code: 0, stdout: JSON.stringify(["docker.io/library/buildpack-deps@sha256:" + "0".repeat(64)]) } }, /pinned digest/, "image"],
    ["a failed pull", { pull: { code: 1, stdout: "" } }, /image pull/, "pull"],
    ["another g++", { tools: { code: 0, stdout: TOOLS.replace("4:12.2.0-3", "4:12.2.0-4") } }, /g\+\+ is/, "tools"],
    ["a missing tool", { tools: { code: 0, stdout: TOOLS.replace(/^make .*\n/m, "") } }, /make is missing/, "tools"],
  ]) {
    const f = fixture(t);
    const r = rig(over);
    await assert.rejects(go(f, r), refused(re), what);
    assert.ok(!r.calls.some((a) => a.includes("-c")), `${what}: no build ran`);
  }
  const f = fixture(t);
  const r = rig();
  await assert.rejects(go(f, r, { fetch: r.fetch(f.bytes, "https://evil.example/node-v45.3.2-headers.tar.gz") }), refused(/final host/));
  assert.ok(!r.calls.some((a) => a[0] === "tar"), "nothing extracted");
  const g = fixture(t);
  const s = rig();
  await assert.rejects(go(g, s, { fetch: s.fetch(Buffer.from("not the headers")) }), refused(/headers: sha256/));
  assert.ok(!s.calls.some((a) => a[0] === "tar"));
});

test("an unsafe headers archive is refused from its listing, before anything is extracted", async (t) => {
  const f = fixture(t, { tarEntries: (src) => symlinkSync("/etc/passwd", join(src, "node_headers", "include", "evil")) });
  const r = rig();
  await assert.rejects(go(f, r), refused(/links are refused/));
  assert.ok(!r.calls.some((a) => a[1] === "-xzf"), "never extracted");
  for (const line of ["-rw-r--r-- 0/0 1 2026-01-01 00:00 /etc/passwd", "-rw-r--r-- 0/0 1 2026-01-01 00:00 node_headers/../../x", "hrw-r--r-- 0/0 0 2026-01-01 00:00 node_headers/a link to b"]) {
    assert.throws(() => checkListing(line), NativeInputError, line);
  }
  assert.throws(() => checkListing(""), refused(/empty/));
  checkListing("drwxr-xr-x 0/0 0 2026-01-01 00:00 node_headers/\n-rw-r--r-- 0/0 12 2026-01-01 00:00 node_headers/include/node/node.h");
});

test("an existing work directory, a build that produced nothing, or a missing build section refuses", async (t) => {
  const f = fixture(t);
  mkdirSync(f.workDir);
  await assert.rejects(go(f, rig()), refused(/work directory already exists/), "nothing is reused between runs");
  const g = fixture(t);
  await assert.rejects(go(g, rig({ noOutput: true })), refused(/no pty.node/));
  const h = fixture(t);
  delete h.manifest.build;
  await assert.rejects(go(h, rig()), refused(/manifest: build/));
});

test("the digest check accepts docker's short and long forms of the SAME repository only", async () => {
  const { sameImage } = await import("../scripts/build-native.mjs");
  const img = "docker.io/library/buildpack-deps";
  const dg = "sha256:b765161432055d7be460cd148fd0b04e2ccafde49235e0e81bf95abc08295f1b";
  for (const d of [SHORT, PINNED, `library/buildpack-deps@${dg}`]) assert.equal(sameImage([d], img, dg), true, d);
  for (const d of [`evil/buildpack-deps@${dg}`, `buildpack-deps@sha256:${"0".repeat(64)}`, `docker.io/library/buildpack-deps-x@${dg}`, "buildpack-deps:bookworm"]) assert.equal(sameImage([d], img, dg), false, d);
  assert.equal(sameImage([], img, dg), false);
});

test("a failed build keeps its log, with the error's tail in the refusal", async (t) => {
  const f = fixture(t);
  const r = rig({ buildFails: true });
  await assert.rejects(go(f, r), refused(/build: exit 2\ngyp ERR! build error/));
  assert.match(readFileSync(join(f.workDir, "build.log"), "utf8"), /gyp ERR! build error/, "the log is written for a failed build too");
});

test("the real exec passes only PATH and HOME; the real fetch records every hop, stays on https and stops after 3", async () => {
  const { makeExec, makeFetch } = await import("../scripts/build-native.mjs");
  const { spawnSync } = await import("node:child_process");
  const exec = makeExec(spawnSync, { PATH: process.env.PATH, HOME: "/tmp", npm_config_build_from_source: "true", HTTPS_PROXY: "http://proxy", GITHUB_TOKEN: "x" });
  const out = await exec([process.execPath, "-e", "console.log(JSON.stringify(Object.keys(process.env).sort()))"], { timeoutMs: 10_000 });
  assert.deepEqual(JSON.parse(out.stdout), ["HOME", "PATH"]);
  const hop = (status, location) => ({ status, ok: status < 300, headers: { get: () => location }, arrayBuffer: async () => new TextEncoder().encode("bytes").buffer });
  const chain = { "https://electronjs.org/h": hop(301, "https://www.electronjs.org/h"), "https://www.electronjs.org/h": hop(302, "https://artifacts.electronjs.org/h"), "https://artifacts.electronjs.org/h": hop(200) };
  const got = await makeFetch(async (u) => chain[u])("https://electronjs.org/h");
  assert.deepEqual([got.url, got.redirects], ["https://artifacts.electronjs.org/h", ["https://www.electronjs.org/h", "https://artifacts.electronjs.org/h"]]);
  await assert.rejects(makeFetch(async () => hop(302, "http://artifacts.electronjs.org/h"))("https://electronjs.org/h"), refused(/away from https/));
  let hops = 0;
  await assert.rejects(makeFetch(async (u) => (hops++, hop(302, `${u}x`)))("https://electronjs.org/h"), refused(/too many redirects/));
  assert.equal(hops, 4, "the first request and at most 3 redirects");
  await assert.rejects(makeFetch(async () => hop(404))("https://electronjs.org/h"), refused(/HTTP 404/));
});

test("a headers archive with more than one top-level directory is refused", async (t) => {
  const f = fixture(t, { twoTops: true });
  const r = rig();
  await assert.rejects(go(f, r), refused(/exactly one top-level directory/));
  assert.ok(!r.calls.some((a) => a.includes("-c")), "no build");
});
