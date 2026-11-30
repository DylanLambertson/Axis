// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P3: the promotion of the first Linux build (scripts/promote-native.mjs), against a fake `gh` that answers as the GitHub
// API, the run log, the artifact download and the release download do. Mutants: scripts/mutation/os-3p-promote.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { ARTIFACT, JOB, RELEASE, REPO, WORKFLOW, WORKFLOW_PATH, parseArgs, prepare, promotedText, verifyAsset } from "../scripts/promote-native.mjs";
import { NativeInputError } from "../scripts/native-stage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const MANIFEST = join(here, "..", "native", "node-pty.manifest.json");
const REAL = JSON.parse(readFileSync(MANIFEST, "utf8"));
// The committed manifest is promoted (linux-x64 to one hash); the promotion's input is that file with linux-x64 "unpromoted".
const PROMOTED = readFileSync(MANIFEST, "utf8");
const UNPROMOTED = PROMOTED.replace(/ {4}"linux-x64": \[\n {6}\{\n {8}"path": "build\/Release\/pty\.node",\n {8}"sha256": "[0-9a-f]{64}"\n {6}\}\n {4}\]/, '    "linux-x64": "unpromoted"');
const LOCK = JSON.parse(readFileSync(join(here, "..", "..", "..", "package-lock.json"), "utf8"));
const IMAGE = `${REAL.build.image}@${REAL.build.digest}`;
const refused = (re) => (e) => e instanceof NativeInputError && re.test(e.message);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
const lockOf = (edit = () => {}) => {
  const l = { packages: { "node_modules/node-pty": { ...LOCK.packages["node_modules/node-pty"] }, "node_modules/node-addon-api": { ...LOCK.packages["node_modules/node-addon-api"] } } };
  edit(l);
  return JSON.stringify(l);
};
const runOf = (id, commit, edit = {}) => ({ id: Number(id), path: WORKFLOW_PATH, name: WORKFLOW, head_repository: { full_name: REPO }, event: "push", head_branch: "main", status: "completed", conclusion: "success", run_attempt: 1, head_sha: commit, ...edit });
const line = (s) => `${JOB}\tBuild node-pty in the pinned image, offline\t2026-11-29T20:39:53.3593272Z ${s}`;

test("the committed manifest is the promotion's own rewrite: linux-x64 switched to the attested hash, nothing else", () => {
  const entry = REAL.native["linux-x64"];
  assert.ok(Array.isArray(entry) && entry.length === 1, "linux-x64 is promoted");
  assert.notEqual(UNPROMOTED, PROMOTED, "the unpromoted form is derived");
  assert.equal(promotedText(UNPROMOTED, entry[0].sha256), PROMOTED, "byte for byte");
  const att = JSON.parse(readFileSync(join(here, "..", "native", "attestations", `linux-x64-${entry[0].sha256}.json`), "utf8"));
  assert.equal(att.sha256, entry[0].sha256);
  assert.deepEqual(att.patch, { file: REAL.patch.file, originalSha256: REAL.patch.originalSha256, patchSha256: REAL.patch.patchSha256, patchedSha256: REAL.patch.patchedSha256 });
  assert.equal(new Set(att.runs.map((r) => r.commit)).size, att.runs.length, "distinct commits");
  assert.ok(att.runs.length >= 2);
});

