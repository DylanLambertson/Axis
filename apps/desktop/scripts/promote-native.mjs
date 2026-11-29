// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The promotion of the first Linux build of node-pty's native module (OS-3p P3, docs/design/own-shell-terminal-backend.md §5).
// Trust on first use: there is no earlier hash to check the first build against, so this records what produced it, and only a
// reviewed commit of the manifest change it writes makes staging accept that hash.
//
//   node apps/desktop/scripts/promote-native.mjs --runs <id> <id> --out <dir>      prepare: attestation + manifest change
//   node apps/desktop/scripts/promote-native.mjs --verify-asset <attestation>        after the owner's upload: check the asset
//
// It refuses unless:
// - every run is a SUCCESSFUL `push` to `main` of the native-build workflow (a pull request's run executes that PR's own code),
//   at a commit that is on origin/main (so it was reviewed and merged);
// - each run's artifact holds exactly build.log and artifact/pty.node, read as regular files of bounded size (never through a link), and
//   the pty.node hash is the one that run itself printed;
// - at least two runs, of different commits or not, give the IDENTICAL pty.node sha256.
// It then writes the attestation (apps/desktop/native/attestations/linux-x64-<sha256>.json) binding each run id AND commit, the
// image, the tools, the output's and each log's sha256, and the archived asset's name; and switches the manifest's linux-x64
// entry from "unpromoted" to that one hash. The log archive is an OUTWARD action (a release asset on `native-build-records`):
// this script never uploads anything; it prints the exact command for the repository owner, and `--verify-asset` checks the
// uploaded asset's hash against the attestation afterwards. The promotion commit is accepted only once that check passed.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NativeInputError, readManifest } from "./native-stage.mjs";

const refuse = (why) => {
  throw new NativeInputError(why);
};
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
export const WORKFLOW = "Native build (advisory)";
export const ARTIFACT = "native-build-linux-x64";
export const RELEASE = "native-build-records";
const MAX_FILE = 64 * 1024 * 1024;
const RUN_ID = /^[0-9]{1,20}$/;
const SHA40 = /^[0-9a-f]{40}$/;

