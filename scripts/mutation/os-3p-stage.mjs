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
  ["s", "one changed byte staged (runtime or native)", "if (sha256(bytes) !== f.sha256) refuse(`stage: ${f.path} does not match its sha256 (${what})`);", ""],
  ["s", "an unlisted lib file accepted", "&& !listed.has(`lib/${n}`)) refuse(`stage: lib/${n} is not listed`);", ") void 0;"],
  ["s", "the runtime JavaScript not verified", "const checked = [...manifest.runtimeFiles.map(runtime), ", "const checked = ["],
  ["s", "a replaced file's upstream copy not verified", "    verified(pkgDir, { path: f.path, sha256: f.upstreamSha256 }, \"upstream\");\n", ""],
  ["s", "a partial output left after a refusal", "rmSync(work, { recursive: true, force: true });", ""],
  ["s", "a malformed builder entry accepted", 'if (m?.builder?.name !== "node-gyp" || typeof m.builder.version !== "string" || !HEX64.test(m.builder.packageJsonSha256 ?? "")) refuse("manifest: builder");', ""],
  ["s", "an unpromoted platform staged", 'if (files === "unpromoted") refuse(`stage: ${key} has no promoted native build yet`);', 'if (files === "unpromoted") return [];'],
  ["s", "an unknown platform staged", 'if (files === undefined) refuse(`stage: ${key} is not a supported platform`);', "if (files === undefined) return [];"],
  ["s", "an existing output (or a dangling link) reused", 'if (exists) refuse("stage: the output directory already exists");', ""],
  ["s", "the helper's execute bit dropped", "chmodSync(to, f.executable === true ? 0o755 : 0o644); // exact", "chmodSync(to, 0o644); // exact"],
  ["s", "the re-hash after the write dropped", "if (sha256(readFileSync(to)) !== f.sha256) refuse(`stage: ${f.path} changed while it was written`);", "", "the verified bytes themselves are written with flag wx into a fresh private 0700 directory: nothing else writes there between the write and the read (a backstop only)"],
  ["s", "every prebuild staged (unlisted native files)", "const files = manifest.native[key];", "const files = Object.values(manifest.native).filter(Array.isArray).flat();"],

  ["s", "another package accepted", 'if (m?.package?.name !== "node-pty" || ', "if ("],
  ["s", "a symlink on the path accepted", 'if (st.isSymbolicLink()) refuse(`stage: ${parts.slice(0, k).join("/")} is a symlink`);', ""],
  ["s", "only the last component checked", "for (let k = 1; k <= parts.length; k++) {", "for (let k = parts.length; k <= parts.length; k++) {"],
  ["s", "node-addon-api not pinned", "if (addon?.version !== manifest.nodeAddonApi.version || ", "if (false && "],
  ["s", "a second node-pty in the lock accepted", 'if (named("node-pty").length !== 1 || ', "if ("],
  ["s", "a nested node-addon-api accepted", 'if (named("node-addon-api").length !== 1 || named("node-addon-api")[0] !== "node_modules/node-addon-api") refuse("lock: exactly one node-addon-api, at the root");', ""],
  ["s", "an npm alias accepted", 'if (entry.name !== undefined && entry.name !== "node-pty") refuse("lock: node-pty is an alias");', ""],
  ["s", "another source accepted", 'if (entry.resolved !== manifest.package.resolved) refuse("lock: node-pty source");', ""],
  ["s", "an extra dependency accepted", 'if (JSON.stringify(entry.dependencies ?? {}) !== JSON.stringify(manifest.package.dependencies)) refuse("lock: node-pty dependencies");', ""],
  ["s", "a path outside the allowlist accepted", "re.test(f.path) && HEX64", "HEX64"],
  ["s", "a duplicate native entry accepted", "if (!unique(files)) refuse(`manifest: native ${key} duplicate`);", ""],
  ["s", "the staged root left to the umask", "chmodSync(work, 0o700); // exact", "void 0; // exact"],
  ["s", "the staged directories left to the umask", "          mkdirSync(d);\n          chmodSync(d, 0o700);", "          mkdirSync(d);"],
  ["s", "the node-gyp tree not checked", 'if (manifest.builder.treeSha256 !== undefined && treeHash(join(nodeRoot, manifest.builder.path)) !== manifest.builder.treeSha256) refuse("builder: tree hash");', ""],
  ["s", "the node binary not checked", 'if (manifest.builder.nodeBinarySha256 !== undefined && sha256(readFileSync(join(nodeRoot, "bin", "node"))) !== manifest.builder.nodeBinarySha256) refuse("builder: bin/node hash");', ""],
];
runMutants({ root, files: F, tests: T, mutants: M });
