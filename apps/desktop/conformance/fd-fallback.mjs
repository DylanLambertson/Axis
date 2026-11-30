// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p, RR-120: builds fd-fallback.cc against native/pty-close-fds.inc and checks every path of the fd marking: close_range,
// the /proc/self/fd walk (an fd above a lowered limit included) and the loop below the limit each leave the child only 0, 1, 2
// and ls's own listing fd; with nothing marked, fds 103 and 5000 show (the harness sees a leak).
//
//   node apps/desktop/conformance/fd-fallback.mjs <a new directory for the build>
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2];
if (out === undefined) throw new Error("fd-fallback: an output directory is required");
mkdirSync(out, { mode: 0o700 });
// -Werror on the runner's own g++ (not the pinned build image): an image update with a new warning turns this advisory step red,
// which is the intended signal to look.
const build = (bin, fragment) =>
  execFileSync("g++", ["-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror", ...(fragment === undefined ? [] : [`-DAXIS_FRAGMENT="${fragment}"`]), "-o", bin, join(here, "fd-fallback.cc")], { stdio: "inherit" });
const run = (bin, mode) => spawnSync(bin, [mode], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const fds = (r) => r.stdout.trim().split(/\s+/).map(Number).sort((a, b) => a - b);
const bin = join(out, "fd-fallback");
build(bin);
const want = "[0,1,2,3]";
const seen = {};
for (const mode of ["close-range", "listed", "below"]) {
  const r = run(bin, mode);
  if (mode === "close-range" && r.status === 76) {
    console.log("fd-fallback: close-range skipped: this kernel has no close_range with CLOSE_RANGE_CLOEXEC (ENOSYS or EINVAL)");
    continue;
  }
  if (r.status !== 0) throw new Error(`fd-fallback: ${mode} exited ${r.status}${r.status === 75 ? " (fd 0, 1 or 2 marked close-on-exec)" : ""}`);
  seen[mode] = fds(r);
  if (JSON.stringify(seen[mode]) !== want) throw new Error(`fd-fallback: ${mode} left ${seen[mode].join(", ")}`);
}
seen.none = fds(run(bin, "none"));
if (!seen.none.includes(103) || !seen.none.includes(5000)) throw new Error(`fd-fallback: with nothing marked the harness saw ${seen.none.join(", ")}: it cannot see a leak`);
// The harness sees a marked fd 2 (the listing alone cannot: the C library reopens it on /dev/null at exec). Each variant of
// the C text marks fd 2 through one path, and that path must fail with exit 75.
const fragment = readFileSync(join(here, "..", "native", "pty-close-fds.inc"), "utf8");
for (const [mode, from, to] of [
  ["close-range", "syscall(SYS_close_range, 3, ~0U, CLOSE_RANGE_CLOEXEC) == 0", "syscall(SYS_close_range, 2, ~0U, CLOSE_RANGE_CLOEXEC) == 0"],
  ["listed", "if (digits && fd > 2 && fd != dir)", "if (digits && fd > 1 && fd != dir)"],
  ["below", "  for (int fd = 3; fd < limit; fd++)\n    axis_mark_cloexec(fd);", "  for (int fd = 2; fd < limit; fd++)\n    axis_mark_cloexec(fd);"],
]) {
  if (fragment.split(from).length !== 2) throw new Error(`fd-fallback: the ${mode} variant's anchor is not in the C text exactly once`);
  const file = join(out, `marks-fd2-${mode}.inc`);
  writeFileSync(file, fragment.replace(from, () => to));
  const vbin = join(out, `fd-fallback-marks-fd2-${mode}`);
  build(vbin, file);
  const r = run(vbin, mode);
  if (r.status !== 75 && !(mode === "close-range" && r.status === 76)) throw new Error(`fd-fallback: a ${mode} path that marks fd 2 was not caught (exit ${r.status})`);
  seen[`marks-fd2-${mode}`] = r.status;
}
console.log(`conformance fd marking: ${JSON.stringify(seen)}`);
