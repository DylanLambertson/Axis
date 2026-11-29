// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3p P3, the promotion of the first Linux build (apps/desktop/scripts/promote-native.mjs).
//
//   node scripts/mutation/os-3p-promote.mjs "$PWD"
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const F = { p: `${root}/apps/desktop/scripts/promote-native.mjs` };
const T = { p: [`${root}/apps/desktop/test/promote-native.test.mjs`] };
const M = [
  // The run.
  ["p", "a pull request's run accepted", ' || run.event !== "push"', ""],
  ["p", "another branch accepted", ' || run.head_branch !== "main"', ""],
  ["p", "a failed run accepted", ' || run.conclusion !== "success"', ""],
  ["p", "another workflow file accepted", " || run.path !== WORKFLOW_PATH", ""],
  ["p", "the workflow matched by a name prefix", " || run.name !== WORKFLOW", ' || !run.name.startsWith("Native build")'],
  ["p", "a fork's run accepted", " || run.head_repository?.full_name !== REPO", ""],
  ["p", "a run id answering for another run accepted", "String(run.id) !== runId || ", ""],
  ["p", "no attempt number accepted", " || !Number.isInteger(run.run_attempt)", ""],
  ["p", "a commit of any shape", 'if (!SHA40.test(run.head_sha ?? "")) refuse', "if (false) refuse"],
  ["p", "a commit ahead of main accepted", 'if (status !== "identical" && status !== "behind") refuse', 'if (status === "diverged") refuse'],
  ["p", "a diverged commit accepted", 'if (status !== "identical" && status !== "behind") refuse', 'if (status === "ahead") refuse'],
  ["p", "a run of a status other than completed", ' || run.status !== "completed"', "", "a run whose conclusion is success is completed (GitHub sets the conclusion only then): a backstop"],
  // The inputs at the run's commit.
  ["p", "the manifest at the commit not compared", "if (!isDeepStrictEqual(withoutLinux(JSON.parse(await raw(gh, MANIFEST_PATH, commit))), withoutLinux(manifest))) refuse", "if (false) refuse"],
  ["p", "the lock at the commit not compared", 'if (!isDeepStrictEqual(lockEntries(JSON.parse(await raw(gh, "package-lock.json", commit))), lockEntries(lock))) refuse', "if (false) refuse"],
  ["p", "the image checked on the first run only", "if (img !== expected) refuse", "if (img !== expected && runId === \"1001\") refuse"],
  ["p", "the logged tools not compared", "if (!isDeepStrictEqual(JSON.parse(toolsJson), manifest.build.tools)) refuse", "if (false) refuse"],
  ["p", "a record line taken from any job", '.filter((l) => l.startsWith(`${JOB}\\t`))', ""],
  ["p", "the first of several record lines taken", "if (hits.length !== 1) refuse", "if (hits.length === 0) refuse"],
  // The artifact.
  ["p", "the artifact not matched to the run's printed hash", 'if (sha256(readRegular(dir, "artifact/pty.node")) !== printed) refuse', "if (false) refuse"],
  ["p", "the build.log not matched to the run's printed hash", 'if (sha256(readRegular(dir, "build.log")) !== printedLog) refuse', "if (false) refuse"],
  ["p", "any artifact layout accepted", 'if (!isDeepStrictEqual(names, ["artifact", "build.log"]) || ', "if (false && "],
  ["p", "a linked artifact directory accepted", " || !lstatSync(art).isDirectory()", ""],
  ["p", "a link on the path read", "if (st.isSymbolicLink() || ", "if (", "lstat reports a link as neither a directory nor a regular file, so the type checks on each component refuse it too (the link check names the reason)"],
  ["p", "an empty file accepted", " || f.size === 0", ""],
  ["p", "the size cap removed", " || f.size > MAX_FILE", ""],
  ["p", "O_NOFOLLOW dropped", "constants.O_RDONLY | constants.O_NOFOLLOW", "constants.O_RDONLY", "every component was lstat'ed just before (no link): O_NOFOLLOW only closes the race between the two, which a test cannot stage"],
  ["p", "the fstat type check dropped", "if (!f.isFile() || ", "if (", "the lstat loop refuses a non-file before the open: the fstat repeats it on the opened descriptor (a race backstop)"],
  // The promotion's own rules.
  ["p", "one run enough", 'if (runIds.length < 2) refuse("promotion: at least two runs");', ""],
  ["p", "the same run counted twice", 'if (new Set(runIds).size !== runIds.length) refuse("promotion: the same run twice");', ""],
  ["p", "two runs of one commit accepted", "if (new Set(runs.map((r) => r.record.commit)).size !== runs.length) refuse", "if (false) refuse"],
  ["p", "disagreeing builds accepted", "if (hashes.size !== 1) refuse", "if (false) refuse"],
  ["p", "an already promoted platform re-promoted", 'if (manifest.native["linux-x64"] !== "unpromoted") refuse', "if (false) refuse"],
  ["p", "a run id of any shape", "if (!RUN_ID.test(runId)) refuse(`run ${runId}: not a run id`);", ""],
  ["p", "an existing work directory reused", 'refuse(`${path}: ${e.code === "EEXIST" ? "already exists" : e.code}`);', 'if (e.code !== "EEXIST") throw e;'],
  ["p", "a work path of any shape", "if (!SAFE_PATH.test(path) || ", "if ("],
  ["p", "a work path through ..", ' || path.split("/").includes("..")) refuse', ") refuse"],
  ["p", "a work directory of the default mode", "mkdirSync(path, { mode: 0o700 });", "mkdirSync(path);"],
  ["p", "the node-addon-api lock entry not compared", ', lock?.packages?.["node_modules/node-addon-api"]]', "]"],
  ["p", "the manifest not re-checked before the write", 'if (!isDeepStrictEqual(withoutLinux(JSON.parse(text)), withoutLinux(manifest))) refuse("promotion: the manifest changed', 'if (false) refuse("promotion: the manifest changed'],
  ["p", "the lock not re-checked before the write", 'if (!isDeepStrictEqual(lockEntries(JSON.parse(readFileSync(lockPath, "utf8"))), lockEntries(lock))) refuse', "if (false) refuse"],
  ["p", "the temp file kept after a failed rename", "    if (wrote) rmSync(tmp, { force: true });", ""],
  ["p", "a temp file this call did not write removed", "    if (wrote) rmSync(tmp, { force: true });", "    rmSync(tmp, { force: true });"],
  ["p", "a tag named main as the compare base", "compare/refs/heads/main...", "compare/main..."],
  ["p", "the blob id of any shape", 'if (!/^[0-9a-f]{40}$/.test(sha ?? "")) refuse', "if (false) refuse", "the blob id comes from the API's contents record of a file at a reviewed commit and is only recorded, never used as a path or a hash to check (a shape backstop)"],
  ["p", "the rewrite not parse-checked", 'if (!isDeepStrictEqual(JSON.parse(out), want)) refuse', "if (false) refuse", "the rewrite replaces one exact line, exactly once, by a JSON.stringify value: it cannot change anything else (a backstop)"],
  ["p", "the asset copy not re-hashed", 'if (sha256(readRegular(workDir, asset)) !== attestation.archive.sha256) refuse', "if (false) refuse", "a copy within the private 0700 work directory of bytes just hashed: only a race could change it (a backstop)"],
  ["p", "the asset copy may overwrite", "copyFileSync(runs[0].logPath, assetPath, constants.COPYFILE_EXCL);", "copyFileSync(runs[0].logPath, assetPath);", "the work directory is new and private (0700, made by this call): nothing can be there to overwrite"],
  ["p", "the marker's end anchor dropped", "/\\bnative build: pty\\.node sha256 ([0-9a-f]{64})\\s*$/", "/\\bnative build: pty\\.node sha256 ([0-9a-f]{64})/", "the capture is exactly 64 hex digits and is then compared with the artifact's own hash: trailing text cannot change the result"],
  ["p", "an attestation overwritten", 'writeFileSync(attestationPath, `${JSON.stringify(attestation, null, 2)}\\n`, { flag: "wx" });', "writeFileSync(attestationPath, `${JSON.stringify(attestation, null, 2)}\\n`);"],
  ["p", "a failed manifest write leaves the attestation", "    unlinkSync(attestationPath);\n", ""],
  ["p", "the manifest rewritten by JSON.stringify", "const next = promotedText(text, hash);", "const next = (() => { const m = JSON.parse(text); m.native[\"linux-x64\"] = [{ path: \"build/Release/pty.node\", sha256: hash }]; return `${JSON.stringify(m, null, 2)}\\n`; })();"],
  ["p", "the manifest text not re-checked as unpromoted", "if (text.split(from).length !== 2) refuse", "if (false) refuse"],
  ["p", "the release made Latest", " --latest=false", ""],
  // The attestation's record.
  ["p", "a commit missing from the attestation", "record: { runId, attempt: run.run_attempt, commit, ", "record: { runId, attempt: run.run_attempt, "],
  ["p", "the tools dropped from the attestation", "    tools: manifest.build.tools,\n", ""],
  ["p", "the node release dropped from the attestation", "    nodeRelease: manifest.builder.nodeRelease,\n", ""],
  // --verify-asset and the command line.
  ["p", "the archived log not verified", 'if (sha256(readRegular(workDir, a.archive.asset)) !== a.archive.sha256) refuse', "if (false) refuse"],
  ["p", "a malformed attestation accepted", 'if (a.kind !== "axis.native-build/1" || a.archive?.release !== RELEASE || !ASSET.test(a.archive?.asset ?? "") || !HEX64.test(a.archive?.sha256 ?? "")) refuse', "if (false) refuse"],
  ["p", "an extra downloaded file accepted", "if (!isDeepStrictEqual(readdirSync(workDir), [a.archive.asset])) refuse", "if (false) refuse"],
  ["p", "a non-numeric run id dropped on the command line", "if (!RUN_ID.test(id)) refuse(`--runs: ${id} is not a run id`);", "if (!RUN_ID.test(id)) continue;"],
  ["p", "--out optional", 'if (out.out === undefined) refuse("--out <new directory> is required");', ""],
  ["p", "an unknown argument ignored", "} else refuse(`unknown or incomplete argument ${a}`);", "}"],
];
runMutants({ root, files: F, tests: T, mutants: M });
