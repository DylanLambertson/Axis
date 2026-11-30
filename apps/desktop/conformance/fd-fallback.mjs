// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p, RR-120: builds fd-fallback.cc against native/pty-close-fds.inc and checks every path of the fd marking: close_range,
// the /proc/self/fd walk (an fd above a lowered limit included) and the loop below the limit each leave the child only 0, 1, 2
// and ls's own listing fd; with nothing marked, fds 103 and 5000 show (the harness sees a leak).
//
//   node apps/desktop/conformance/fd-fallback.mjs <a new directory for the build>
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2];
if (out === undefined) throw new Error("fd-fallback: an output directory is required");
mkdirSync(out, { mode: 0o700 });
const bin = join(out, "fd-fallback");
execFileSync("g++", ["-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror", "-o", bin, join(here, "fd-fallback.cc")], { stdio: "inherit" });
const fds = (mode) => execFileSync(bin, [mode], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim().split(/\s+/).map(Number).sort((a, b) => a - b);
const want = "[0,1,2,3]";
const seen = {};
for (const mode of ["close-range", "listed", "below"]) {
  seen[mode] = fds(mode);
  if (JSON.stringify(seen[mode]) !== want) throw new Error(`fd-fallback: ${mode} left ${seen[mode].join(", ")}`);
}
seen.none = fds("none");
if (!seen.none.includes(103) || !seen.none.includes(5000)) throw new Error(`fd-fallback: with nothing marked the harness saw ${seen.none.join(", ")}: it cannot see a leak`);
console.log(`conformance fd marking: ${JSON.stringify(seen)}`);
