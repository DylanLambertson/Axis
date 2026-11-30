// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3p's one source change (RR-120): the patch step (apps/desktop/scripts/native-patch.mjs), the manifest's
// patch pins (native-stage.mjs), the build's unconditional call (build-native.mjs), the promotion's per-run check of the patch
// line (promote-native.mjs), and the C text's own guarantees (native/pty-close-fds.inc, checked as text: it is compiled only by
// the native build and run only by the conformance job).
//
//   node scripts/mutation/os-3p-patch.mjs "$PWD"
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const A = `${root}/apps/desktop`;
const F = { p: `${A}/scripts/native-patch.mjs`, n: `${A}/scripts/native-stage.mjs`, b: `${A}/scripts/build-native.mjs`, r: `${A}/scripts/promote-native.mjs`, c: `${A}/native/pty-close-fds.inc` };
const patchTest = [`${A}/test/native-patch.test.mjs`];
const T = { p: patchTest, n: patchTest, c: patchTest, b: [`${A}/test/native-build.test.mjs`], r: [`${A}/test/promote-native.test.mjs`] };
const M = [
  // The patch step.
  ["p", "a missing or repeated anchor accepted", "if (text.split(anchor).length !== 2) refuse", "if (text.split(anchor).length < 1) refuse"],
  ["p", "a changed original accepted", "if (sha256(original) !== p.originalSha256) refuse", "if (false) refuse"],
  ["p", "a changed patch text accepted", "if (sha256(fragment) !== p.patchSha256) refuse", "if (false) refuse"],
  ["p", "another result accepted", "if (sha256(patched) !== p.patchedSha256) refuse", "if (false) refuse"],
  ["p", "another file or source accepted", "if (p?.file !== PATCH_FILE || p.source !== PATCH_SOURCE) refuse", "if (p === undefined) refuse"],
  ["p", "the patched bytes not written", "    writeSync(fd, patched);\n", ""],
  ["p", "the written file not read back", "  if (sha256(readFileSync(target)) !== p.patchedSha256) refuse(`patch: ${PATCH_FILE} changed while it was written`);\n", "", "the file was just written with exactly those bytes, through O_NOFOLLOW, in the build's private work tree: only a race could change it (a backstop)"],
  ["p", "the call in the parent, before the fork", '["call", "      {\\n        char **old = environ;\\n        environ = env;\\n        execvp(argv[0], argv);\\n"', '["call", "  pid = forkpty(&master, nullptr, static_cast<termios*>(term), static_cast<winsize*>(&winp));\\n"'],
  ["p", "a link on the patched file's path followed", "if (st.isSymbolicLink() || ", "if (", "lstat reports a link as neither a directory nor a regular file, so the type check on each component refuses it too (the link check names the reason)"],
  ["p", "a dollar pattern expanded", "text.replace(anchor, () => `${insert}${anchor}`)", "text.replace(anchor, `${insert}${anchor}`)"],
  // The pins and the unconditional call.
  ["n", "no patch pins needed", 'if (p?.file !== "src/unix/pty.cc" || p.source !== "apps/desktop/native/pty-close-fds.inc" || ![p.originalSha256, p.patchSha256, p.patchedSha256].every((h) => HEX64.test(h ?? ""))) refuse("manifest: patch");', ""],
  ["b", "the build without the source change", "    const patch = applyNativePatch({ manifest, repoRoot, pkgDir: join(inDir, \"src\", \"node-pty\") });\n", "    const patch = { originalSha256: \"\", patchSha256: \"\", patchedSha256: \"\" };\n"],
  // The promotion's check of each run.
  ["r", "a run with another source change accepted", "if (patchLine !== `patch original ${p.originalSha256} patch ${p.patchSha256} patched ${p.patchedSha256}`) refuse", "if (false) refuse"],
  ["r", "the patch line accepted twice or from another job", "if (hits.length !== 1) refuse", "if (hits.length === 0) refuse"],
  ["r", "only the patched hash compared", "if (patchLine !== `patch original ${p.originalSha256} patch ${p.patchSha256} patched ${p.patchedSha256}`) refuse", "if (!patchLine.endsWith(`patched ${p.patchedSha256}`)) refuse"],
  ["r", "the patch dropped from the attestation", "    patch: { file: manifest.patch.file, originalSha256: manifest.patch.originalSha256, patchSha256: manifest.patch.patchSha256, patchedSha256: manifest.patch.patchedSha256 },\n", ""],
  // The C text.
  ["c", "the close_range number left to the headers", "#ifndef SYS_close_range\n#define SYS_close_range 436\n#endif\n", ""],
  ["c", "the flag left to the headers", "#ifndef CLOSE_RANGE_CLOEXEC\n#define CLOSE_RANGE_CLOEXEC (1U << 2)\n#endif\n", ""],
  ["c", "an unlimited limit not capped", "rl.rlim_cur == RLIM_INFINITY || rl.rlim_cur > cap)", "rl.rlim_cur > cap)"],
  ["c", "a fallback that stops at a gap", "  for (int fd = 3; fd < limit; fd++)\n    axis_mark_cloexec(fd);\n", "  for (int fd = 3; fd < limit; fd++)\n    if (fcntl(fd, F_GETFD) == -1 && fd > 15)\n      break;\n    else\n      axis_mark_cloexec(fd);\n"],
  ["c", "the /proc walk skipped", "  if (axis_mark_listed_fds() == 0)\n    return;\n", ""],
  ["c", "a partial walk counted as complete", "  return n == 0 ? 0 : -1;", "  return 0;"],
  ["c", "a non-async-signal-safe call in the child", "  int flags = fcntl(fd, F_GETFD);", "  int flags = fcntl(fd, F_GETFD); (void)getpid();"],
  ["c", "the ABI values on any architecture", "#if defined(__x86_64__) || defined(__aarch64__)\n#ifndef SYS_close_range", "#if 1\n#ifndef SYS_close_range"],
];
runMutants({ root, files: F, tests: T, mutants: M });