/** A file read as a regular file of bounded size, never through a link (lstat, then O_NOFOLLOW). */
export function readRegular(path) {
  const st = lstatSync(path);
  if (!st.isFile()) refuse(`${path}: not a regular file`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const f = fstatSync(fd);
    if (!f.isFile() || f.size === 0 || f.size > MAX_FILE) refuse(`${path}: not a regular file of bounded size`);
    const bytes = Buffer.alloc(f.size);
    if (readSync(fd, bytes, 0, f.size, 0) !== f.size) refuse(`${path}: changed while it was read`);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** One run: its record from the API, its own printed hashes, and its artifact, each checked. */
async function oneRun({ gh, git, runId, workDir }) {
  if (!RUN_ID.test(runId)) refuse(`run ${runId}: not a run id`);
  const run = JSON.parse(await gh(["run", "view", runId, "--json", "databaseId,event,headBranch,headSha,conclusion,workflowName,status"]));
  if (String(run.databaseId) !== runId || run.workflowName !== WORKFLOW || run.event !== "push" || run.headBranch !== "main" || run.status !== "completed" || run.conclusion !== "success" || !SHA40.test(run.headSha ?? "")) {
    refuse(`run ${runId}: not a successful push to main of the native build`);
  }
  // The commit must be on main: it was reviewed and merged (a push run of a branch is not enough).
  if ((await git(["merge-base", "--is-ancestor", run.headSha, "origin/main"])).code !== 0) refuse(`run ${runId}: ${run.headSha} is not on origin/main`);
  const log = await gh(["run", "view", runId, "--log"]);
  const printed = /native build: pty\.node sha256 ([0-9a-f]{64})/.exec(log)?.[1];
  const printedLog = /native build: log sha256 ([0-9a-f]{64})/.exec(log)?.[1];
  const image = /native build: image (\S+);/.exec(log)?.[1];
  if (printed === undefined || printedLog === undefined || image === undefined) refuse(`run ${runId}: its log does not carry the build's record`);
  const dir = join(workDir, `run-${runId}`);
  if (existsSync(dir)) refuse(`run ${runId}: the download directory already exists`);
  mkdirSync(dir, { recursive: true });
  await gh(["run", "download", runId, "--name", ARTIFACT, "--dir", dir]);
  // The artifact as the native-build job uploads it: build.log and artifact/pty.node, nothing else, no link anywhere.
  const names = readdirSync(dir).sort();
  if (JSON.stringify(names) !== JSON.stringify(["artifact", "build.log"]) || !lstatSync(join(dir, "artifact")).isDirectory() || JSON.stringify(readdirSync(join(dir, "artifact"))) !== JSON.stringify(["pty.node"])) {
    refuse(`run ${runId}: the artifact must hold exactly build.log and artifact/pty.node (it holds ${names.join(", ")})`);
  }
  const node = readRegular(join(dir, "artifact", "pty.node"));
  const buildLog = readRegular(join(dir, "build.log"));
  if (sha256(node) !== printed) refuse(`run ${runId}: the artifact's pty.node is not the hash the run printed`);
  if (sha256(buildLog) !== printedLog) refuse(`run ${runId}: the artifact's build.log is not the hash the run printed`);
  return { runId, commit: run.headSha, image, sha256: printed, logSha256: printedLog, logPath: join(dir, "build.log") };
}

/** Prepare the promotion: the attestation and the manifest change, and the owner's upload command. Uploads nothing. */
export async function prepare({ manifestPath, attestationsDir, runIds, workDir, gh, git, repo }) {
  if (runIds.length < 2) refuse("promotion: at least two runs");
  if (new Set(runIds).size !== runIds.length) refuse("promotion: the same run twice");
  const manifest = readManifest(manifestPath);
  if (manifest.native["linux-x64"] !== "unpromoted") refuse("promotion: linux-x64 is already promoted (a new output needs its own reviewed change)");
  const runs = [];
  for (const id of runIds) runs.push(await oneRun({ gh, git, runId: id, workDir }));
  const hashes = new Set(runs.map((r) => r.sha256));
  if (hashes.size !== 1) refuse(`promotion: the runs disagree on pty.node (${[...hashes].join(", ")})`);
  const expected = `${manifest.build.image}@${manifest.build.digest}`;
  for (const r of runs) if (r.image !== expected) refuse(`run ${r.runId}: built in ${r.image}, not the manifest's image`);
  const hash = runs[0].sha256;
  const asset = `linux-x64-${hash}-run-${runs[0].runId}.log`;
  const attestation = {
    kind: "axis.native-build/1",
    platform: "linux-x64",
    file: "build/Release/pty.node",
    sha256: hash,
    image: expected,
    tools: manifest.build.tools,
    nodeRelease: manifest.builder.nodeRelease,
    headers: { file: manifest.headers.file, sha256: manifest.headers.sha256 },
    package: { name: manifest.package.name, version: manifest.package.version, integrity: manifest.package.integrity },
    runs: runs.map((r) => ({ runId: r.runId, commit: r.commit, logSha256: r.logSha256 })),
    archive: { release: RELEASE, asset, sha256: runs[0].logSha256, of: `run ${runs[0].runId}'s build.log` },
  };
  mkdirSync(attestationsDir, { recursive: true });
  const attestationPath = join(attestationsDir, `linux-x64-${hash}.json`);
  writeFileSync(attestationPath, `${JSON.stringify(attestation, null, 2)}\n`, { flag: "wx" });
  const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  raw.native["linux-x64"] = [{ path: "build/Release/pty.node", sha256: hash }];
  writeFileSync(manifestPath, `${JSON.stringify(raw, null, 2)}\n`);
  // The owner's command (an outward action: never run here).
  const command = [
    `gh release view ${RELEASE} --repo ${repo} >/dev/null 2>&1 || gh release create ${RELEASE} --repo ${repo} --title "Native build records" --notes "Build logs of promoted native outputs (OS-3p)."`,
    `gh release upload ${RELEASE} --repo ${repo} '${runs[0].logPath}#${asset}'`,
  ];
  return { attestationPath, attestation, command };
}

/** After the owner's upload: the asset must exist under its name and hash to the attestation's record. Read-only. */
export async function verifyAsset({ attestationPath, gh, workDir }) {
  const a = JSON.parse(readFileSync(attestationPath, "utf8"));
  if (a.kind !== "axis.native-build/1" || typeof a.archive?.asset !== "string" || !/^linux-x64-[0-9a-f]{64}-run-[0-9]{1,20}\.log$/.test(a.archive.asset)) refuse("attestation: malformed");
  if (existsSync(workDir)) refuse("verify: the download directory already exists");
  mkdirSync(workDir, { recursive: true });
  await gh(["release", "download", a.archive.release, "--pattern", a.archive.asset, "--dir", workDir]);
  const bytes = readRegular(join(workDir, a.archive.asset));
  if (sha256(bytes) !== a.archive.sha256) refuse("verify: the archived log does not match the attestation");
  return true;
}

// The CLI.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { spawnSync } = await import("node:child_process");
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const run = (cmd) => async (args) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", cwd: repoRoot, maxBuffer: 512 * 1024 * 1024 });
    if (cmd === "gh" && r.status !== 0) refuse(`gh ${args.slice(0, 2).join(" ")}: exit ${r.status}\n${r.stderr}`);
    return cmd === "git" ? { code: r.status ?? 1 } : r.stdout;
  };
  const gh = run("gh");
  const git = run("git");
  const at = (flag) => process.argv.indexOf(flag);
  if (at("--verify-asset") !== -1) {
    await verifyAsset({ attestationPath: process.argv[at("--verify-asset") + 1], gh, workDir: process.argv[at("--out") + 1] });
    console.log("verify: the archived log matches the attestation");
  } else {
    const runIds = process.argv.slice(at("--runs") + 1).filter((x) => RUN_ID.test(x));
    const repo = JSON.parse(await gh(["repo", "view", "--json", "nameWithOwner"])).nameWithOwner;
    const out = await prepare({ manifestPath: join(repoRoot, "apps/desktop/native/node-pty.manifest.json"), attestationsDir: join(repoRoot, "apps/desktop/native/attestations"), runIds, workDir: process.argv[at("--out") + 1], gh, git, repo });
    console.log(`promotion prepared: ${out.attestationPath}`);
    console.log("THE REPOSITORY OWNER runs (an outward action; this script never does):");
    for (const c of out.command) console.log(`  ${c}`);
    console.log(`then: node apps/desktop/scripts/promote-native.mjs --verify-asset ${out.attestationPath} --out <fresh dir>`);
  }
}
