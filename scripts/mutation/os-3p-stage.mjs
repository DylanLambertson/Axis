// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3p P1, the native terminal backend's pinned inputs and staging rule (apps/desktop/scripts/native-stage.mjs).
// The file is plain JavaScript, so each mutant edits it in place, runs its test, and restores it (run.mjs).
//
//   node scripts/mutation/os-3p-stage.mjs "$PWD"
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const F = { s: `${root}/apps/desktop/scripts/native-stage.mjs` };
const T = { s: [`${root}/apps/desktop/test/native-stage.test.mjs`] };
const M = [
  ["s", "a wrong lock integrity accepted", 'if (entry.integrity !== manifest.package.integrity) refuse("lock: node-pty integrity");', ""],
  ["s", "another locked version accepted", 'if (entry.version !== manifest.package.version) refuse("lock: node-pty version");', ""],
  ["s", "another node-gyp version accepted", 'if (JSON.parse(bytes.toString("utf8")).version !== manifest.builder.version) refuse("builder: version");', ""],
  ["s", "a changed node-gyp accepted", 'if (sha256(bytes) !== manifest.builder.packageJsonSha256) refuse("builder: package.json hash");', ""],
  ["s", "a wrong headers hash accepted", 'if (sha256(bytes) !== manifest.headers.sha256) refuse("headers: sha256");', ""],
  ["s", "one changed native byte staged", 'if (sha256(bytes) !== f.sha256) refuse(`stage: ${f.path} does not match its sha256`);', ""],
  ["s", "an unpromoted platform staged", 'if (files === "unpromoted") refuse(`stage: ${key} has no promoted native build yet`);', 'if (files === "unpromoted") return [];'],
  ["s", "an unknown platform staged", 'if (files === undefined) refuse(`stage: ${key} is not a supported platform`);', "if (files === undefined) return [];"],
  ["s", "an existing output directory reused", 'if (existsSync(outDir)) refuse("stage: the output directory already exists");', ""],
  ["s", "the helper's execute bit dropped", "chmodSync(to, f.executable === true ? 0o755 : 0o644);", "chmodSync(to, 0o644);"],
  ["s", "every prebuild staged (unlisted native files)", "const files = manifest.native[key];", "const files = Object.values(manifest.native).filter(Array.isArray).flat();"],
  ["s", "tests and maps staged", '.filter((n) => n.endsWith(".js") && !n.endsWith(".test.js") && statSync(join(pkgDir, "lib", n)).isFile())', '.filter((n) => statSync(join(pkgDir, "lib", n)).isFile())'],
  ["s", "a traversal path accepted", 'f.path.includes("..") || f.path.startsWith("/") || ', ""],
  ["s", "another package accepted", 'if (m?.package?.name !== "node-pty" || ', "if ("],
];
runMutants({ root, files: F, tests: T, mutants: M });
