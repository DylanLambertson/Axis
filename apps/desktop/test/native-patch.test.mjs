// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p, RR-120: the one reviewed change to the pinned node-pty source (scripts/native-patch.mjs and native/pty-close-fds.inc),
// against the real 1.1.0 pty.cc: the pinned hashes, the exact anchors, where each piece lands, and every refusal. Nothing is
// compiled or loaded here (the native build compiles it; the conformance job runs it). Mutants: scripts/mutation/os-3p-patch.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NativePatchError, PATCH_FILE, PATCH_SOURCE, applyNativePatch, insertions, patchText } from "../scripts/native-patch.mjs";
import { NativeInputError, readManifest } from "../scripts/native-stage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..", "..", "..");
const MANIFEST = join(here, "..", "native", "node-pty.manifest.json");
const ORIGINAL = readFileSync(join(REPO, "node_modules", "node-pty", PATCH_FILE), "utf8");
const FRAGMENT = readFileSync(join(REPO, PATCH_SOURCE), "utf8");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const refused = (re) => (e) => e instanceof NativePatchError && re.test(e.message);
const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), "axis-patch-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

test("the pinned original, patch text and result: the manifest's three hashes are the real files'", () => {
  const p = readManifest(MANIFEST).patch;
  assert.equal(sha(ORIGINAL), p.originalSha256, "the installed 1.1.0 pty.cc");
  assert.equal(sha(FRAGMENT), p.patchSha256, "the patch text");
  assert.equal(sha(patchText(ORIGINAL, FRAGMENT)), p.patchedSha256, "the result");
});

test("each piece lands where it must: the helpers before the first function, the limit before forkpty, the call in the child before execvp", () => {
  const out = patchText(ORIGINAL, FRAGMENT);
  const at = (s) => {
    assert.equal(out.split(s).length, 2, `once: ${s}`);
    return out.indexOf(s);
  };
  assert.ok(at("static void\naxis_close_inherited_fds(int limit) {") < at("void SetupExitCallback(Napi::Env env, Napi::Function cb, pid_t pid) {"));
  const limit = at("  const int axis_fd_limit = axis_fd_limit_now();\n");
  const fork = at("  pid = forkpty(&master, nullptr,");
  const child = at("    case 0:\n");
  const call = at("      axis_close_inherited_fds(axis_fd_limit);\n");
  const exec = at("        execvp(argv[0], argv);\n");
  assert.ok(limit < fork && fork < child && child < call && call < exec, "the parent reads the limit; the child marks the fds right before execvp");
  // The child's failure path is upstream's: perror and _exit(1) after a failed execvp.
  assert.ok(out.indexOf('        perror("execvp(3) failed.");\n        _exit(1);', exec) > exec);
  // The macOS path (posix_spawn with POSIX_SPAWN_CLOEXEC_DEFAULT) is untouched, and only the Linux build compiles the change.
  assert.equal(out.slice(0, fork).split("POSIX_SPAWN_CLOEXEC_DEFAULT").length, ORIGINAL.slice(0, ORIGINAL.indexOf("  pid = forkpty(")).split("POSIX_SPAWN_CLOEXEC_DEFAULT").length);
  for (const piece of ["  const int axis_fd_limit = axis_fd_limit_now();\n", "      axis_close_inherited_fds(axis_fd_limit);\n"]) {
    const i = out.indexOf(piece);
    assert.equal(out.slice(out.lastIndexOf("#if", i), i).startsWith("#if defined(__linux__)\n"), true, piece);
  }
  // Removing the change gives the original back exactly (nothing else is touched).
  let back = out;
  for (const [, anchor, insert] of insertions(FRAGMENT)) back = back.replace(`${insert}${anchor}`, anchor);
  assert.equal(back, ORIGINAL);
});

