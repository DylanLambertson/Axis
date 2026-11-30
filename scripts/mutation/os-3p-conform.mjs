// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3p P5, the native conformance's own parsers and guards (apps/desktop/conformance/checks.mjs, expected.mjs,
// stage.mjs) and the TEST stamp of a conformance bundle (apps/desktop/scripts/bundle.mjs). level1.mjs and abi.mjs only gather
// what these rules judge (they run in the CI job alone): every decision they make is a rule here, so a weakened rule is a
// mutant here. The CI vacuity step covers one path more: a spawn failure under --expect load must fail.
//
//   npm run build && node scripts/mutation/os-3p-conform.mjs "$PWD"
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const A = `${root}/apps/desktop`;
const F = { c: `${A}/conformance/checks.mjs`, e: `${A}/conformance/expected.mjs`, s: `${A}/conformance/stage.mjs`, b: `${A}/scripts/bundle.mjs` };
const t = [`${A}/test/conformance.test.mjs`];
const T = { c: t, e: t, s: t, b: [...t, `${A}/test/bundle-native.test.mjs`] };
const M = [
  // The binary's pins.
  ["c", "another library set accepted", "if (JSON.stringify([...d.needed].sort()) !== JSON.stringify(PINNED.needed)) fail", "if (false) fail"],
  ["c", "a RUNPATH accepted", " || d.runpath.length > 0)", ")"],
  ["c", "an RPATH accepted", "if (d.rpath.length > 0 || ", "if ("],
  ["c", "another SONAME accepted", "if (JSON.stringify(d.soname) !== JSON.stringify([PINNED.soname])) fail", "if (false) fail"],
  ["c", "a newer glibc accepted", "if (v.GLIBC !== PINNED.glibcMax || ", "if ("],
  ["c", "a newer libstdc++ accepted", " || v.GLIBCXX !== PINNED.glibcxxMax)", ")"],
  ["c", "versions compared as text", "if (max[m[1]] === undefined || compareVersions(m[2], max[m[1]]) > 0)", "if (max[m[1]] === undefined || m[2] > max[m[1]])"],
  ["c", "a missing dynamic section accepted", 'if (!seen) fail("readelf: no dynamic section");', ""],
  // The maps.
  ["c", "a second native module accepted", "if (JSON.stringify(names) !== JSON.stringify([staged])) fail", "if (!names.includes(staged)) fail"],
  ["c", "another inode or device accepted", "if (seen.size !== 1 || !seen.has(want)) fail", "if (seen.size === 0) fail"],
  ["c", "two mappings of the staged path accepted", "if (seen.size !== 1 || !seen.has(want)) fail", "if (!seen.has(want)) fail"],
  ["c", "the device ignored", "const want = `${device}/${inode}`;", "const want = [...new Set(mappingsOf(maps, staged))].find((x) => x.endsWith(`/${inode}`)) ?? `${device}/${inode}`;"],
  ["c", "a deleted mapping ignored", '( \\(deleted\\))?$/.exec(line);', '$/.exec(line);'],
  ["c", "only pty.node counted", "(\\/.*\\.node)( \\(deleted\\))?$", "(\\/.*pty\\.node)( \\(deleted\\))?$"],
  ["c", "the deleted marker dropped from the name", 'names.add(m[1] + (m[2] ?? ""));', "names.add(m[1]);"],
  ["c", "the device's high major bits lost", "((d >> 8n) & 0xfffn) | ((d >> 32n) & ~0xfffn)", "((d >> 8n) & 0xffn)"],
  // The fds and the session.
  ["c", "a leaked fd accepted", 'if (JSON.stringify(rest.map((f) => f.fd).sort((a, b) => a - b)) !== "[0,1,2]" || ', "if ("],
  ["c", "fds on several terminals accepted", " || pts.size !== 1 || ", " || "],
  ["c", "fds on something else accepted", " || !/^\\/dev\\/pts\\/[0-9]+$/.test([...pts][0]))", ")"],
  ["c", "an ls-quoted target kept quoted", '.replace(/^\'(.*)\'$/, "$1")', ""],
  ["c", "no listing fd accepted", 'if (own.length !== 1) fail("fds: no single listing fd");', ""],
  ["c", "not a group leader accepted", "if (s.pid !== s.pgrp || ", "if ("],
  ["c", "not a session leader accepted", " || s.pid !== s.session || ", " || "],
  ["c", "no terminal accepted", " || s.ttyNr === 0) fail", ") fail"],
  ["c", "the comm's parentheses misread", 'const close = text.lastIndexOf(")");', 'const close = text.indexOf(")");'],
  // The network.
  ["c", "an internet socket accepted", "if (hits.length > 0) fail", "if (false) fail"],
  ["c", "only the first net table read", "const hits = tables.flatMap(inetInodes)", "const hits = tables.slice(0, 1).flatMap(inetInodes)"],
  ["c", "an unreadable link or table accepted", 'if (targets.length === 0 || targets.includes(null) || tables.length !== 6 || tables.includes(null)) fail', "if (false) fail"],
  ["c", "a snapshot with no socket accepted", 'if (mine.size === 0) fail("network: no socket seen', 'if (false) fail("network: no socket seen'],
  ["c", "another Electron accepted", 'if (typeof pinned !== "string" || running !== pinned) fail', "if (false) fail"],
  ["c", "the closed line counted loosely", "if (lines.length !== 1 || lines[0].trim() !== closed) fail", "if (lines.length === 0) fail"],
  ["c", "a refusal naming the file accepted", 'if (stderr.includes("pty.node") || stderr.includes(root)) fail', "if (false) fail"],
  ["c", "live processes ignored by the cleanup", "return pids.filter((p) => !gone(p));", "return [];"],
  ["c", "a skipped check accepted", "if (JSON.stringify(names) !== JSON.stringify(want)) fail(`record:", "if (false) fail(`record:"],
  ["c", "the cleanup replaces the first failure", "const lines = [primary?.message, ", "const lines = ["],
  ["c", "a soft failure not kept", "        failed.push(message(name, e));\n", ""],
  ["c", "a zombie counted as alive", '=== "Z";', '=== "X";'],
  ["c", "the inode column misplaced", "out.push(Number(f[at - 2]))", "out.push(Number(f[at]))"],
  // The tree.
  ["c", "an unexpected entry accepted", "if (!st.isFile() || !files.has(rel)) fail", "if (!st.isFile()) fail"],
  ["c", "a link accepted in the tree", "if (!st.isFile() || !files.has(rel)) fail", "if (!files.has(rel)) fail"],
  ["c", "a file of another mode accepted", "if ((st.mode & 0o7777) !== 0o644) fail", "if (false) fail"],
  ["c", "a directory of another mode accepted", "if ((st.mode & 0o7777) !== 0o700) fail", "if (false) fail"],
  ["c", "a missing file accepted", "if (seen.length !== files.size) fail", "if (false) fail"],
  ["c", "an empty list accepted", 'if (files.size === 0) fail("tree: the list is empty");', ""],
  // The expected hash.
  ["e", "the constant after the promotion", "return entry.length === 1 ? entry[0].sha256 : undefined;", "return FIRST_BUILD_SHA256;"],
  ["e", "any unpromoted value", 'return entry === "unpromoted" ? first : undefined;', "return first;"],
  ["e", "a stale constant not seen", 'return Array.isArray(manifest.native?.["linux-x64"]) && source.includes("FIRST_BUILD_SHA256");', "return false;"],
  // The stage's refusals.
  ["s", "another umask accepted", "if (umask !== 0o022) fail", "if (false) fail"],
  ["s", "a work directory in the repository", "if (!outsideRepo(work)) fail", "if (false) fail"],
  ["s", "an unexpected hash accepted", "if (want === undefined || got !== want) fail", "if (want === undefined) fail"],
  ["s", "a relative path counted as outside", "return isAbsolute(path) && ", "return "],
  ["s", "a name starting with two dots counted as outside", '(rel === ".." || rel.startsWith("../") || isAbsolute(rel))', '(rel.startsWith("..") || isAbsolute(rel))'],
  ["s", "an unstamped test bundle accepted", "if (!refused) fail", "if (false) fail"],
  ["s", "the scratch manifest written before the hash check", "if (want === undefined || got !== want) fail(`stage: pty.node is ${got}, expected ${want}`);", "if (false) fail(\"\");"],
  ["s", "a scratch manifest inside the repository", 'if (!outsideRepo(manifestPath)) fail("stage: the scratch manifest must be outside the repository");', "", "the scratch manifest is a file in the work directory, which was already refused unless outside the repository (a backstop)"],
  // The stamp.
  ["b", "a bundle from another manifest not stamped", "  if (nativeTerminal || manifestPath !== MANIFEST) writeFileSync(", "  if (nativeTerminal) writeFileSync("],
  ["b", "a native-terminal bundle not stamped", "  if (nativeTerminal || manifestPath !== MANIFEST) writeFileSync(", "  if (manifestPath !== MANIFEST) writeFileSync("],
  ["b", "a test bundle accepted as shippable", "if (marked) throw new Error", "if (false) throw new Error"],
];
runMutants({ root, files: F, tests: T, mutants: M });
