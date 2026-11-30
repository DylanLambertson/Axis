// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The one reviewed change the native build makes to the pinned node-pty 1.1.0 source (OS-3p, RR-120,
// docs/design/own-shell-terminal-backend.md §7): a backport of node-pty 1.2.0-beta.18's fix that marks every fd above 2
// close-on-exec in the forkpty child, so a terminal's shell inherits none of the pty process's own fds. 1.1.0's Linux path
// (src/unix/pty.cc: forkpty, then execvp in the child) closes nothing above fd 2.
//
// The change is applied on the host, after the sources are copied into the build input and before node-gyp runs. It refuses
// unless: the original file is byte for byte the manifest's `patch.originalSha256`; the inserted text (native/pty-close-fds.inc)
// is its `patch.patchSha256`; each anchor occurs EXACTLY once; and the result is its `patch.patchedSha256`. There is no way
// to build without it: the build calls this unconditionally.
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { NativeInputError } from "./native-stage.mjs";

export class NativePatchError extends NativeInputError {}
const refuse = (why) => {
  throw new NativePatchError(why);
};
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

export const PATCH_FILE = "src/unix/pty.cc";
export const PATCH_SOURCE = "apps/desktop/native/pty-close-fds.inc";

/** Where each piece goes: [what, the anchor (must occur once), the text inserted right before it]. */
export function insertions(fragment) {
  return [
    // The two helpers, before the first function after the includes.
    ["helpers", "void SetupExitCallback(Napi::Env env, Napi::Function cb, pid_t pid) {\n", `${fragment}\n`],
    // The limit, read in the parent before the fork (getrlimit is not async-signal-safe).
    ["limit", "  pid = forkpty(&master, nullptr, static_cast<termios*>(term), static_cast<winsize*>(&winp));\n", "#if defined(__linux__)\n  const int axis_fd_limit = axis_fd_limit_now();\n#endif\n"],
    // The call, in the forkpty child only, right before the block that calls execvp.
    ["call", "      {\n        char **old = environ;\n        environ = env;\n        execvp(argv[0], argv);\n", "#if defined(__linux__)\n      axis_close_inherited_fds(axis_fd_limit);\n#endif\n"],
  ];
}

/** The patched text of `original`, or a refusal. Pure: the hashes are the caller's to check. */
export function patchText(original, fragment) {
  let text = original;
  for (const [what, anchor, insert] of insertions(fragment)) {
    if (text.split(anchor).length !== 2) refuse(`patch: the ${what} anchor must occur exactly once in ${PATCH_FILE}`);
    text = text.replace(anchor, () => `${insert}${anchor}`); // a function: no "$" pattern in the text is ever expanded
  }
  return text;
}

/** Applies the change to the copied package in `pkgDir`, checking all three hashes; returns the record the build prints. */
export function applyNativePatch({ manifest, repoRoot, pkgDir }) {
  const p = manifest.patch;
  if (p?.file !== PATCH_FILE || p.source !== PATCH_SOURCE) refuse("patch: the manifest names another file or source");
  // No link anywhere below the copied package: the file read and the file written are the one regular file there.
  const parts = PATCH_FILE.split("/");
  for (let k = 1; k <= parts.length; k++) {
    const st = lstatSync(join(pkgDir, ...parts.slice(0, k)));
    if (st.isSymbolicLink() || (k < parts.length ? !st.isDirectory() : !st.isFile())) refuse(`patch: ${parts.slice(0, k).join("/")} is not a plain ${k < parts.length ? "directory" : "file"}`);
  }
  const target = join(pkgDir, PATCH_FILE);
  const original = readFileSync(target);
  if (sha256(original) !== p.originalSha256) refuse(`patch: ${PATCH_FILE} is not the pinned original`);
  const fragment = readFileSync(join(repoRoot, PATCH_SOURCE));
  if (sha256(fragment) !== p.patchSha256) refuse(`patch: ${PATCH_SOURCE} is not the pinned patch`);
  const patched = Buffer.from(patchText(original.toString("utf8"), fragment.toString("utf8")), "utf8");
  if (sha256(patched) !== p.patchedSha256) refuse(`patch: the patched ${PATCH_FILE} is not the pinned result`);
  const fd = openSync(target, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
  try {
    writeSync(fd, patched);
  } finally {
    closeSync(fd);
  }
  // Read back: what node-gyp will compile is exactly the pinned result.
  if (sha256(readFileSync(target)) !== p.patchedSha256) refuse(`patch: ${PATCH_FILE} changed while it was written`);
  return { originalSha256: p.originalSha256, patchSha256: p.patchSha256, patchedSha256: p.patchedSha256 };
}
