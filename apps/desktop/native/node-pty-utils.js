"use strict";
// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Staged IN PLACE of node-pty 1.1.0's lib/utils.js (OS-3p P4, docs/design/own-shell-terminal-backend.md §6): its sha256 is the
// manifest's lib/utils.js entry. Upstream's loadNativeModule SEARCHES build/Release, build/Debug and prebuilds/<platform>-<arch>,
// relative to two directories, and falls back from one to the next; this one loads exactly ONE path, from a fixed table, with no
// search and no fallback. Its callers in 1.1.0: index.js and unixTerminal.js ask for "pty"; windowsPtyAgent.js,
// windowsTerminal.js and conpty_console_list_agent.js ask for "conpty", "conpty_console_list" or "winpty" (Windows is refused in
// v1, §8). Every other name, and every platform not in the table, throws one closed message.
// It runs only inside the staged copy (a CommonJS package): apps/desktop is "type": "module", so this file cannot be required in
// place, and the tests copy it into a package tree first.
Object.defineProperty(exports, "__esModule", { value: true });
exports.loadNativeModule = exports.assign = void 0;

/** Upstream's `assign` (Object.assign over each source's own enumerable keys), unchanged in behaviour. */
function assign(target, ...sources) {
  for (const source of sources) for (const key of Object.keys(source)) target[key] = source[key];
  return target;
}
exports.assign = assign;

/** The one approved directory per platform-arch, relative to the package root. darwin waits for OS-21 (§8). */
const APPROVED = Object.freeze({ "linux-x64": "build/Release" });

function loadNativeModule(name) {
  const dir = Object.hasOwn(APPROVED, `${process.platform}-${process.arch}`) ? APPROVED[`${process.platform}-${process.arch}`] : undefined;
  if (name !== "pty" || dir === undefined) throw new Error("native module refused");
  // `dir` keeps upstream's shape (relative to lib/, with a trailing slash): unixTerminal.js resolves spawn-helper from it.
  return { dir: `../${dir}/`, module: require(require("node:path").join(__dirname, "..", dir, "pty.node")) };
}
exports.loadNativeModule = loadNativeModule;
