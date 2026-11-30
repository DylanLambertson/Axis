// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The promotion of the first Linux build of node-pty's native module (OS-3p P3, docs/design/own-shell-terminal-backend.md §5).
// Trust on first use: there is no earlier hash to check the first build against, so this records what produced it, and only a
// reviewed commit of the manifest change it writes makes staging accept that hash.
//
//   node apps/desktop/scripts/promote-native.mjs --runs <id> <id> --out <new dir>      prepare: attestation + manifest change
//   node apps/desktop/scripts/promote-native.mjs --verify-asset <attestation> --out <new dir>   after the owner's upload
//
// Everything is read from the canonical repository (REPO, a constant: never the checkout's remotes or a local ref). It refuses
// unless:
// - every run is a SUCCESSFUL `push` to `main` of .github/workflows/native-build.yml in REPO (a pull request's run executes that
//   PR's own code), at a commit that is on REPO's main (compared by the API: reviewed and merged);
// - at that commit, the manifest equals the current one (all but its linux-x64 entry) and the lock's node-pty and node-addon-api
//   entries equal the current ones, so the run built exactly the inputs this promotion names;
// - the build job's log carries each record line exactly once, its image and tools are the manifest's, and the artifact holds
//   exactly build.log and artifact/pty.node, read as regular files with no link on the path, equal to the hashes it printed;
// - at least two runs, at DISTINCT commits, give the IDENTICAL pty.node sha256: two runners, two reviewed commits, the same
//   inputs, the same bytes.
// It then writes the attestation (apps/desktop/native/attestations/linux-x64-<sha256>.json) and switches the manifest's
// linux-x64 entry from "unpromoted" to that one hash (nothing else in the file changes). The log archive is an OUTWARD action (a
// release asset on `native-build-records`): this script never uploads anything; it prints the exact command for the repository
// owner, and `--verify-asset` checks the uploaded asset against the attestation. That check is process, not code: the promotion
// pull request is not merged until its output is in the pull request (§5).
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { NativeInputError, readManifest } from "./native-stage.mjs";

const refuse = (why) => {
  throw new NativeInputError(why);
};
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
export const REPO = "DylanLambertson/Axis";
export const WORKFLOW_PATH = ".github/workflows/native-build.yml";
export const WORKFLOW = "Native build (advisory)";
export const JOB = "Native build (node-pty, linux-x64, advisory)";
export const ARTIFACT = "native-build-linux-x64";
export const RELEASE = "native-build-records";
const MANIFEST_PATH = "apps/desktop/native/node-pty.manifest.json";
const MAX_FILE = 64 * 1024 * 1024;
const RUN_ID = /^[0-9]{1,20}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;
const ASSET = /^linux-x64-[0-9a-f]{64}-run-[0-9]{1,20}\.log$/;

/** A new private directory: never an existing one (no recursive mkdir, EEXIST refuses), mode 0700. */
function freshDir(path) {
  if (!SAFE_PATH.test(path) || path.split("/").includes("..")) refuse(`${path}: not a plain absolute path`);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (e) {
    refuse(`${path}: ${e.code === "EEXIST" ? "already exists" : e.code}`);
  }
  return path;
}