test("the C text: close_range with CLOEXEC first, then the /proc walk, then every fd below a capped limit; ABI values only where known", () => {
  assert.match(FRAGMENT, /#if defined\(__x86_64__\) \|\| defined\(__aarch64__\)\n#ifndef SYS_close_range\n#define SYS_close_range 436\n#endif/);
  assert.match(FRAGMENT, /#if defined\(__x86_64__\)\n#define SYS_getdents64 217\n#else\n#define SYS_getdents64 61\n#endif/);
  assert.match(FRAGMENT, /#ifndef CLOSE_RANGE_CLOEXEC\n#define CLOSE_RANGE_CLOEXEC \(1U << 2\)\n#endif/);
  assert.match(FRAGMENT, /#if !defined\(SYS_close_range\) \|\| !defined\(SYS_getdents64\) \|\| !defined\(CLOSE_RANGE_CLOEXEC\)\n#error/, "another architecture must know them");
  assert.match(FRAGMENT, /axis_close_inherited_fds\(int limit\) \{\n {2}if \(syscall\(SYS_close_range, 3, ~0U, CLOSE_RANGE_CLOEXEC\) == 0\)\n {4}return;\n {2}if \(axis_mark_listed_fds\(\) == 0\)\n {4}return;\n {2}axis_mark_fds_below\(limit\);\n\}/, "the order of the three");
  assert.match(FRAGMENT, /rl\.rlim_cur == RLIM_INFINITY \|\| rl\.rlim_cur > cap\)\n {4}return static_cast<int>\(cap\);/, "an unlimited limit is capped");
  assert.match(FRAGMENT, /const rlim_t cap = static_cast<rlim_t>\(1\) << 20;/);
  const below = FRAGMENT.slice(FRAGMENT.indexOf("axis_mark_fds_below(int limit) {"), FRAGMENT.indexOf("axis_close_inherited_fds(int limit) {"));
  assert.match(below, /for \(int fd = 3; fd < limit; fd\+\+\)\n {4}axis_mark_cloexec\(fd\);\n\}/, "every fd below the limit, no gap bail-out");
  assert.match(FRAGMENT, /open\("\/proc\/self\/fd", O_RDONLY \| O_DIRECTORY \| O_CLOEXEC\)/);
  assert.match(FRAGMENT, /return n == 0 \? 0 : -1;/, "the walk counts only when the whole directory was read");
  // In the child, only async-signal-safe calls (open, close, fcntl, memcpy, raw system calls) and the helpers themselves.
  const child = FRAGMENT.slice(FRAGMENT.indexOf("axis_mark_cloexec(int fd) {"));
  assert.deepEqual([...new Set(child.match(/\b[a-z_0-9]+(?=\()/g))].sort(), ["alignas", "axis_close_inherited_fds", "axis_mark_cloexec", "axis_mark_fds_below", "axis_mark_listed_fds", "close", "fcntl", "memcpy", "open", "syscall"], "alignas is a specifier, not a call");
});

test("every refusal: a missing or repeated anchor, a changed original, a changed patch text, another result, another file", (t) => {
  for (const [what, anchor] of insertions(FRAGMENT).map(([w, a]) => [w, a])) {
    assert.throws(() => patchText(ORIGINAL.replace(anchor, ""), FRAGMENT), refused(new RegExp(`the ${what} anchor`)), `${what} missing`);
    assert.throws(() => patchText(`${ORIGINAL}${anchor}`, FRAGMENT), refused(new RegExp(`the ${what} anchor`)), `${what} twice`);
  }
  const m = readManifest(MANIFEST);
  const rig = (edit = {}) => {
    const repo = tmp(t);
    mkdirSync(join(repo, dirname(PATCH_SOURCE)), { recursive: true });
    writeFileSync(join(repo, PATCH_SOURCE), edit.fragment ?? FRAGMENT);
    const pkg = join(repo, "pkg");
    mkdirSync(join(pkg, dirname(PATCH_FILE)), { recursive: true });
    writeFileSync(join(pkg, PATCH_FILE), edit.original ?? ORIGINAL);
    return { repoRoot: repo, pkgDir: pkg };
  };
  const ok = rig();
  assert.deepEqual(applyNativePatch({ manifest: m, ...ok }), { originalSha256: m.patch.originalSha256, patchSha256: m.patch.patchSha256, patchedSha256: m.patch.patchedSha256 });
  assert.equal(sha(readFileSync(join(ok.pkgDir, PATCH_FILE))), m.patch.patchedSha256, "the patched bytes are written");
  for (const [what, edit, manifest, re] of [
    ["a changed original", { original: `${ORIGINAL}// x\n` }, m, /not the pinned original/],
    ["a changed patch text", { fragment: `${FRAGMENT}// x\n` }, m, /not the pinned patch/],
    ["another pinned result", {}, { ...m, patch: { ...m.patch, patchedSha256: "0".repeat(64) } }, /not the pinned result/],
    ["another file", {}, { ...m, patch: { ...m.patch, file: "src/unix/other.cc" } }, /another file or source/],
    ["another source", {}, { ...m, patch: { ...m.patch, source: "x.inc" } }, /another file or source/],
    ["no patch at all", {}, { ...m, patch: undefined }, /another file or source/],
  ]) {
    const r = rig(edit);
    assert.throws(() => applyNativePatch({ manifest, ...r }), refused(re), what);
    assert.equal(readFileSync(join(r.pkgDir, PATCH_FILE), "utf8"), edit.original ?? ORIGINAL, `${what}: nothing written`);
  }
  // A link anywhere on the patched file's path refuses (the write would land outside the copy): the directory, then the file.
  const linkedDir = rig();
  const elsewhere = tmp(t);
  mkdirSync(join(elsewhere, "unix"));
  writeFileSync(join(elsewhere, "unix", "pty.cc"), ORIGINAL);
  rmSync(join(linkedDir.pkgDir, "src"), { recursive: true });
  symlinkSync(elsewhere, join(linkedDir.pkgDir, "src"));
  assert.throws(() => applyNativePatch({ manifest: m, ...linkedDir }), refused(/src is not a plain directory/));
  assert.equal(readFileSync(join(elsewhere, "unix", "pty.cc"), "utf8"), ORIGINAL, "the link's target is untouched");
  const linkedFile = rig();
  rmSync(join(linkedFile.pkgDir, PATCH_FILE));
  symlinkSync(join(elsewhere, "unix", "pty.cc"), join(linkedFile.pkgDir, PATCH_FILE));
  assert.throws(() => applyNativePatch({ manifest: m, ...linkedFile }), refused(/pty.cc is not a plain file/));
  // The inserted text is inserted verbatim: a "$&" or "$`" in it is never expanded as a replacement pattern.
  assert.ok(patchText(ORIGINAL, "/* $& $` */\n").includes("/* $& $` */\n\nvoid SetupExitCallback("));
  // The manifest must carry the patch, for exactly this file and source, with three 64-hex hashes.
  for (const [what, patch] of [["missing", undefined], ["another file", { ...m.patch, file: "x" }], ["a short hash", { ...m.patch, patchSha256: "e".repeat(63) }]]) {
    const raw = JSON.parse(readFileSync(MANIFEST, "utf8"));
    raw.patch = patch;
    const p = join(tmp(t), "m.json");
    writeFileSync(p, JSON.stringify(raw));
    assert.throws(() => readManifest(p), (e) => e instanceof NativeInputError && /manifest: patch/.test(e.message), what);
  }
});