function rig(t, over = {}) {
  const root = mkdtempSync(join(tmpdir(), "axis-promote-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, "manifest.json");
  writeFileSync(manifestPath, UNPROMOTED);
  const lockPath = join(root, "package-lock.json");
  writeFileSync(lockPath, lockOf());
  const node = over.node ?? { "1001": "the module", "1002": "the module" };
  const log = { "1001": "log one", "1002": "log two" };
  const runs = { "1001": runOf("1001", C1), "1002": runOf("1002", C2), ...over.runs };
  const calls = [];
  const gh = async (all) => {
    calls.push(all);
    // Every API call names the host.
    if (all[0] === "api") assert.deepEqual(all.slice(1, 3), ["--hostname", "github.com"]);
    const args = all[0] === "api" ? ["api", ...all.slice(3)] : all;
    const [a0, a1] = args;
    if (a0 === "api" && args.length === 2 && a1.startsWith(`repos/${REPO}/actions/runs/`)) return JSON.stringify(runs[a1.split("/").pop()]);
    if (a0 === "api" && args.length === 2 && a1.startsWith(`repos/${REPO}/compare/refs/heads/main...`)) {
      const c = a1.split("...")[1];
      return JSON.stringify({ status: (over.onMain ?? { [C1]: "identical", [C2]: "behind" })[c] ?? "ahead" });
    }
    if (a0 === "api" && args[1] === "-H" && args[2] === "Accept: application/vnd.github.raw+json") {
      const [path, ref] = args[3].replace(`repos/${REPO}/contents/`, "").split("?ref=");
      if (path === "apps/desktop/native/node-pty.manifest.json") return over.manifestAt?.[ref] ?? UNPROMOTED;
      if (path === "package-lock.json") return over.lockAt?.[ref] ?? lockOf();
    }
    if (a0 === "api" && args.length === 2 && a1.startsWith(`repos/${REPO}/contents/`)) return JSON.stringify({ sha: a1.includes("build-native.mjs") ? "1".repeat(40) : "2".repeat(40) });
    if (a0 === "run" && a1 === "view") {
      assert.deepEqual(args.slice(3), ["-R", REPO, "--log"]);
      const id = args[2];
      return (over.log ?? ((id, std) => std))(id, [
        line(`native build: pty.node sha256 ${over.printed?.[id] ?? sha(node[id])}`),
        line(`native build: log sha256 ${sha(log[id])}`),
        line(`native build: image ${over.image?.[id] ?? IMAGE}; tools ${JSON.stringify(over.tools?.[id] ?? REAL.build.tools)}`),
        line(over.patch?.[id] ?? `native build: patch original ${REAL.patch.originalSha256} patch ${REAL.patch.patchSha256} patched ${REAL.patch.patchedSha256}`),
      ].join("\n") + "\n");
    }
    if (a0 === "run" && a1 === "download") {
      const id = args[2];
      assert.deepEqual(args.slice(3, 7), ["-R", REPO, "--name", ARTIFACT]);
      const d = args[8];
      (over.artifact ?? ((d) => { mkdirSync(join(d, "artifact")); writeFileSync(join(d, "artifact", "pty.node"), node[id]); writeFileSync(join(d, "build.log"), log[id]); }))(d, id);
      return "";
    }
    if (a0 === "release" && a1 === "download") {
      assert.deepEqual([args[2], args[3], args[4], args[5]], [RELEASE, "-R", REPO, "--pattern"]);
      (over.asset ?? ((d, name) => writeFileSync(join(d, name), log["1001"])))(args[8], args[6]);
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const workDir = join(root, "work");
  const attestationsDir = join(root, "attestations");
  const go = (runIds = ["1001", "1002"], dir = workDir, extra = {}) => prepare({ manifestPath, lockPath, attestationsDir, runIds, workDir: dir, gh, ...extra });
  const unchanged = (what) => {
    assert.equal(readFileSync(manifestPath, "utf8"), UNPROMOTED, `${what}: the manifest is unchanged`);
    assert.equal(existsSync(attestationsDir) && readdirSync(attestationsDir).length > 0, false, `${what}: no attestation`);
  };
  return { root, manifestPath, lockPath, attestationsDir, workDir, calls, go, gh, unchanged };
}

test("two push runs to main of distinct commits with the same inputs and pty.node: the whole attestation, and ONLY linux-x64 changes", async (t) => {
  const r = rig(t);
  const out = await r.go();
  const hash = sha("the module");
  const asset = `linux-x64-${hash}-run-1001.log`;
  assert.equal(out.attestationPath, join(r.attestationsDir, `linux-x64-${hash}.json`));
  assert.deepEqual(JSON.parse(readFileSync(out.attestationPath, "utf8")), {
    kind: "axis.native-build/1", repository: REPO, workflow: WORKFLOW_PATH, platform: "linux-x64", file: "build/Release/pty.node", sha256: hash, image: IMAGE,
    tools: REAL.build.tools, nodeRelease: REAL.builder.nodeRelease,
    patch: { file: "src/unix/pty.cc", originalSha256: REAL.patch.originalSha256, patchSha256: REAL.patch.patchSha256, patchedSha256: REAL.patch.patchedSha256 },
    headers: { file: REAL.headers.file, sha256: REAL.headers.sha256 },
    package: { name: "node-pty", version: REAL.package.version, integrity: REAL.package.integrity },
    runs: [
      { runId: "1001", attempt: 1, commit: C1, logSha256: sha("log one"), buildScriptBlob: "1".repeat(40), workflowBlob: "2".repeat(40) },
      { runId: "1002", attempt: 1, commit: C2, logSha256: sha("log two"), buildScriptBlob: "1".repeat(40), workflowBlob: "2".repeat(40) },
    ],
    archive: { release: RELEASE, asset, sha256: sha("log one"), of: "run 1001's build.log" },
  });
  const before = UNPROMOTED;
  const after = readFileSync(r.manifestPath, "utf8");
  assert.equal(after, before.replace('    "linux-x64": "unpromoted"', `    "linux-x64": [\n      {\n        "path": "build/Release/pty.node",\n        "sha256": "${hash}"\n      }\n    ]`), "only linux-x64 changed, byte for byte");
  assert.ok(after.includes("\\u00a75"), "the file's own escapes are kept");
  // Nothing uploaded; every call names the canonical repository; the asset copy is the log under the asset's name.
  assert.ok(!r.calls.some((c) => c[0] === "release"), "nothing was uploaded");
  for (const c of r.calls) assert.ok(c.includes(REPO) || c.some((x) => x.startsWith(`repos/${REPO}/`)), `pinned: ${c.join(" ")}`);
  assert.equal(readFileSync(join(r.workDir, asset), "utf8"), "log one");
  for (const d of [r.workDir, join(r.workDir, "run-1001"), join(r.workDir, "run-1002")]) assert.equal(statSync(d).mode & 0o777, 0o700, `${d} is private`);
  assert.deepEqual(out.command, [
    `gh release view ${RELEASE} -R ${REPO} >/dev/null 2>&1 || gh release create ${RELEASE} -R ${REPO} --latest=false --title "Native build records" --notes "Build logs of promoted native outputs (OS-3p)."`,
    `gh release upload ${RELEASE} -R ${REPO} '${join(r.workDir, asset)}'`,
  ]);
});

test("a run that is not a successful push to main of the workflow in the repository, or a commit not on main: refused", async (t) => {
  for (const [what, edit, re, extra = {}] of [
    ["a pull request's run", { event: "pull_request" }, /not a successful push to main/],
    ["another branch", { head_branch: "feat/x" }, /not a successful push to main/],
    ["a failed run", { conclusion: "failure" }, /not a successful push to main/],
    ["another workflow file", { path: ".github/workflows/ci.yml" }, /not a successful push to main/],
    ["the job's name, not the workflow's", { name: JOB }, /not a successful push to main/],
    ["a fork's run", { head_repository: { full_name: "someone/Axis" } }, /not a successful push to main/],
    ["a run id answering for another run", { id: 9 }, /not a successful push to main/],
    ["no attempt number", { run_attempt: "1" }, /not a successful push to main/],
    ["a commit that is an option", { head_sha: "--help" }, /not a commit hash/],
    ["a commit ahead of main", {}, /is not on .*'s main/, { onMain: { [C1]: "identical" } }],
    ["a commit diverged from main", {}, /is not on .*'s main/, { onMain: { [C1]: "identical", [C2]: "diverged" } }],
  ]) {
    const r = rig(t, { runs: { "1002": runOf("1002", C2, edit) }, ...extra });
    await assert.rejects(r.go(), refused(re), what);
    r.unchanged(what);
  }
});

test("the run must have built exactly the promoted inputs: the manifest and lock at its commit, the logged image and tools", async (t) => {
  const bump = JSON.stringify({ ...REAL, headers: { ...REAL.headers, sha256: "0".repeat(64) } }, null, 2);
  for (const [what, over, re] of [
    ["other headers in the manifest at the commit", { manifestAt: { [C2]: bump } }, /the manifest at .* is not the one promoted/],
    ["another node-pty in the lock at the commit", { lockAt: { [C1]: lockOf((l) => (l.packages["node_modules/node-pty"].version = "1.0.0")) } }, /the lock at .* is not the one promoted/],
    ["another node-addon-api in the lock at the commit", { lockAt: { [C2]: lockOf((l) => (l.packages["node_modules/node-addon-api"].version = "8.0.0")) } }, /the lock at .* is not the one promoted/],
    ["another image on the SECOND run only", { image: { "1002": `${REAL.build.image}@sha256:${"0".repeat(64)}` } }, /not the manifest's image/],
    ["other tools logged", { tools: { "1002": { ...REAL.build.tools, make: "4.4" } } }, /other tools/],
    ["another patched result logged", { patch: { "1002": `native build: patch original ${REAL.patch.originalSha256} patch ${REAL.patch.patchSha256} patched ${"0".repeat(64)}` } }, /another source change/],
    ["no patch line (an unpatched build)", { patch: { "1001": "native build: something else" } }, /exactly once/],
    ["the patch line twice", { log: (id, std) => std + line(`native build: patch original ${REAL.patch.originalSha256} patch ${REAL.patch.patchSha256} patched ${REAL.patch.patchedSha256}`) + "\n" }, /exactly once/],
    ["the patch line from another job only", { patch: { "1002": "native build: none here" }, log: (id, std) => std + `Other job\tstep\t2026-11-29T00:00:00Z ${`native build: patch original ${REAL.patch.originalSha256} patch ${REAL.patch.patchSha256} patched ${REAL.patch.patchedSha256}`}\n` }, /exactly once/],
    ["a wrong original beside the right result", { patch: { "1001": `native build: patch original ${"0".repeat(64)} patch ${REAL.patch.patchSha256} patched ${REAL.patch.patchedSha256}` } }, /another source change/],
    ["a wrong patch text beside the right result", { patch: { "1002": `native build: patch original ${REAL.patch.originalSha256} patch ${"0".repeat(64)} patched ${REAL.patch.patchedSha256}` } }, /another source change/],
    ["a record line twice", { log: (id, std) => std + std }, /exactly once/],
    ["a record line outside the build job", { log: (id, std) => std.replaceAll(`${JOB}\t`, "Other job\t") }, /exactly once/],
  ]) {
    const r = rig(t, over);
    await assert.rejects(r.go(), refused(re), what);
    r.unchanged(what);
  }
});

test("two builds must agree, and each artifact is exactly what its run printed, read as regular files with no link on the path", async (t) => {
  const mk = (fn) => (d, id) => { mkdirSync(join(d, "artifact")); fn(d, id); };
  for (const [what, over, re] of [
    ["two different outputs", { node: { "1001": "the module", "1002": "another module" } }, /disagree/],
    ["a pty.node that is not what the run printed", { printed: { "1002": "0".repeat(64) } }, /pty.node is not the hash the run printed/],
    ["a build.log that is not what the run printed", { artifact: mk((d) => { writeFileSync(join(d, "artifact", "pty.node"), "the module"); writeFileSync(join(d, "build.log"), "another log"); }) }, /build.log is not the hash the run printed/],
    ["a symlinked pty.node", { artifact: mk((d) => { symlinkSync("/etc/hostname", join(d, "artifact", "pty.node")); writeFileSync(join(d, "build.log"), "log one"); }) }, /not a regular file/],
    ["a symlinked build.log", { artifact: mk((d) => { writeFileSync(join(d, "artifact", "pty.node"), "the module"); symlinkSync("/etc/hostname", join(d, "build.log")); }) }, /not a regular file/],
    ["a bare link as the artifact directory", { artifact: (d, id) => { const e = join(dirname(dirname(d)), `elsewhere-${id}`); mkdirSync(e); writeFileSync(join(e, "pty.node"), "the module"); symlinkSync(e, join(d, "artifact")); writeFileSync(join(d, "build.log"), id === "1001" ? "log one" : "log two"); } }, /exactly build.log and artifact\/pty.node/],
    ["a flat pty.node (not the job's layout)", { artifact: (d) => { writeFileSync(join(d, "pty.node"), "the module"); writeFileSync(join(d, "build.log"), "log one"); } }, /exactly build.log and artifact\/pty.node/],
    ["an extra file", { artifact: mk((d) => { writeFileSync(join(d, "artifact", "pty.node"), "the module"); writeFileSync(join(d, "artifact", "evil.node"), "x"); writeFileSync(join(d, "build.log"), "log one"); }) }, /exactly build.log and artifact\/pty.node/],
    ["an empty pty.node", { printed: { "1001": sha("") }, artifact: mk((d) => { writeFileSync(join(d, "artifact", "pty.node"), ""); writeFileSync(join(d, "build.log"), "log one"); }) }, /bounded size/],
    ["a pty.node over 64 MiB", { artifact: mk((d) => { writeFileSync(join(d, "artifact", "pty.node"), ""); truncateSync(join(d, "artifact", "pty.node"), 64 * 1024 * 1024 + 1); writeFileSync(join(d, "build.log"), "log one"); }) }, /bounded size/],
  ]) {
    const r = rig(t, over);
    await assert.rejects(r.go(), refused(re), what);
    r.unchanged(what);
  }
  const r = rig(t);
  await assert.rejects(r.go(["1001"]), refused(/at least two runs/));
  await assert.rejects(r.go(["1001", "1001"]), refused(/the same run twice/));
  await assert.rejects(r.go(["1001", "../x"]), refused(/not a run id/));
  const same = rig(t, { runs: { "1002": runOf("1002", C1) } });
  await assert.rejects(same.go(), refused(/the same commit/), "two runs of one commit");
  same.unchanged("two runs of one commit");
});

test("the work directory is new and private; nothing is re-promoted or overwritten; a failed manifest write leaves nothing", async (t) => {
  const r = rig(t);
  mkdirSync(r.workDir);
  await assert.rejects(r.go(), refused(/already exists/), "an existing work directory");
  await assert.rejects(r.go(["1001", "1002"], join(r.root, "it's")), refused(/not a plain absolute path/), "a path the printed command would break on");
  await assert.rejects(r.go(["1001", "1002"], "work"), refused(/not a plain absolute path/), "a relative path");
  mkdirSync(join(r.root, "x"));
  await assert.rejects(r.go(["1001", "1002"], `${r.root}/x/../work2`), refused(/not a plain absolute path/), "a path through ..");
  r.unchanged("refused work directories");
  // An existing attestation is never overwritten (and the manifest is not touched).
  const e = rig(t);
  mkdirSync(e.attestationsDir);
  writeFileSync(join(e.attestationsDir, `linux-x64-${sha("the module")}.json`), "older");
  await assert.rejects(e.go(), (x) => x.code === "EEXIST");
  assert.equal(readFileSync(e.manifestPath, "utf8"), UNPROMOTED);
  // The manifest's temp file cannot be written: the attestation is removed again, so a retry starts clean.
  const f = rig(t);
  const planted = join(dirname(f.manifestPath), `.node-pty.manifest.${process.pid}.tmp`);
  writeFileSync(planted, "in the way");
  await assert.rejects(f.go(), (x) => x.code === "EEXIST");
  f.unchanged("a failed manifest write");
  assert.equal(readFileSync(planted, "utf8"), "in the way", "a temp file this call did not write is left alone");
  // The rename fails after the temp file was written: the temp file and the attestation are both removed.
  const g = rig(t);
  await assert.rejects(g.go(["1001", "1002"], g.workDir, { rename: () => { throw Object.assign(new Error("rename"), { code: "EXDEV" }); } }), (x) => x.code === "EXDEV");
  g.unchanged("a failed rename");
  assert.equal(existsSync(join(dirname(g.manifestPath), `.node-pty.manifest.${process.pid}.tmp`)), false, "its own temp file is removed");
  // The manifest or the lock changes while the runs are checked (after the first run's download): refused, nothing written.
  for (const [what, file, edit, re] of [
    ["the manifest", "manifestPath", (s) => s.replace('"comment": "OS-3p', '"comment": "changed OS-3p'), /the manifest changed while/],
    ["the lock", "lockPath", () => lockOf((l) => (l.packages["node_modules/node-addon-api"].version = "8.0.0")), /the lock changed while/],
  ]) {
    let h;
    h = rig(t, { artifact: (d, id) => { mkdirSync(join(d, "artifact")); writeFileSync(join(d, "artifact", "pty.node"), "the module"); writeFileSync(join(d, "build.log"), id === "1001" ? "log one" : "log two"); if (id === "1002") writeFileSync(h[file], edit(readFileSync(h[file], "utf8"))); } });
    await assert.rejects(h.go(), refused(re), what);
    assert.equal(existsSync(h.attestationsDir), false, `${what}: no attestation`);
  }
  // Promoted: never again from here.
  const p = rig(t);
  await p.go();
  const n = p.calls.length;
  await assert.rejects(p.go(["1001", "1002"], join(p.root, "work2")), refused(/^promotion: linux-x64 is already promoted/));
  assert.equal(p.calls.length, n, "refused before any network call");
  assert.throws(() => promotedText(readFileSync(p.manifestPath, "utf8"), "0".repeat(64)), refused(/not exactly once/));
});

test("--verify-asset: the archived log, downloaded alone into a new directory as a regular file, must hash to the attestation", async (t) => {
  const r = rig(t);
  const out = await r.go();
  assert.equal(await verifyAsset({ attestationPath: out.attestationPath, gh: r.gh, workDir: join(r.root, "v1") }), true);
  const v = (over, dir) => {
    const g = rig(t, over);
    return { g, run: async (edit) => {
      const o = await g.go();
      if (edit) writeFileSync(o.attestationPath, JSON.stringify(edit(JSON.parse(readFileSync(o.attestationPath, "utf8")))));
      return verifyAsset({ attestationPath: o.attestationPath, gh: g.gh, workDir: join(g.root, dir ?? "verify") });
    } };
  };
  await assert.rejects(v({ asset: (d, n) => writeFileSync(join(d, n), "a different log") }).run(), refused(/does not match the attestation/));
  await assert.rejects(v({ asset: (d, n) => symlinkSync("/etc/hostname", join(d, n)) }).run(), refused(/not a regular file/));
  await assert.rejects(v({ asset: (d, n) => { writeFileSync(join(d, n), "log one"); writeFileSync(join(d, "more"), "x"); } }).run(), refused(/not exactly the asset/));
  for (const [what, edit] of [
    ["another release", (a) => ({ ...a, archive: { ...a.archive, release: "v1.0.0" } })],
    ["an asset name with a glob", (a) => ({ ...a, archive: { ...a.archive, asset: "*" } })],
    ["a hash that is not hex", (a) => ({ ...a, archive: { ...a.archive, sha256: "x".repeat(64) } })],
    ["another kind", (a) => ({ ...a, kind: "other" })],
  ]) await assert.rejects(v({}).run(edit), refused(/attestation: malformed/), what);
  const ex = v({}, "taken");
  mkdirSync(join(ex.g.root, "taken"));
  await assert.rejects(ex.run(), refused(/already exists/));
});

test("the command line is strict: ids up to the next flag, each a run id; --out required; one step at a time", () => {
  assert.deepEqual(parseArgs(["--runs", "1", "2", "--out", "/tmp/x"]), { runIds: ["1", "2"], out: "/tmp/x" });
  assert.deepEqual(parseArgs(["--verify-asset", "/a.json", "--out", "/tmp/x"]), { runIds: [], verify: "/a.json", out: "/tmp/x" });
  for (const [argv, re] of [
    [["--runs", "1", "x2", "--out", "/tmp/x"], /x2 is not a run id/],
    [["--runs", "1", "2"], /--out .* is required/],
    [["--runs", "1", "2", "--out"], /incomplete argument --out/],
    [["--runs", "1", "2", "--out", "/tmp/x", "3"], /unknown or incomplete argument 3/],
    [["--runs", "1", "--verify-asset", "/a.json", "--out", "/tmp/x"], /separate steps/],
    [["--force", "--out", "/tmp/x"], /unknown/],
  ]) assert.throws(() => parseArgs(argv), refused(re), argv.join(" "));
});
