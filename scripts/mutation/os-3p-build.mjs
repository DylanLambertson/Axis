// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3p P2, the Linux build of node-pty's native module (apps/desktop/scripts/build-native.mjs): each mutant
// edits the script in place, runs its test, and restores it (run.mjs).
//
//   node scripts/mutation/os-3p-build.mjs "$PWD"
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const F = { b: `${root}/apps/desktop/scripts/build-native.mjs` };
const T = { b: [`${root}/apps/desktop/test/native-build.test.mjs`] };
const M = [
  // the image
  ["b", "the image pulled by tag", 'await run(["docker", "pull", pinned], "image pull", 600_000);', 'await run(["docker", "pull", `${b.image}:bookworm`], "image pull", 600_000);'],
  ["b", "the pulled digest not checked", 'if (!sameImage(JSON.parse(named || "[]") ?? [], b.image, b.digest)) refuse("image: the pulled image does not carry the pinned digest");', ""],
  ["b", "another repository with the same digest accepted", "&& norm(d.slice(0, d.length - digest.length - 1)) === norm(image)", ""],
  ["b", "the docker client config not emptied", 'env: argv[0] === "docker" ? { DOCKER_CONFIG: dockerConfig } : {}', "env: {}"],
  ["b", "a tool version not checked", "for (const p of DPKG) if (found[p] !== b.tools?.[p]) refuse", "for (const p of []) if (found[p] !== b.tools?.[p]) refuse"],
  ["b", "the compiler packages not recorded", '"g++-12", "gcc-12", "cpp-12", "libstdc++-12-dev", ', ""],
  // the toolchain
  ["b", "the release's hash not checked", 'if (sha256(node.bytes) !== rel.sha256) refuse("node release: sha256");', ""],
  ["b", "the release written before its hash is checked", 'if (sha256(node.bytes) !== rel.sha256) refuse("node release: sha256");\n    const nodeTarball = join(workDir, "node-release.tar.xz");\n    writeFileSync(nodeTarball, node.bytes);', 'const nodeTarball = join(workDir, "node-release.tar.xz");\n    writeFileSync(nodeTarball, node.bytes);\n    if (sha256(node.bytes) !== rel.sha256) refuse("node release: sha256");'],
  ["b", "the extracted toolchain not verified", "verifyBuilder({ manifest, nodeRoot: nodeTree });", ""],
  ["b", "bytecode in the toolchain accepted", "    noBytecode(nodeTree);\n", ""],
  ["b", "the release fetched from any host", "allowedHosts: NODE_HOSTS,", "allowedHosts: [...NODE_HOSTS, ...HEADERS_HOSTS],"],
  // the headers
  ["b", "the headers' final host not pinned", "if (new URL(got.url).host !== b.headersFinalHost) refuse(`headers: final host ${new URL(got.url).host}`);", ""],
  ["b", "the final host compared without its port", "if (new URL(got.url).host !== b.headersFinalHost)", "if (new URL(got.url).hostname !== b.headersFinalHost)"],
  ["b", "the headers' hash not checked", "verifyHeaders({ manifest, bytes: got.bytes });", ""],
  ["b", "the headers written before their hash is checked", "verifyHeaders({ manifest, bytes: got.bytes });\n    mkdirSync(join(inDir, \"headers\"));\n    const tarball = join(workDir, manifest.headers.file);\n    writeFileSync(tarball, got.bytes);", "mkdirSync(join(inDir, \"headers\"));\n    const tarball = join(workDir, manifest.headers.file);\n    writeFileSync(tarball, got.bytes);\n    verifyHeaders({ manifest, bytes: got.bytes });"],
  ["b", "an unsafe headers listing extracted", 'checkListing(await run(["tar", "-tvzf", tarball], "headers listing"));', 'await run(["tar", "-tvzf", tarball], "headers listing");'],
  ["b", "the headers extracted keeping owners", '"--no-same-owner", "--no-same-permissions", ', '"--no-same-permissions", '],
  ["b", "two top-level directories accepted", "if (tops.length !== 1 || ", "if ("],
  // the listing
  ["b", "any link accepted in the listing", "if (type !== \"l\") refuse", "if (false) refuse", "a hard link, device or fifo carries no ' -> ' target in GNU tar's listing, so the allow-list check refuses it in any case (two guards; the type check gives the clearer message)"],
  ["b", "a link not on the allow-list accepted", "|| !Object.hasOwn(links, below) || links[below] !== target) refuse", ") refuse"],
  ["b", "a known link with another target accepted", " || links[below] !== target) refuse", ") refuse"],
  ["b", "the release's listing not checked", 'checkListing(await run(["tar", "-tvJf", nodeTarball], "node release listing"), { links: NODE_RELEASE_LINKS });', 'await run(["tar", "-tvJf", nodeTarball], "node release listing");'],
  ["b", "bytecode in the copied sources accepted", "    noBytecode(inDir);\n", ""],
  ["b", "a headers file name with a path accepted", 'if (!/^node-v[0-9.]+-headers\\.tar\\.gz$/.test(manifest.headers?.file ?? "")) refuse("manifest: headers file name");', ""],
  ["b", "another node-gyp path accepted", 'if (manifest.builder?.path !== "lib/node_modules/npm/node_modules/node-gyp") refuse("manifest: node-gyp path");', ""],
  ["b", "the release's size cap raised", "maxBytes: 64 * 1024 * 1024, timeoutMs: 300_000", "maxBytes: 640 * 1024 * 1024, timeoutMs: 300_000"],
  ["b", "the release's time bound removed", "maxBytes: 64 * 1024 * 1024, timeoutMs: 300_000", "maxBytes: 64 * 1024 * 1024, timeoutMs: 3_000_000"],
  ["b", "the output cap raised", "const MAX_OUTPUT = 16 * 1024 * 1024;", "const MAX_OUTPUT = 160 * 1024 * 1024;"],
  ["b", "the short-read check dropped", 'if (readSync(fd, bytes, 0, st.size, 0) !== st.size) refuse("build: pty.node changed while it was read");', "readSync(fd, bytes, 0, st.size, 0);", "a regular file opened with O_NOFOLLOW and read once at its fstat size: a short read needs the file to shrink between fstat and read, which a test cannot stage without injecting fs (a backstop)"],
  ["b", "a parent path accepted", 'const bad = (p) => p.startsWith("/") || p.split("/").includes("..");', 'const bad = (p) => p.startsWith("/");'],
  ["b", "an arrow in a plain entry accepted", 'if (rest.includes(" -> ") || bad(rest))', "if (bad(rest))"],
  ["b", "a non-GNU listing accepted", "if (m === null) refuse(`archive: a listing line not in GNU tar's shape: ${l.slice(0, 80)}`);", "if (m === null) continue;"],
  // the container
  ["b", "the network left on", '"--network", "none", ', ""],
  ["b", "a writable root", '"--read-only", ', ""],
  ["b", "capabilities kept", '"--cap-drop", "ALL", ', ""],
  ["b", "new privileges allowed", '"--security-opt", "no-new-privileges", ', ""],
  ["b", "a run that may pull", '"--pull=never", ', ""],
  ["b", "no pid limit", ', "--pids-limit", "512"', ""],
  ["b", "the inputs mounted writable", "dst=/in,readonly`", "dst=/in`"],
  ["b", "the docker socket mounted in", '"--mount", `type=bind,src=${outDir},dst=/out`,', '"--mount", `type=bind,src=${outDir},dst=/out`, "-v", "/var/run/docker.sock:/var/run/docker.sock",'],
  ["b", "Python allowed to write bytecode", ', "--env", "PYTHONDONTWRITEBYTECODE=1"', ""],
  ["b", "no time bound on the build", 'await run(argv, "build", 1_800_000);', 'await run(argv, "build", 0);'],
  ["b", "an unsafe work directory accepted", 'if (!SAFE_PATH.test(workDir)) refuse("build: the work directory must be an absolute plain path");', ""],
  ["b", "the work directory left open", "mkdirSync(workDir, { mode: 0o700 });", "mkdirSync(workDir, { mode: 0o777 });"],
  // the output
  ["b", "a symlinked output followed", "if (st.isSymbolicLink()) refuse(`build: ${rel} has a symlink on its path`);", ""],
  ["b", "an output of any type or size accepted", "if (!st.isFile() || st.size === 0 || st.size > MAX_OUTPUT) refuse", "if (false) refuse"],
  ["b", "a failed build leaves no log", "    writeFileSync(join(workDir, \"build.log\"), transcript.join(\"\\n\"));\n  }\n}", "  }\n}"],
  // the real exec and download
  ["b", "the exec passes the whole environment", "env: { PATH: env.PATH ?? \"/usr/bin:/bin\", HOME: env.HOME ?? \"/tmp\", ...extra }", "env: { ...env, ...extra }"],
  ["b", "a hop's host not checked", 'if (!allowedHosts.includes(p.host)) refuse(`download: ${p.host} is not an allowed host`);', ""],
  ["b", "plain http accepted", 'if (p.protocol !== "https:") refuse(`download: ${p.protocol} is not https`);', ""],
  ["b", "unbounded redirects", "for (let hop = 0; hop <= 3; hop++) {", "for (let hop = 0; hop <= 30; hop++) {"],
  ["b", "redirects followed by fetch itself", 'redirect: "manual", signal', 'redirect: "follow", signal'],
  ["b", "no time bound on a download", 'redirect: "manual", signal', 'redirect: "manual"'],
  ["b", "no size cap on a body", '        if (size > maxBytes) refuse("download: larger than its cap");\n', ""],
];
runMutants({ root, files: F, tests: T, mutants: M });
