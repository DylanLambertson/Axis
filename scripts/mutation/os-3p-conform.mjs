// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3p P5, the native conformance's own parsers and guards (apps/desktop/conformance/checks.mjs, expected.mjs,
// stage.mjs) and the TEST stamp of a conformance bundle (apps/desktop/scripts/bundle.mjs). The named rules level1.mjs and abi.mjs
// use (the version, the closed line, the record, the cleanup, the maps, the fds, the network, the session) live here, so a
// weakened rule is a mutant here; their inline comparisons (an exit code, a printed value) run only in the CI job, whose
// vacuity step covers one path more (a spawn failure under --expect load must fail).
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
  ["c", "a socket that is not Unix or netlink accepted", "if (other.length > 0) fail", "if (false) fail"],
  ["c", "only the Unix table read", "const local = new Set([...localInodes(unix), ...localInodes(netlink)]);", "const local = new Set([...localInodes(unix)]);"],
  ["c", "an unreadable link or table accepted", 'if (targets.length === 0 || targets.includes(null) || typeof unix !== "string" || typeof netlink !== "string") fail', "if (false) fail"],
  ["c", "a snapshot with no socket accepted", 'if (mine.length === 0) fail("network: no socket seen', 'if (false) fail("network: no socket seen'],
  ["c", "the inode column misread", "if (f.length > at && f[0] !== \"\") out.push(Number(f[at]));", "if (f.length > at && f[0] !== \"\") out.push(Number(f[at - 1]));"],
  ["c", "a non-Error first failure dropped", "primary instanceof Error ? primary.message : String(primary)", "primary instanceof Error ? primary.message : undefined"],
  ["c", "another Electron accepted", 'if (typeof pinned !== "string" || running !== pinned) fail', "if (false) fail"],
  ["c", "the closed line counted loosely", "if (lines.length !== 1 || lines[0].trim() !== closed) fail", "if (lines.length === 0) fail"],
  ["c", "a refusal naming the file accepted", 'if (stderr.includes("pty.node") || stderr.includes(root)) fail', "if (false) fail"],
  ["c", "live processes ignored by the cleanup", "return pids.filter((p) => !gone(p));", "return [];"],
  ["c", "a skipped check accepted", "if (JSON.stringify(names) !== JSON.stringify(want)) fail(`record:", "if (false) fail(`record:"],
  ["c", "the cleanup replaces the first failure", "const lines = [first, ", "const lines = ["],
  ["c", "a soft failure not kept", "        failed.push(message(name, e));\n", ""],
  ["c", "a zombie counted as alive", '=== "Z";', '=== "X";'],
  // The tree.
  ["c", "an unexpected entry accepted", "if (!st.isFile() || !files.has(rel)) fail", "if (!st.isFile()) fail"],
  ["c", "a link accepted in the tree", "if (!st.isFile() || !files.has(rel)) fail", "if (!files.has(rel)) fail"],
  ["c", "a file of another mode accepted", "if ((st.mode & 0o7777) !== 0o644) fail", "if (false) fail"],
  ["c", "a directory of another mode accepted", "if ((st.mode & 0o7777) !== 0o700) fail", "if (false) fail"],
  ["c", "a missing file accepted", "if (seen.length !== files.size) fail", "if (false) fail"],
  ["c", "an empty list accepted", 'if (files.size === 0) fail("tree: the list is empty");', ""],
  // The expected hash.
  ["e", "a fixture's hash after the promotion", "return entry.length === 1 ? entry[0].sha256 : undefined;", "return first;"],
  ["e", "two promoted entries accepted", "return entry.length === 1 ? entry[0].sha256 : undefined;", "return entry[0]?.sha256;"],
  ["e", "a fixture's hash over the promoted entry", "if (Array.isArray(entry)) return", "if (Array.isArray(entry) && first === undefined) return"],
  ["e", "any unpromoted value", 'return entry === "unpromoted" ? first : undefined;', "return first;"],
  // The stage's refusals.
  ["s", "another umask accepted", "if (umask !== 0o022) fail", "if (false) fail"],
  ["s", "a work directory in the repository", "if (!outsideRepo(work)) fail", "if (false) fail"],
  ["s", "a promoted manifest rewritten to a scratch one", 'if (committed.native["linux-x64"] === "unpromoted") {', "if (true) {"],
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
