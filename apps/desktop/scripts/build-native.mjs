// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The Linux build of node-pty's native module (OS-3p P2, docs/design/own-shell-terminal-backend.md §5). Run explicitly
// (`node apps/desktop/scripts/build-native.mjs --out <dir>`), never as an install script. Every step's command is built here
// and run through an injected `exec`, so the tests assert every argv whole. It fails closed at the first mismatch.
//
// 1. The inputs: node-pty's lock entry (P1's checks) and node-addon-api's installed version.
// 2. The image: pulled BY DIGEST only (never by tag), so the registry and docker check its bytes; `docker image inspect` must
//    name exactly that repository and digest (docker reports the short form). Nothing of the image runs before this. Every
//    docker call gets an empty DOCKER_CONFIG, so no client config (proxies, credentials) adds anything.
// 3. The tools: a first, offline container prints the installed versions of the compiler, the interpreter and the rest; each
//    must be the manifest's exactly.
// 4. The toolchain: the OFFICIAL Node release tarball is downloaded and must be the manifest's sha256 before it is written;
//    then listed (only plain files, directories and relative links that stay inside), extracted, and verified again (bin/node,
//    node-gyp's tree, its package.json). That whole tree, npm's own modules included, is what the container runs: never the
//    CI runner's own Node. No Python bytecode may sit anywhere in the inputs, and the container never writes any.
// 5. The headers: one download; every hop must be https and on the allow-listed hosts, the final host the manifest's, at
//    most three redirects, a size cap and a time bound; the bytes must be the committed sha256 before they are written; the
//    archive must hold one top-level directory and no link.
// 6. The build: a container with NO network, a read-only root, a non-root user, no capabilities, no new privileges, a tmpfs
//    for scratch and HOME (no reused node-gyp cache), CPU, memory and pid limits, a time bound, and exactly two bind mounts:
//    the inputs read-only, one empty output writable. Its environment is HOME, PATH and PYTHONDONTWRITEBYTECODE only.
// 7. The output: read from the container's directory with no symlink on its path, as a regular file of bounded size, and
//    a COPY of the verified bytes is written for the record; its sha256 and the build log's are printed. Nothing is cached
//    between runs. Staging (P1) still refuses linux-x64 until a reviewed commit promotes this hash (P3).
//
// A residual of any CI build (stated, not solved here): a pull request's own run executes that PR's build code on a networked
// runner. The promotion (P3) takes its record only from a push-to-main run of a reviewed commit.
import { createHash } from "node:crypto";
import { closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NativeInputError, readManifest, sha256, verifyBuilder, verifyHeaders, verifyPackage } from "./native-stage.mjs";
import { applyNativePatch } from "./native-patch.mjs";

const refuse = (why) => {
  throw new NativeInputError(why);
};
// The metapackages AND the compiler and interpreter that actually run (g++ is a metapackage for g++-12).
const DPKG = ["make", "g++", "g++-12", "gcc-12", "cpp-12", "libstdc++-12-dev", "python3", "python3.11", "binutils", "libc6-dev"];
export const HEADERS_HOSTS = Object.freeze(["electronjs.org", "www.electronjs.org", "artifacts.electronjs.org"]);
export const NODE_HOSTS = Object.freeze(["nodejs.org"]);
const MAX_OUTPUT = 16 * 1024 * 1024;
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/; // a --mount value is comma-separated: no comma, no space
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

