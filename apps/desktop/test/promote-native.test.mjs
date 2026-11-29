// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P3: the promotion of the first Linux build (scripts/promote-native.mjs), against a fake `gh` and `git`. Mutants:
// scripts/mutation/os-3p-promote.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ARTIFACT, RELEASE, WORKFLOW, prepare, verifyAsset } from "../scripts/promote-native.mjs";
import { NativeInputError } from "../scripts/native-stage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const MANIFEST = join(here, "..", "native", "node-pty.manifest.json");
const IMAGE = "docker.io/library/buildpack-deps@sha256:b765161432055d7be460cd148fd0b04e2ccafde49235e0e81bf95abc08295f1b";
const refused = (re) => (e) => e instanceof NativeInputError && re.test(e.message);
const sha = (s) => (async () => (await import("node:crypto")).createHash("sha256").update(s).digest("hex"))();
const C1 = "a".repeat(40);
const C2 = "b".repeat(40);

async function rig(t, over = {}) {
  const root = mkdtempSync(join(tmpdir(), "axis-promote-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, "manifest.json");
  cpSync(MANIFEST, manifestPath);
  const node = over.node ?? { "1001": "the module", "1002": "the module" };
  const log = { "1001": "log one", "1002": "log two" };
  const runs = {
    "1001": { databaseId: 1001, event: "push", headBranch: "main", headSha: C1, status: "completed", conclusion: "success", workflowName: WORKFLOW },
    "1002": { databaseId: 1002, event: "push", headBranch: "main", headSha: C2, status: "completed", conclusion: "success", workflowName: WORKFLOW },
    ...over.runs,
  };
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    const id = args[2];
    if (args[0] === "run" && args[1] === "view" && args[3] === "--json") return JSON.stringify(runs[id]);
    if (args[0] === "run" && args[1] === "view" && args[3] === "--log") {
      const printedNode = over.printed?.[id] ?? (await sha(node[id]));
      return `native-build\tnative build: pty.node sha256 ${printedNode}\nnative-build\tnative build: log sha256 ${await sha(log[id])}\nnative-build\tnative build: image ${over.image ?? IMAGE}; tools {}\n`;
    }
    if (args[0] === "run" && args[1] === "download") {
      assert.deepEqual(args.slice(3, 5), ["--name", ARTIFACT]);
      const dir = args[6];
      (over.artifact ?? ((d) => { mkdirSync(join(d, "artifact")); writeFileSync(join(d, "artifact", "pty.node"), node[id]); writeFileSync(join(d, "build.log"), log[id]); }))(dir, id);
      return "";
    }
    if (args[0] === "release" && args[1] === "download") {
      writeFileSync(join(args[6], args[4]), over.asset ?? log["1001"]);
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const git = async (args) => ({ code: (over.onMain ?? [C1, C2]).includes(args[2]) ? 0 : 1 });
  const go = (runIds = ["1001", "1002"]) => prepare({ manifestPath, attestationsDir: join(root, "attestations"), runIds, workDir: join(root, "work"), gh, git, repo: "owner/repo" });
  return { root, manifestPath, calls, go, gh };
}

test("two push runs to main with the same pty.node: the attestation binds each run AND commit, and linux-x64 is promoted to that hash", async (t) => {
  const r = await rig(t);
  const out = await r.go();
  const hash = await sha("the module");
  assert.equal(out.attestationPath, join(r.root, "attestations", `linux-x64-${hash}.json`));
  const a = JSON.parse(readFileSync(out.attestationPath, "utf8"));
  assert.deepEqual(a.runs, [{ runId: "1001", commit: C1, logSha256: await sha("log one") }, { runId: "1002", commit: C2, logSha256: await sha("log two") }]);
  assert.deepEqual([a.kind, a.platform, a.file, a.sha256, a.image], ["axis.native-build/1", "linux-x64", "build/Release/pty.node", hash, IMAGE]);
  assert.deepEqual(a.archive, { release: RELEASE, asset: `linux-x64-${hash}-run-1001.log`, sha256: await sha("log one"), of: "run 1001's build.log" });
  assert.deepEqual(JSON.parse(readFileSync(r.manifestPath, "utf8")).native["linux-x64"], [{ path: "build/Release/pty.node", sha256: hash }], "the only switch from unpromoted");
  // The upload is printed for the owner, never run: no `gh release` call happened.
  assert.ok(!r.calls.some((c) => c[0] === "release"), "nothing was uploaded");
  assert.match(out.command[1], new RegExp(`^gh release upload ${RELEASE} --repo owner/repo '.+/run-1001/build.log#linux-x64-${hash}-run-1001.log'$`));
});

test("a pull request's run, another branch, a failed run, another workflow, or a commit not on main: refused", async (t) => {
  for (const [what, over, re] of [
    ["a pull request's run", { runs: { "1002": { databaseId: 1002, event: "pull_request", headBranch: "main", headSha: C2, status: "completed", conclusion: "success", workflowName: WORKFLOW } } }, /not a successful push to main/],
    ["another branch", { runs: { "1002": { databaseId: 1002, event: "push", headBranch: "feat/x", headSha: C2, status: "completed", conclusion: "success", workflowName: WORKFLOW } } }, /not a successful push to main/],
    ["a failed run", { runs: { "1002": { databaseId: 1002, event: "push", headBranch: "main", headSha: C2, status: "completed", conclusion: "failure", workflowName: WORKFLOW } } }, /not a successful push to main/],
    ["another workflow", { runs: { "1002": { databaseId: 1002, event: "push", headBranch: "main", headSha: C2, status: "completed", conclusion: "success", workflowName: "CI" } } }, /not a successful push to main/],
    ["a run id answering for another run", { runs: { "1002": { databaseId: 9, event: "push", headBranch: "main", headSha: C2, status: "completed", conclusion: "success", workflowName: WORKFLOW } } }, /not a successful push to main/],
    ["a commit not on main", { onMain: [C1] }, /is not on origin\/main/],
  ]) {
    const r = await rig(t, over);
    await assert.rejects(r.go(), refused(re), what);
    assert.equal(JSON.parse(readFileSync(r.manifestPath, "utf8")).native["linux-x64"], "unpromoted", `${what}: nothing promoted`);
    assert.equal(existsSync(join(r.root, "attestations")), false, `${what}: no attestation`);
  }
});

test("two builds must agree, and each artifact must be what its run printed, read as regular files only", async (t) => {
  for (const [what, over, re] of [
    ["two different outputs", { node: { "1001": "the module", "1002": "another module" } }, /disagree/],
    ["an artifact that is not what the run printed", { printed: { "1001": "0".repeat(64) } }, /not the hash the run printed/],
    ["a symlinked pty.node", { artifact: (d) => { mkdirSync(join(d, "artifact")); symlinkSync("/etc/hostname", join(d, "artifact", "pty.node")); writeFileSync(join(d, "build.log"), "log one"); } }, /not a regular file/],
    ["a symlinked artifact directory", { artifact: (d) => { mkdirSync(join(d, "real")); writeFileSync(join(d, "real", "pty.node"), "the module"); symlinkSync("real", join(d, "artifact")); writeFileSync(join(d, "build.log"), "log one"); } }, /exactly build.log and artifact\/pty.node/],
    ["a flat pty.node (not the job's layout)", { artifact: (d) => { writeFileSync(join(d, "pty.node"), "the module"); writeFileSync(join(d, "build.log"), "log one"); } }, /exactly build.log and artifact\/pty.node/],
    ["an extra file", { artifact: (d) => { mkdirSync(join(d, "artifact")); writeFileSync(join(d, "artifact", "pty.node"), "the module"); writeFileSync(join(d, "artifact", "evil.node"), "x"); writeFileSync(join(d, "build.log"), "log one"); } }, /exactly build.log and artifact\/pty.node/],
    ["another image", { image: "docker.io/library/buildpack-deps@sha256:" + "0".repeat(64) }, /not the manifest's image/],
  ]) {
    const r = await rig(t, over);
    await assert.rejects(r.go(), refused(re), what);
    assert.equal(JSON.parse(readFileSync(r.manifestPath, "utf8")).native["linux-x64"], "unpromoted", `${what}: nothing promoted`);
  }
  const r = await rig(t);
  await assert.rejects(r.go(["1001"]), refused(/at least two runs/));
  await assert.rejects(r.go(["1001", "1001"]), refused(/the same run twice/));
  await assert.rejects(r.go(["1001", "../x"]), refused(/not a run id/));
});

test("an already promoted platform is never re-promoted here; the archived log is verified against the attestation", async (t) => {
  const r = await rig(t);
  const out = await r.go();
  await assert.rejects(r.go(), refused(/already promoted/), "a new output needs its own reviewed change");
  assert.equal(await verifyAsset({ attestationPath: out.attestationPath, gh: r.gh, workDir: join(r.root, "verify") }), true);
  const bad = await rig(t, { asset: "a different log" });
  const o2 = await bad.go();
  await assert.rejects(verifyAsset({ attestationPath: o2.attestationPath, gh: bad.gh, workDir: join(bad.root, "verify") }), refused(/does not match the attestation/));
  mkdirSync(join(bad.root, "verify2"));
  await assert.rejects(verifyAsset({ attestationPath: o2.attestationPath, gh: bad.gh, workDir: join(bad.root, "verify2") }), refused(/already exists/));
});