/** `rel` below `base`, read as a regular file of bounded size: no link on ANY component (lstat each), then O_NOFOLLOW. */
export function readRegular(base, rel) {
  const parts = rel.split("/");
  for (let k = 1; k <= parts.length; k++) {
    const st = lstatSync(join(base, ...parts.slice(0, k)));
    if (st.isSymbolicLink() || (k < parts.length && !st.isDirectory()) || (k === parts.length && !st.isFile())) refuse(`${rel}: not a regular file (a link or another type on its path)`);
  }
  const fd = openSync(join(base, rel), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const f = fstatSync(fd);
    if (!f.isFile() || f.size === 0 || f.size > MAX_FILE) refuse(`${rel}: not a regular file of bounded size`);
    const bytes = Buffer.alloc(f.size);
    if (readSync(fd, bytes, 0, f.size, 0) !== f.size) refuse(`${rel}: changed while it was read`);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** The one line of the build job's log carrying `marker`: exactly one, or refused. */
function marker(log, runId, re) {
  const hits = log.split("\n").filter((l) => l.startsWith(`${JOB}\t`)).map((l) => re.exec(l)).filter(Boolean);
  if (hits.length !== 1) refuse(`run ${runId}: its log must carry the build's record exactly once`);
  return hits[0][1];
}

const withoutLinux = (m) => ({ ...m, native: { ...m.native, "linux-x64": null } });
const lockEntries = (lock) => [lock?.packages?.["node_modules/node-pty"], lock?.packages?.["node_modules/node-addon-api"]];
// Every API call names the host too (never gh's configured default).
const api = (gh, ...rest) => gh(["api", "--hostname", "github.com", ...rest]);
const raw = async (gh, path, ref) => api(gh, "-H", "Accept: application/vnd.github.raw+json", `repos/${REPO}/contents/${path}?ref=${ref}`);

/** One run: its record from the API, the inputs at its commit, its own printed record, and its artifact, each checked. */
async function oneRun({ gh, runId, workDir, manifest, lock }) {
  if (!RUN_ID.test(runId)) refuse(`run ${runId}: not a run id`);
  const run = JSON.parse(await api(gh, `repos/${REPO}/actions/runs/${runId}`));
  if (String(run.id) !== runId || run.path !== WORKFLOW_PATH || run.name !== WORKFLOW || run.head_repository?.full_name !== REPO || run.event !== "push" || run.head_branch !== "main" || run.status !== "completed" || run.conclusion !== "success" || !Number.isInteger(run.run_attempt)) {
    refuse(`run ${runId}: not a successful push to main of ${WORKFLOW_PATH} in ${REPO}`);
  }
  // The shape check also keeps the commit from being anything but a hash inside the API paths below.
  if (!SHA40.test(run.head_sha ?? "")) refuse(`run ${runId}: not a commit hash`);
  const commit = run.head_sha;
  // On REPO's main branch (reviewed and merged; refs/heads/ so a tag named main cannot stand in): main...commit is "identical"
  // or "behind", never "ahead" or "diverged".
  const status = JSON.parse(await api(gh, `repos/${REPO}/compare/refs/heads/main...${commit}`)).status;
  if (status !== "identical" && status !== "behind") refuse(`run ${runId}: ${commit} is not on ${REPO}'s main`);
  // The run built exactly these inputs.
  if (!isDeepStrictEqual(withoutLinux(JSON.parse(await raw(gh, MANIFEST_PATH, commit))), withoutLinux(manifest))) refuse(`run ${runId}: the manifest at ${commit} is not the one promoted`);
  if (!isDeepStrictEqual(lockEntries(JSON.parse(await raw(gh, "package-lock.json", commit))), lockEntries(lock))) refuse(`run ${runId}: the lock at ${commit} is not the one promoted`);
  const blob = async (path) => {
    const sha = JSON.parse(await api(gh, `repos/${REPO}/contents/${path}?ref=${commit}`)).sha;
    if (!/^[0-9a-f]{40}$/.test(sha ?? "")) refuse(`run ${runId}: no blob for ${path}`);
    return sha;
  };
  const log = await gh(["run", "view", runId, "-R", REPO, "--log"]);
  const printed = marker(log, runId, /\bnative build: pty\.node sha256 ([0-9a-f]{64})\s*$/);
  const printedLog = marker(log, runId, /\bnative build: log sha256 ([0-9a-f]{64})\s*$/);
  const line = marker(log, runId, /\bnative build: (image \S+; tools \{.*\})\s*$/);
  const [, img, toolsJson] = /^image (\S+); tools (\{.*\})$/.exec(line);
  const expected = `${manifest.build.image}@${manifest.build.digest}`;
  if (img !== expected) refuse(`run ${runId}: built in ${img}, not the manifest's image`);
  if (!isDeepStrictEqual(JSON.parse(toolsJson), manifest.build.tools)) refuse(`run ${runId}: built with other tools than the manifest's`);
  // The source change the run applied (RR-120): exactly the manifest's three hashes, printed once by the build.
  const patchLine = marker(log, runId, /\bnative build: (patch original [0-9a-f]{64} patch [0-9a-f]{64} patched [0-9a-f]{64})\s*$/);
  const p = manifest.patch;
  if (patchLine !== `patch original ${p.originalSha256} patch ${p.patchSha256} patched ${p.patchedSha256}`) refuse(`run ${runId}: built with another source change than the manifest's`);
  const dir = freshDir(join(workDir, `run-${runId}`));
  await gh(["run", "download", runId, "-R", REPO, "--name", ARTIFACT, "--dir", dir]);
  // The artifact as the native-build job uploads it: build.log and artifact/pty.node, nothing else, no link anywhere.
  const names = readdirSync(dir).sort();
  const art = join(dir, "artifact");
  if (!isDeepStrictEqual(names, ["artifact", "build.log"]) || !lstatSync(art).isDirectory() || !isDeepStrictEqual(readdirSync(art), ["pty.node"])) {
    refuse(`run ${runId}: the artifact must hold exactly build.log and artifact/pty.node (it holds ${names.join(", ")})`);
  }
  if (sha256(readRegular(dir, "artifact/pty.node")) !== printed) refuse(`run ${runId}: the artifact's pty.node is not the hash the run printed`);
  if (sha256(readRegular(dir, "build.log")) !== printedLog) refuse(`run ${runId}: the artifact's build.log is not the hash the run printed`);
  return {
    record: { runId, attempt: run.run_attempt, commit, logSha256: printedLog, buildScriptBlob: await blob("apps/desktop/scripts/build-native.mjs"), workflowBlob: await blob(WORKFLOW_PATH) },
    sha256: printed,
    logPath: join(dir, "build.log"),
  };
}

/** The manifest's text with ONLY its linux-x64 entry changed (no reformatting), or refused. */
export function promotedText(text, hash) {
  const from = '    "linux-x64": "unpromoted"';
  if (text.split(from).length !== 2) refuse("promotion: linux-x64 is not exactly once \"unpromoted\" (already promoted? a new output needs its own reviewed change)");
  const entry = [{ path: "build/Release/pty.node", sha256: hash }];
  const out = text.replace(from, `    "linux-x64": ${JSON.stringify(entry, null, 2).replaceAll("\n", "\n    ")}`);
  const want = JSON.parse(text);
  want.native["linux-x64"] = entry;
  if (!isDeepStrictEqual(JSON.parse(out), want)) refuse("promotion: the manifest rewrite changed more than linux-x64");
  return out;
}

/** Prepare the promotion: the attestation and the manifest change, and the owner's upload command. Uploads nothing. */
export async function prepare({ manifestPath, lockPath, attestationsDir, runIds, workDir, gh, rename = renameSync }) {
  if (runIds.length < 2) refuse("promotion: at least two runs");
  if (new Set(runIds).size !== runIds.length) refuse("promotion: the same run twice");
  const manifest = readManifest(manifestPath);
  if (manifest.native["linux-x64"] !== "unpromoted") refuse("promotion: linux-x64 is already promoted (a new output needs its own reviewed change)");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  freshDir(workDir);
  const runs = [];
  for (const id of runIds) runs.push(await oneRun({ gh, runId: id, workDir, manifest, lock }));
  if (new Set(runs.map((r) => r.record.commit)).size !== runs.length) refuse("promotion: two runs of the same commit (the runs must be of distinct reviewed commits)");
  const hashes = new Set(runs.map((r) => r.sha256));
  if (hashes.size !== 1) refuse(`promotion: the runs disagree on pty.node (${[...hashes].join(", ")})`);
  const hash = runs[0].sha256;
  const asset = `linux-x64-${hash}-run-${runs[0].record.runId}.log`;
  const attestation = {
    kind: "axis.native-build/1",
    repository: REPO,
    workflow: WORKFLOW_PATH,
    platform: "linux-x64",
    file: "build/Release/pty.node",
    sha256: hash,
    image: `${manifest.build.image}@${manifest.build.digest}`,
    tools: manifest.build.tools,
    nodeRelease: manifest.builder.nodeRelease,
    patch: { file: manifest.patch.file, originalSha256: manifest.patch.originalSha256, patchSha256: manifest.patch.patchSha256, patchedSha256: manifest.patch.patchedSha256 },
    headers: { file: manifest.headers.file, sha256: manifest.headers.sha256 },
    package: { name: manifest.package.name, version: manifest.package.version, integrity: manifest.package.integrity },
    runs: runs.map((r) => r.record),
    archive: { release: RELEASE, asset, sha256: runs[0].record.logSha256, of: `run ${runs[0].record.runId}'s build.log` },
  };
  // The asset is uploaded under its own name (gh names an asset by its file name), from a copy in the private work directory.
  const assetPath = join(workDir, asset);
  copyFileSync(runs[0].logPath, assetPath, constants.COPYFILE_EXCL);
  if (sha256(readRegular(workDir, asset)) !== attestation.archive.sha256) refuse("promotion: the asset copy changed");
  // The manifest's text is re-read and re-checked right before the write; the attestation goes first (wx), the manifest by a
  // rename of a sibling temp file, and a failure removes the attestation again, so a retry starts clean.
  // ...and must still be the manifest and lock the runs were verified against.
  const text = readFileSync(manifestPath, "utf8");
  if (!isDeepStrictEqual(withoutLinux(JSON.parse(text)), withoutLinux(manifest))) refuse("promotion: the manifest changed while the runs were checked");
  if (!isDeepStrictEqual(lockEntries(JSON.parse(readFileSync(lockPath, "utf8"))), lockEntries(lock))) refuse("promotion: the lock changed while the runs were checked");
  const next = promotedText(text, hash);
  mkdirSync(attestationsDir, { recursive: true });
  const attestationPath = join(attestationsDir, `linux-x64-${hash}.json`);
  writeFileSync(attestationPath, `${JSON.stringify(attestation, null, 2)}\n`, { flag: "wx" });
  const tmp = join(dirname(manifestPath), `.node-pty.manifest.${process.pid}.tmp`);
  let wrote = false;
  try {
    writeFileSync(tmp, next, { flag: "wx" });
    wrote = true;
    rename(tmp, manifestPath);
  } catch (e) {
    if (wrote) rmSync(tmp, { force: true }); // only a temp file this call wrote; never one that was already there
    unlinkSync(attestationPath);
    throw e;
  }
  // The owner's commands (an outward action: never run here).
  const command = [
    `gh release view ${RELEASE} -R ${REPO} >/dev/null 2>&1 || gh release create ${RELEASE} -R ${REPO} --latest=false --title "Native build records" --notes "Build logs of promoted native outputs (OS-3p)."`,
    `gh release upload ${RELEASE} -R ${REPO} '${assetPath}'`,
  ];
  return { attestationPath, attestation, command };
}

/** After the owner's upload: the asset must exist under its name and hash to the attestation's record. Read-only. */
export async function verifyAsset({ attestationPath, gh, workDir }) {
  const a = JSON.parse(readFileSync(attestationPath, "utf8"));
  if (a.kind !== "axis.native-build/1" || a.archive?.release !== RELEASE || !ASSET.test(a.archive?.asset ?? "") || !HEX64.test(a.archive?.sha256 ?? "")) refuse("attestation: malformed");
  freshDir(workDir);
  await gh(["release", "download", RELEASE, "-R", REPO, "--pattern", a.archive.asset, "--dir", workDir]);
  if (!isDeepStrictEqual(readdirSync(workDir), [a.archive.asset])) refuse("verify: the download is not exactly the asset");
  if (sha256(readRegular(workDir, a.archive.asset)) !== a.archive.sha256) refuse("verify: the archived log does not match the attestation");
  return true;
}

/** Strict arguments: `--runs` takes ids up to the next flag (each must be a run id), `--out` is required, nothing else. */
export function parseArgs(argv) {
  const out = { runIds: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--runs") {
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        const id = argv[++i];
        if (!RUN_ID.test(id)) refuse(`--runs: ${id} is not a run id`);
        out.runIds.push(id);
      }
    } else if ((a === "--out" || a === "--verify-asset") && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      out[a === "--out" ? "out" : "verify"] = argv[++i];
    } else refuse(`unknown or incomplete argument ${a}`);
  }
  if (out.out === undefined) refuse("--out <new directory> is required");
  if (out.verify !== undefined && out.runIds.length > 0) refuse("--runs and --verify-asset are separate steps");
  return out;
}

