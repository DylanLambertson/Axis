// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The Linux build of node-pty's native module (OS-3p P2, docs/design/own-shell-terminal-backend.md §5). Run explicitly
// (`node apps/desktop/scripts/build-native.mjs --out <dir>`), never as an install script. Every step's command is built here
// and run through an injected `exec`, so the tests assert the exact argv. It fails closed at the first mismatch.
//
// 1. The inputs: node-pty's lock entry and the toolchain's node-gyp (P1's checks), and node-addon-api's copy.
// 2. The image: pulled BY DIGEST only (never by tag), so the registry and docker check the manifest's bytes against the digest;
//    then `docker image inspect` must name exactly that digest. Nothing of the image runs before this.
// 3. The tools: a first, offline container prints the installed versions of make, g++, python3, binutils and libc6-dev; each
//    must be the manifest's exactly.
// 4. The headers: ONE fetch of the manifest's URL; every redirect is recorded and the final host must be the manifest's; the
//    bytes must match the committed sha256. The tarball is listed first: an absolute path, a `..` or a link refuses before
//    anything is extracted; then it is extracted without owners or modes.
// 5. The build: a second container with NO network, a read-only root, a non-root user, no capabilities, no new privileges, a
//    tmpfs for scratch and HOME (so no ~/.cache/node-gyp is reused), CPU, memory and pid limits, a time bound, and exactly two
//    bind mounts: the inputs read-only, one empty output directory writable. Its environment is only what is listed here (no
//    npm_config_*, no proxy). node-gyp runs from the pinned toolchain against the verified headers (--nodedir) and the pinned
//    root node-addon-api.
// 6. The record: the output's sha256 and the sha256 of the full build log are printed; nothing is cached between runs.
//    Staging (P1) still refuses linux-x64 until a reviewed commit promotes this output's hash (P3).
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NativeInputError, readManifest, sha256, verifyBuilder, verifyHeaders, verifyPackage } from "./native-stage.mjs";

const refuse = (why) => {
  throw new NativeInputError(why);
};
// The metapackages AND the compiler and interpreter that actually run (g++ is a metapackage for g++-12).
const DPKG = ["make", "g++", "g++-12", "gcc-12", "cpp-12", "libstdc++-12-dev", "python3", "python3.11", "binutils", "libc6-dev"];

