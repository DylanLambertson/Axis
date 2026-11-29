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
  ["p", "a pull request's run accepted", ' || run.event !== "push"', ""],
  ["p", "another branch accepted", ' || run.headBranch !== "main"', ""],
  ["p", "a failed run accepted", ' || run.conclusion !== "success"', ""],
  ["p", "another workflow accepted", "run.workflowName !== WORKFLOW || ", ""],
  ["p", "a run id answering for another run accepted", "String(run.databaseId) !== runId || ", ""],
  ["p", "a commit not on main accepted", 'if ((await git(["merge-base", "--is-ancestor", run.headSha, "origin/main"])).code !== 0) refuse', "if (false) refuse"],
  ["p", "one run enough", 'if (runIds.length < 2) refuse("promotion: at least two runs");', ""],
  ["p", "the same run counted twice", 'if (new Set(runIds).size !== runIds.length) refuse("promotion: the same run twice");', ""],
  ["p", "disagreeing builds accepted", "if (hashes.size !== 1) refuse", "if (false) refuse"],
  ["p", "the artifact not matched to the run's printed hash", "if (sha256(node) !== printed) refuse", "if (false) refuse"],
  ["p", "a link read as the artifact", 'if (!st.isFile()) refuse(`${path}: not a regular file`);', ""],
  ["p", "any artifact layout accepted", "if (JSON.stringify(names) !== JSON.stringify([\"artifact\", \"build.log\"]) || ", "if (false && "],
  ["p", "another image accepted", "for (const r of runs) if (r.image !== expected) refuse", "for (const r of []) if (r.image !== expected) refuse"],
  ["p", "an already promoted platform re-promoted", 'if (manifest.native["linux-x64"] !== "unpromoted") refuse', "if (false) refuse"],
  ["p", "a run id of any shape", 'if (!RUN_ID.test(runId)) refuse(`run ${runId}: not a run id`);', ""],
  ["p", "the archived log not verified", 'if (sha256(bytes) !== a.archive.sha256) refuse("verify: the archived log does not match the attestation");', ""],
  ["p", "a commit missing from the attestation", "runs: runs.map((r) => ({ runId: r.runId, commit: r.commit, logSha256: r.logSha256 })),", "runs: runs.map((r) => ({ runId: r.runId, logSha256: r.logSha256 })),"],
];
runMutants({ root, files: F, tests: T, mutants: M });