/** The container's fixed hardening, asserted whole by the tests. */
export function hardening({ uid, gid }) {
  return ["--rm", "--pull=never", "--init", "--network", "none", "--read-only", "--user", `${uid}:${gid}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g", "--cpus", "2", "--memory", "4g", "--pids-limit", "512"];
}

/** Docker reports `RepoDigests` in short form (`buildpack-deps@sha256:…`): compare the repository by its normalised name. */
export function sameImage(repoDigests, image, digest) {
  const norm = (name) => name.replace(/^docker\.io\//, "").replace(/^library\//, "");
  return repoDigests.some((d) => typeof d === "string" && d.endsWith(`@${digest}`) && norm(d.slice(0, d.length - digest.length - 1)) === norm(image));
}

/** The ONLY links the official Node release may hold (below its top-level directory), each with its exact target. */
export const NODE_RELEASE_LINKS = Object.freeze({
  "bin/npm": "../lib/node_modules/npm/bin/npm-cli.js",
  "bin/npx": "../lib/node_modules/npm/bin/npx-cli.js",
  "bin/corepack": "../lib/node_modules/corepack/dist/corepack.js",
});
// GNU tar's `-tv` line: type and mode, owner/group, size, date, time, then the path.
const GNU_LINE = /^([-dlhcbp])[rwxsStT-]{9} \S+\/\S+ +\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} (.+)$/;
/**
 * A tar listing must hold only plain files and directories, and exactly the links named in `links` (a path below the top-level
 * directory and its exact target): no other link of any kind (so no chain of links can lead out), no absolute path, no `..`,
 * no device. A line not in GNU tar's shape refuses.
 */
export function checkListing(listing, { links = {} } = {}) {
  const lines = listing.split("\n").filter((l) => l.trim() !== "");
  if (lines.length === 0) refuse("archive: empty");
  for (const l of lines) {
    const m = GNU_LINE.exec(l);
    if (m === null) refuse(`archive: a listing line not in GNU tar's shape: ${l.slice(0, 80)}`);
    const [, type, rest] = m;
    const bad = (p) => p.startsWith("/") || p.split("/").includes("..");
    if (type === "-" || type === "d") {
      if (rest.includes(" -> ") || bad(rest)) refuse(`archive: an unsafe path ${rest}`);
      continue;
    }
    if (type !== "l") refuse(`archive: an entry of type ${type} (links are refused)`);
    const [path, target, extra] = rest.split(" -> ");
    const below = (path ?? "").split("/").slice(1).join("/");
    if (extra !== undefined || target === undefined || bad(path) || !Object.hasOwn(links, below) || links[below] !== target) refuse(`archive: not an allowed link ${rest}`);
  }
}

/** Python bytecode may sit nowhere in the inputs: the hashes cover sources, and Python would prefer a cached .pyc. */
function noBytecode(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "__pycache__" || e.name.endsWith(".pyc")) refuse(`inputs: Python bytecode at ${join(dir, e.name)}`);
    if (e.isDirectory()) noBytecode(join(dir, e.name));
  }
}

/** The one top-level directory an archive was extracted into (exactly one, a directory, a plain name). */
function soleDirectory(dir, what) {
  const tops = readdirSync(dir, { withFileTypes: true });
  if (tops.length !== 1 || !tops[0].isDirectory() || !SAFE_NAME.test(tops[0].name)) refuse(`${what}: the archive must hold exactly one top-level directory`);
  return tops[0].name;
}