/** The container's fixed hardening, asserted whole by the tests. */
export function hardening({ uid, gid }) {
  return ["--rm", "--pull=never", "--init", "--network", "none", "--read-only", "--user", `${uid}:${gid}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g", "--cpus", "2", "--memory", "4g", "--pids-limit", "512"];
}

/** The tar listing must hold only plain relative entries: no absolute path, no `..`, no link of any kind. */
export function checkListing(listing) {
  const lines = listing.split("\n").filter((l) => l.trim() !== "");
  if (lines.length === 0) refuse("headers: empty archive");
  for (const l of lines) {
    // `tar -tvzf`: the first character is the type; the path is the last field (a link shows `-> target`).
    const type = l[0];
    if (type !== "-" && type !== "d") refuse(`headers: an entry of type ${type} (links are refused)`);
    const path = l.split(/\s+/).slice(5).join(" ");
    if (path.startsWith("/") || path.split("/").includes("..") || path.includes(" -> ")) refuse(`headers: an unsafe path ${path}`);
  }
}

/** Docker reports `RepoDigests` in short form (`buildpack-deps@sha256:…`): compare the repository by its normalised name. */
export function sameImage(repoDigests, image, digest) {
  const norm = (name) => name.replace(/^docker\.io\//, "").replace(/^library\//, "");
  return repoDigests.some((d) => typeof d === "string" && d.endsWith(`@${digest}`) && norm(d.slice(0, d.length - digest.length - 1)) === norm(image));
}

export async function buildNative({ manifest, repoRoot, nodeRoot, workDir, exec, fetch, log = () => undefined, uid, gid }) {
  const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
  const pkgDir = join(repoRoot, "node_modules", "node-pty");
  const addonDir = join(repoRoot, "node_modules", "node-addon-api");
  verifyPackage({ manifest, lock, pkgDir });
  verifyBuilder({ manifest, nodeRoot });
  if (JSON.parse(readFileSync(join(addonDir, "package.json"), "utf8")).version !== manifest.nodeAddonApi.version) refuse("node-addon-api: installed version");
  const b = manifest.build;
  if (typeof b?.image !== "string" || !/^sha256:[0-9a-f]{64}$/.test(b.digest ?? "") || typeof b.headersFinalHost !== "string") refuse("manifest: build");
  if (existsSync(workDir)) refuse("build: the work directory already exists");
  const pinned = `${b.image}@${b.digest}`;
  const transcript = [];
  const run = async (argv, what, timeoutMs = 120_000) => {
    const r = await exec(argv, { timeoutMs });
    transcript.push(`$ ${argv.join(" ")}\n${r.stdout ?? ""}${r.stderr ?? ""}`);
    if (r.code !== 0) refuse(`${what}: exit ${r.code}\n${String(r.stderr ?? "").slice(-4000)}`);
    return r.stdout ?? "";
  };

  // 2. The image, by digest only.
  await run(["docker", "pull", pinned], "image pull", 600_000);
  const named = (await run(["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", pinned], "image inspect")).trim();
  if (!sameImage(JSON.parse(named || "[]") ?? [], b.image, b.digest)) refuse("image: the pulled image does not carry the pinned digest");

  // 3. The tools, offline.
  const versions = await run(["docker", "run", ...hardening({ uid, gid }), pinned, "dpkg-query", "-W", "-f", "${Package} ${Version}\\n", ...DPKG], "tool versions");
  const found = Object.fromEntries(versions.trim().split("\n").map((l) => l.trim().split(/\s+/)));
  for (const p of DPKG) if (found[p] !== b.tools?.[p]) refuse(`tools: ${p} is ${found[p] ?? "missing"}, not ${b.tools?.[p]}`);

  // 4. The headers: one fetch, its final host pinned, its bytes the literal, a safe listing.
  const got = await fetch(manifest.headers.url);
  const finalHost = new URL(got.url).host;
  log(`headers: ${[manifest.headers.url, ...(got.redirects ?? [])].join(" -> ")}`);
  transcript.push(`headers redirects: ${[manifest.headers.url, ...(got.redirects ?? [])].join(" -> ")}`);
  if (finalHost !== b.headersFinalHost) refuse(`headers: final host ${finalHost}`);
  verifyHeaders({ manifest, bytes: got.bytes });
  mkdirSync(workDir, { mode: 0o700 });
  const inDir = join(workDir, "in");
  const outDir = join(workDir, "out");
  mkdirSync(join(inDir, "headers"), { recursive: true });
  mkdirSync(outDir);
  const tarball = join(inDir, manifest.headers.file);
  writeFileSync(tarball, got.bytes);
  checkListing(await run(["tar", "-tvzf", tarball], "headers listing"));
  await run(["tar", "-xzf", tarball, "--no-same-owner", "--no-same-permissions", "-C", join(inDir, "headers")], "headers extract");
  const tops = readdirSync(join(inDir, "headers"));
  if (tops.length !== 1) refuse("headers: the archive must hold exactly one top-level directory");
  const nodedir = join(inDir, "headers", tops[0]);

  // 5. The inputs, all under ONE read-only mount: the toolchain (copied, then verified again where it will run), the headers and
  // a copy of the verified packages. Then the offline build.
  cpSync(nodeRoot, join(inDir, "node"), { recursive: true, verbatimSymlinks: true });
  verifyBuilder({ manifest, nodeRoot: join(inDir, "node") });
  cpSync(pkgDir, join(inDir, "src", "node-pty"), { recursive: true, verbatimSymlinks: true });
  cpSync(addonDir, join(inDir, "src", "node_modules", "node-addon-api"), { recursive: true, verbatimSymlinks: true });
  const gyp = `/in/node/${manifest.builder.path}/bin/node-gyp.js`;
  const script = ["set -eu", 'mkdir -p "$HOME"', "cp -R /in/src/. /out/", "cd /out/node-pty", `/in/node/bin/node ${gyp} rebuild --release --nodedir=/in/headers/${nodedir.split("/").pop()}`].join(" && ");
  const argv = [
    "docker", "run", ...hardening({ uid, gid }),
    "--mount", `type=bind,src=${inDir},dst=/in,readonly`,
    "--mount", `type=bind,src=${outDir},dst=/out`,
    "--env", "HOME=/tmp/home", "--env", "PATH=/in/node/bin:/usr/bin:/bin",
    "--workdir", "/out", "--entrypoint", "/bin/sh", pinned, "-c", script,
  ];
  try {
    await run(argv, "build", 1_800_000);
  } finally {
    // The log is kept whether the build passed or not (a failed build must be diagnosable).
    writeFileSync(join(workDir, "build.log"), transcript.join("\n"));
  }
  const output = join(outDir, "node-pty", "build", "Release", "pty.node");
  if (!existsSync(output)) refuse("build: no pty.node");
  return { sha256: sha256(readFileSync(output)), output, logSha256: createHash("sha256").update(transcript.join("\n")).digest("hex"), image: pinned, tools: found };
}

/** The real exec: the child gets only PATH and HOME (no npm_config_*, no proxy, no tokens). */
export function makeExec(spawnSync, env = process.env) {
  return async (argv, { timeoutMs }) => {
    const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, env: { PATH: env.PATH ?? "/usr/bin:/bin", HOME: env.HOME ?? "/tmp" } });
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
}

/** The real headers fetch: redirects followed by hand (at most 3, https only), so every hop is recorded. */
export function makeFetch(fetchImpl = globalThis.fetch) {
  return async (url) => {
    const redirects = [];
    let at = url;
    for (let hop = 0; hop <= 3; hop++) {
      const r = await fetchImpl(at, { redirect: "manual" });
      if (r.status >= 300 && r.status < 400) {
        const next = new URL(r.headers.get("location") ?? "", at).href;
        if (!next.startsWith("https://")) refuse("headers: a redirect away from https");
        redirects.push(next);
        at = next;
        continue;
      }
      if (!r.ok) refuse(`headers: HTTP ${r.status}`);
      return { url: at, redirects, bytes: Buffer.from(await r.arrayBuffer()) };
    }
    refuse("headers: too many redirects");
  };
}

// The CLI: `node apps/desktop/scripts/build-native.mjs --out <work dir>`.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { spawnSync } = await import("node:child_process");
  const at = process.argv.indexOf("--out");
  if (at === -1) refuse("usage: build-native.mjs --out <work dir>");
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const manifest = readManifest(join(repoRoot, "apps", "desktop", "native", "node-pty.manifest.json"));
  const exec = makeExec(spawnSync);
  const fetchOnce = makeFetch();
  const result = await buildNative({ manifest, repoRoot, nodeRoot: dirname(dirname(process.execPath)), workDir: process.argv[at + 1], exec, fetch: fetchOnce, log: (l) => console.log(l), uid: process.getuid(), gid: process.getgid() });
  console.log(`native build: pty.node sha256 ${result.sha256}`);
  console.log(`native build: log sha256 ${result.logSha256}`);
  console.log(`native build: image ${result.image}; tools ${JSON.stringify(result.tools)}`);
}
