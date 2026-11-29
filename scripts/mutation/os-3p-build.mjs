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
  ["b", "the image pulled by tag", 'await run(["docker", "pull", pinned], "image pull", 600_000);', 'await run(["docker", "pull", `${b.image}:bookworm`], "image pull", 600_000);'],
  ["b", "the pulled digest not checked", 'if (!(JSON.parse(named || "[]") ?? []).includes(pinned)) refuse("image: the pulled image does not carry the pinned digest");', ""],
  ["b", "a tool version not checked", "for (const p of DPKG) if (found[p] !== b.tools?.[p]) refuse", "for (const p of []) if (found[p] !== b.tools?.[p]) refuse"],
  ["b", "the headers' final host not pinned", "if (finalHost !== b.headersFinalHost) refuse(`headers: final host ${finalHost}`);", ""],
  ["b", "the headers' hash not checked", "verifyHeaders({ manifest, bytes: got.bytes });", ""],
  ["b", "an unsafe listing extracted", 'checkListing(await run(["tar", "-tvzf", tarball], "headers listing"));', 'await run(["tar", "-tvzf", tarball], "headers listing");'],
  ["b", "a link accepted in the listing", 'if (type !== "-" && type !== "d") refuse(`headers: an entry of type ${type} (links are refused)`);', ""],
  ["b", "a parent path accepted in the listing", 'path.split("/").includes("..") || ', ""],
  ["b", "the network left on", '"--network", "none", ', ""],
  ["b", "a writable root", '"--read-only", ', ""],
  ["b", "capabilities kept", '"--cap-drop", "ALL", ', ""],
  ["b", "new privileges allowed", '"--security-opt", "no-new-privileges", ', ""],
  ["b", "no pid limit", ', "--pids-limit", "512"', ""],
  ["b", "the inputs mounted writable", "dst=/in,readonly`", "dst=/in`"],
  ["b", "a host directory mounted as a third input", '"--mount", `type=bind,src=${outDir},dst=/out`,', '"--mount", `type=bind,src=${outDir},dst=/out`, "--mount", `type=bind,src=${repoRoot},dst=/repo`,'],
  ["b", "an npm config variable passed in", '"--env", "HOME=/tmp/home", ', '"--env", "HOME=/tmp/home", "--env", "npm_config_build_from_source=true", '],
  ["b", "the build reuses an existing work directory", 'if (existsSync(workDir)) refuse("build: the work directory already exists");', ""],
  ["b", "a build without output accepted", 'if (!existsSync(output)) refuse("build: no pty.node");', ""],
];
runMutants({ root, files: F, tests: T, mutants: M });