// The CLI.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { spawnSync } = await import("node:child_process");
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const gh = async (args) => {
    const r = spawnSync("gh", args, { encoding: "utf8", cwd: repoRoot, maxBuffer: 512 * 1024 * 1024 });
    if (r.status !== 0) refuse(`gh ${args.slice(0, 2).join(" ")}: exit ${r.status}\n${r.stderr}`);
    return r.stdout;
  };
  const args = parseArgs(process.argv.slice(2));
  if (args.verify !== undefined) {
    await verifyAsset({ attestationPath: args.verify, gh, workDir: args.out });
    console.log(`verify-asset: ${args.verify}: the archived log matches the attestation`);
  } else {
    const out = await prepare({ manifestPath: join(repoRoot, MANIFEST_PATH), lockPath: join(repoRoot, "package-lock.json"), attestationsDir: join(repoRoot, "apps/desktop/native/attestations"), runIds: args.runIds, workDir: args.out, gh });
    console.log(`promotion prepared: ${out.attestationPath}`);
    console.log("THE REPOSITORY OWNER runs (an outward action; this script never does):");
    for (const c of out.command) console.log(`  ${c}`);
    console.log(`then: node apps/desktop/scripts/promote-native.mjs --verify-asset '${out.attestationPath}' --out <new dir>`);
  }
}