/** The container's output, read without following any link it may have planted, as a regular file of bounded size. */
function readOutput(outDir, rel) {
  let at = outDir;
  for (const part of rel.split("/")) {
    at = join(at, part);
    let st;
    try {
      st = lstatSync(at);
    } catch {
      refuse("build: no pty.node");
    }
    if (st.isSymbolicLink()) refuse(`build: ${rel} has a symlink on its path`);
  }
  const fd = openSync(at, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0 || st.size > MAX_OUTPUT) refuse("build: pty.node is not a regular file of bounded size");
    const bytes = Buffer.alloc(st.size);
    if (readSync(fd, bytes, 0, st.size, 0) !== st.size) refuse("build: pty.node changed while it was read");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export async function buildNative({ manifest, repoRoot, workDir, exec, fetch, log = () => undefined, uid, gid }) {
  const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
  const pkgDir = join(repoRoot, "node_modules", "node-pty");
  const addonDir = join(repoRoot, "node_modules", "node-addon-api");
  verifyPackage({ manifest, lock, pkgDir });
  if (JSON.parse(readFileSync(join(addonDir, "package.json"), "utf8")).version !== manifest.nodeAddonApi.version) refuse("node-addon-api: installed version");
  const b = manifest.build;
  const rel = manifest.builder?.nodeRelease;
  if (!/^[a-z0-9.-]+(\/[a-z0-9._-]+)+$/.test(b?.image ?? "") || !/^sha256:[0-9a-f]{64}$/.test(b?.digest ?? "") || typeof b.headersFinalHost !== "string") refuse("manifest: build");
  if (!/^https:\/\/nodejs\.org\/dist\/v[0-9.]+\/node-v[0-9.]+-linux-x64\.tar\.xz$/.test(rel?.url ?? "") || !/^[0-9a-f]{64}$/.test(rel?.sha256 ?? "")) refuse("manifest: node release");
  // Names from the manifest enter file paths and the container's shell script: exact patterns only.
  if (!/^node-v[0-9.]+-headers\.tar\.gz$/.test(manifest.headers?.file ?? "")) refuse("manifest: headers file name");
  if (manifest.builder?.path !== "lib/node_modules/npm/node_modules/node-gyp") refuse("manifest: node-gyp path");
  if (!SAFE_PATH.test(workDir)) refuse("build: the work directory must be an absolute plain path");
  if (existsSync(workDir)) refuse("build: the work directory already exists");
  mkdirSync(workDir, { mode: 0o700 });
  const dockerConfig = join(workDir, "docker-config");
  mkdirSync(dockerConfig, { mode: 0o700 });
  const pinned = `${b.image}@${b.digest}`;
  const transcript = [];
  const run = async (argv, what, timeoutMs = 120_000) => {
    const r = await exec(argv, { timeoutMs, env: argv[0] === "docker" ? { DOCKER_CONFIG: dockerConfig } : {} });
    transcript.push(`$ ${argv.join(" ")}\n${r.stdout ?? ""}${r.stderr ?? ""}`);
    if (r.code !== 0) refuse(`${what}: exit ${r.code}\n${String(r.stderr ?? "").slice(-4000)}`);
    return r.stdout ?? "";
  };
  try {
    // 2. The image, by digest only.
    await run(["docker", "pull", pinned], "image pull", 600_000);
    const named = (await run(["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", pinned], "image inspect")).trim();
    if (!sameImage(JSON.parse(named || "[]") ?? [], b.image, b.digest)) refuse("image: the pulled image does not carry the pinned digest");

    // 3. The tools, offline.
    const versions = await run(["docker", "run", ...hardening({ uid, gid }), pinned, "dpkg-query", "-W", "-f", "${Package} ${Version}\\n", ...DPKG], "tool versions");
    const found = Object.fromEntries(versions.trim().split("\n").map((l) => l.trim().split(/\s+/)));
    for (const p of DPKG) if (found[p] !== b.tools?.[p]) refuse(`tools: ${p} is ${found[p] ?? "missing"}, not ${b.tools?.[p]}`);

    const inDir = join(workDir, "in");
    const outDir = join(workDir, "out");
    mkdirSync(inDir);
    mkdirSync(outDir);
    // 4. The toolchain: the official release, its hash checked before it is written.
    const node = await fetch(rel.url, { allowedHosts: NODE_HOSTS, maxBytes: 64 * 1024 * 1024, timeoutMs: 300_000 });
    transcript.push(`node release: ${[rel.url, ...node.redirects].join(" -> ")}`);
    if (sha256(node.bytes) !== rel.sha256) refuse("node release: sha256");
    const nodeTarball = join(workDir, "node-release.tar.xz");
    writeFileSync(nodeTarball, node.bytes);
    checkListing(await run(["tar", "-tvJf", nodeTarball], "node release listing"), { links: NODE_RELEASE_LINKS });
    mkdirSync(join(inDir, "node-release"));
    await run(["tar", "-xJf", nodeTarball, "--no-same-owner", "-C", join(inDir, "node-release")], "node release extract", 300_000);
    const nodeTree = join(inDir, "node-release", soleDirectory(join(inDir, "node-release"), "node release"));
    noBytecode(nodeTree);
    verifyBuilder({ manifest, nodeRoot: nodeTree });

    // 5. The headers: one download, every hop allow-listed, the final host pinned, the literal checked before writing.
    const got = await fetch(manifest.headers.url, { allowedHosts: HEADERS_HOSTS, maxBytes: 4 * 1024 * 1024, timeoutMs: 120_000 });
    log(`headers: ${[manifest.headers.url, ...got.redirects].join(" -> ")}`);
    transcript.push(`headers redirects: ${[manifest.headers.url, ...got.redirects].join(" -> ")}`);
    if (new URL(got.url).host !== b.headersFinalHost) refuse(`headers: final host ${new URL(got.url).host}`);
    verifyHeaders({ manifest, bytes: got.bytes });
    mkdirSync(join(inDir, "headers"));
    const tarball = join(workDir, manifest.headers.file);
    writeFileSync(tarball, got.bytes);
    checkListing(await run(["tar", "-tvzf", tarball], "headers listing"));
    await run(["tar", "-xzf", tarball, "--no-same-owner", "--no-same-permissions", "-C", join(inDir, "headers")], "headers extract");
    const headersDir = soleDirectory(join(inDir, "headers"), "headers");

    // 6. The sources (copies of the verified packages), then the offline build.
    cpSync(pkgDir, join(inDir, "src", "node-pty"), { recursive: true, verbatimSymlinks: true });
    cpSync(addonDir, join(inDir, "src", "node_modules", "node-addon-api"), { recursive: true, verbatimSymlinks: true });
    noBytecode(inDir);
    // The one reviewed source change (RR-120), unconditional: the build cannot run without it.
    const patch = applyNativePatch({ manifest, repoRoot, pkgDir: join(inDir, "src", "node-pty") });
    transcript.push(`patch ${patch.originalSha256} -> ${patch.patchedSha256} (patch ${patch.patchSha256})`);
    const nodeName = nodeTree.split("/").pop();
    const gyp = `/in/node-release/${nodeName}/${manifest.builder.path}/bin/node-gyp.js`;
    const script = ["set -eu", 'mkdir -p "$HOME"', "cp -R /in/src/. /out/", "cd /out/node-pty", `/in/node-release/${nodeName}/bin/node ${gyp} rebuild --release --nodedir=/in/headers/${headersDir}`].join(" && ");
    const argv = [
      "docker", "run", ...hardening({ uid, gid }),
      "--mount", `type=bind,src=${inDir},dst=/in,readonly`,
      "--mount", `type=bind,src=${outDir},dst=/out`,
      "--env", "HOME=/tmp/home", "--env", `PATH=/in/node-release/${nodeName}/bin:/usr/bin:/bin`, "--env", "PYTHONDONTWRITEBYTECODE=1",
      "--workdir", "/out", "--entrypoint", "/bin/sh", pinned, "-c", script,
    ];
    await run(argv, "build", 1_800_000);

    // 7. The output, read without following any link, and a copy of the verified bytes for the record.
    const bytes = readOutput(outDir, "node-pty/build/Release/pty.node");
    mkdirSync(join(workDir, "artifact"));
    const artifact = join(workDir, "artifact", "pty.node");
    writeFileSync(artifact, bytes, { flag: "wx", mode: 0o644 });
    return { sha256: sha256(bytes), output: artifact, logSha256: createHash("sha256").update(transcript.join("\n")).digest("hex"), image: pinned, tools: found, patch };
  } finally {
    // The log is kept whether the build passed or not (a failed build must be diagnosable).
    writeFileSync(join(workDir, "build.log"), transcript.join("\n"));
  }
}

/** The real exec: a child gets only PATH and HOME, plus what the call adds (DOCKER_CONFIG): no npm_config_*, no proxy, no tokens. */
export function makeExec(spawnSync, env = process.env) {
  return async (argv, { timeoutMs, env: extra = {} }) => {
    const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, env: { PATH: env.PATH ?? "/usr/bin:/bin", HOME: env.HOME ?? "/tmp", ...extra } });
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
}

/**
 * The real download: redirects followed by hand (at most 3), EVERY hop https and on the allow-list, a time bound, and the body
 * read with a size cap. Each hop is recorded.
 */
export function makeFetch(fetchImpl = globalThis.fetch) {
  return async (url, { allowedHosts, maxBytes, timeoutMs }) => {
    const allowed = (u) => {
      const p = new URL(u);
      if (p.protocol !== "https:") refuse(`download: ${p.protocol} is not https`);
      if (!allowedHosts.includes(p.host)) refuse(`download: ${p.host} is not an allowed host`);
    };
    allowed(url);
    const signal = AbortSignal.timeout(timeoutMs);
    const redirects = [];
    let at = url;
    for (let hop = 0; hop <= 3; hop++) {
      const r = await fetchImpl(at, { redirect: "manual", signal });
      if (r.status >= 300 && r.status < 400) {
        const next = new URL(r.headers.get("location") ?? "", at).href;
        allowed(next);
        redirects.push(next);
        at = next;
        continue;
      }
      if (!r.ok) refuse(`download: HTTP ${r.status}`);
      const declared = Number(r.headers.get("content-length") ?? "0");
      if (declared > maxBytes) refuse("download: larger than its cap");
      const chunks = [];
      let size = 0;
      for await (const chunk of r.body) {
        size += chunk.length;
        if (size > maxBytes) refuse("download: larger than its cap");
        chunks.push(chunk);
      }
      return { url: at, redirects, bytes: Buffer.concat(chunks) };
    }
    refuse("download: too many redirects");
  };
}

// The CLI: `node apps/desktop/scripts/build-native.mjs --out <work dir>`.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { spawnSync } = await import("node:child_process");
  const at = process.argv.indexOf("--out");
  if (at === -1) refuse("usage: build-native.mjs --out <work dir>");
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const manifest = readManifest(join(repoRoot, "apps", "desktop", "native", "node-pty.manifest.json"));
  const result = await buildNative({ manifest, repoRoot, workDir: process.argv[at + 1], exec: makeExec(spawnSync), fetch: makeFetch(), log: (l) => console.log(l), uid: process.getuid(), gid: process.getgid() });
  console.log(`native build: pty.node sha256 ${result.sha256}`);
  console.log(`native build: log sha256 ${result.logSha256}`);
  console.log(`native build: image ${result.image}; tools ${JSON.stringify(result.tools)}`);
  console.log(`native build: patch original ${result.patch.originalSha256} patch ${result.patch.patchSha256} patched ${result.patch.patchedSha256}`);
}
