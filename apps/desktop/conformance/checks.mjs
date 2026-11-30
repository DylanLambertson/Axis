// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P5, the native conformance's pure checks (docs/design/own-shell-terminal-backend.md §9): the pinned facts of the built
// binary, the parsers of readelf, objdump, /proc/<pid>/maps and an fd listing, and the staged tree compared with the loader's
// list. Nothing here runs native code; the conformance job feeds these the outputs it collects. Mutants:
// scripts/mutation/os-3p-conform.mjs.
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export class ConformanceError extends Error {}
const fail = (why) => {
  throw new ConformanceError(why);
};

/**
 * The binary's facts, pinned exactly (read from the first build e333c757…, and the same in the promoted patched build
 * b4f8ef67…, checked by every conformance run): a drift fails. The only libraries it may need, no RPATH or RUNPATH (no library
 * is looked up next to it), and the newest symbol versions it may need, which set the run-time floor (glibc 2.34, libstdc++ of GCC 11's GLIBCXX_3.4.22 or newer).
 */
export const PINNED = Object.freeze({
  needed: Object.freeze(["libc.so.6", "libgcc_s.so.1", "libstdc++.so.6"]),
  soname: "pty.node",
  glibcMax: "2.34",
  glibcxxMax: "3.4.22",
});

/** `readelf -d`: the NEEDED, RPATH, RUNPATH and SONAME entries. A listing without a dynamic section fails. */
export function parseDynamic(text) {
  const out = { needed: [], rpath: [], runpath: [], soname: [] };
  let seen = false;
  for (const line of text.split("\n")) {
    const m = /^\s*0x[0-9a-f]+\s+\((NEEDED|RPATH|RUNPATH|SONAME)\)\s+.*\[(.*)\]\s*$/.exec(line);
    if (/Dynamic section at offset/.test(line)) seen = true;
    if (m === null) continue;
    out[{ NEEDED: "needed", RPATH: "rpath", RUNPATH: "runpath", SONAME: "soname" }[m[1]]].push(m[2]);
  }
  if (!seen) fail("readelf: no dynamic section");
  return out;
}

/** `objdump -T`: the newest version of each symbol family it names (GLIBC, GLIBCXX), compared numerically. */
export function maxVersions(text) {
  const max = {};
  for (const m of text.matchAll(/\b(GLIBC|GLIBCXX)_([0-9]+(?:\.[0-9]+)*)\b/g)) {
    if (max[m[1]] === undefined || compareVersions(m[2], max[m[1]]) > 0) max[m[1]] = m[2];
  }
  return max;
}

export function compareVersions(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/** The binary against the pins: exactly the needed set, no RPATH or RUNPATH, its SONAME, and exactly the newest versions. */
export function checkBinary({ dynamic, objdump }) {
  const d = parseDynamic(dynamic);
  if (JSON.stringify([...d.needed].sort()) !== JSON.stringify(PINNED.needed)) fail(`readelf: NEEDED is ${d.needed.join(", ")}`);
  if (d.rpath.length > 0 || d.runpath.length > 0) fail("readelf: an RPATH or RUNPATH");
  if (JSON.stringify(d.soname) !== JSON.stringify([PINNED.soname])) fail(`readelf: SONAME is ${d.soname.join(", ")}`);
  const v = maxVersions(objdump);
  if (v.GLIBC !== PINNED.glibcMax || v.GLIBCXX !== PINNED.glibcxxMax) fail(`objdump: newest GLIBC ${v.GLIBC}, GLIBCXX ${v.GLIBCXX}`);
  return { needed: [...d.needed].sort(), glibcMax: v.GLIBC, glibcxxMax: v.GLIBCXX };
}

/** `/proc/<pid>/maps`: the mappings of exactly `path`, each as "<dev>/<inode>" (dev as maps prints it, "08:01"). */
export function mappingsOf(maps, path) {
  const out = [];
  for (const line of maps.split("\n")) {
    // address perms offset dev inode pathname
    const m = /^[0-9a-f]+-[0-9a-f]+\s+\S{4}\s+[0-9a-f]+\s+([0-9a-f]+:[0-9a-f]+)\s+([0-9]+)\s+(.*)$/.exec(line);
    if (m !== null && m[3] === path) out.push(`${m[1]}/${m[2]}`);
  }
  return out;
}

/** A stat() device number as /proc/<pid>/maps prints it: major:minor in hex, at least two digits each (Linux's encoding). */
export function mapsDevice(dev) {
  const d = BigInt(dev);
  const major = ((d >> 8n) & 0xfffn) | ((d >> 32n) & ~0xfffn);
  const minor = (d & 0xffn) | ((d >> 12n) & 0xffffff00n);
  return `${major.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}`;
}

/** Every mapped file whose name ends in pty.node (any directory): the loaded native modules. */
export function nativeMappings(maps) {
  const names = new Set();
  for (const line of maps.split("\n")) {
    // Any file whose name ends in .node, a deleted one included (kept with its marker, so it never equals the staged path).
    const m = /^[0-9a-f]+-[0-9a-f]+\s+\S{4}\s+[0-9a-f]+\s+[0-9a-f]+:[0-9a-f]+\s+[0-9]+\s+(\/.*\.node)( \(deleted\))?$/.exec(line);
    if (m !== null) names.add(m[1] + (m[2] ?? ""));
  }
  return [...names].sort();
}

/** The loaded native module is exactly the staged file: one mapped path, that path, that device and inode. */
export function checkLoaded(maps, staged, inode, device) {
  const names = nativeMappings(maps);
  if (JSON.stringify(names) !== JSON.stringify([staged])) fail(`maps: the native modules mapped are ${names.join(", ") || "none"}`);
  const want = `${device}/${inode}`;
  const seen = new Set(mappingsOf(maps, staged));
  if (seen.size !== 1 || !seen.has(want)) fail(`maps: the staged file is mapped as ${[...seen].join(", ")}, not ${want}`);
}

/**
 * The fds a shell inside the terminal sees, from `ls -l /proc/self/fd` run in it (ls's own listing fd is the one on
 * /proc/<pid>/fd): exactly 0, 1 and 2 on the terminal's pts, and nothing else (no socket, pipe, port or other file).
 */
export function checkChildFds(listing) {
  const fds = [];
  for (const line of listing.split("\n")) {
    const m = /\s([0-9]+)\s+->\s+(\S.*)$/.exec(line.trim());
    // GNU ls quotes a target holding shell metacharacters ('socket:[17645]').
    if (m !== null) fds.push({ fd: Number(m[1]), target: m[2].replace(/^'(.*)'$/, "$1") });
  }
  const own = fds.filter((f) => /^\/proc\/[0-9]+\/fd$/.test(f.target));
  const rest = fds.filter((f) => !own.includes(f));
  if (own.length !== 1) fail("fds: no single listing fd");
  const pts = new Set(rest.map((f) => f.target));
  if (JSON.stringify(rest.map((f) => f.fd).sort((a, b) => a - b)) !== "[0,1,2]" || pts.size !== 1 || !/^\/dev\/pts\/[0-9]+$/.test([...pts][0])) {
    fail(`fds: ${rest.map((f) => `${f.fd} -> ${f.target}`).join("; ")}`);
  }
  return [...pts][0];
}

/** The staged tree is exactly the loader's list and the directories it needs: no other entry, directories 0700, files 0644. */
export function checkTree(root, list) {
  const files = new Set([...list.runtime, ...list.native].map((f) => f.path));
  if (files.size === 0) fail("tree: the list is empty");
  const dirs = new Set([""]);
  for (const p of files) {
    const parts = p.split("/");
    for (let k = 1; k < parts.length; k++) dirs.add(parts.slice(0, k).join("/"));
  }
  const seen = [];
  const walk = (rel) => {
    const st = lstatSync(rel === "" ? root : join(root, rel));
    if (st.isDirectory() && dirs.has(rel)) {
      if ((st.mode & 0o7777) !== 0o700) fail(`tree: ${rel || "."} has mode ${(st.mode & 0o7777).toString(8)}`);
      for (const n of readdirSync(join(root, rel)).sort()) walk(rel === "" ? n : `${rel}/${n}`);
      return;
    }
    if (!st.isFile() || !files.has(rel)) fail(`tree: an unexpected entry ${rel}`);
    if ((st.mode & 0o7777) !== 0o644) fail(`tree: ${rel} has mode ${(st.mode & 0o7777).toString(8)}`);
    seen.push(rel);
  };
  walk("");
  if (seen.length !== files.size) fail(`tree: ${files.size - seen.length} listed file(s) missing`);
  return seen.sort();
}

/** `/proc/<pid>/stat`: pid, process group, session and controlling terminal (the comm field may hold spaces and parentheses). */
export function parseStat(text) {
  const close = text.lastIndexOf(")");
  const m = /^\s*([0-9]+) \(/.exec(text);
  if (m === null || close === -1) fail("stat: unreadable");
  const f = text.slice(close + 2).trim().split(/\s+/);
  // After the comm: state ppid pgrp session tty_nr ...
  if (f.length < 5) fail("stat: too short");
  return { pid: Number(m[1]), pgrp: Number(f[2]), session: Number(f[3]), ttyNr: Number(f[4]) };
}

/** The shell is its own session and process group leader (setsid), with a controlling terminal. */
export function checkSession(stat) {
  const s = parseStat(stat);
  if (s.pid !== s.pgrp || s.pid !== s.session || s.ttyNr === 0) fail(`session: pid ${s.pid}, group ${s.pgrp}, session ${s.session}, tty ${s.ttyNr}`);
  return s;
}

/** The inodes of the sockets among a process's fd link targets (`socket:[N]`). */
export function socketInodes(targets) {
  return targets.map((t) => /^socket:\[([0-9]+)\]$/.exec(t)?.[1]).filter((x) => x !== undefined).map(Number);
}

/** The inodes a /proc/<pid>/net/unix or /proc/<pid>/net/netlink table lists (its Inode column lines up with the header). */
export function localInodes(table) {
  const lines = table.split("\n");
  const at = (lines[0] ?? "").trim().split(/\s+/).findIndex((h) => h.toLowerCase() === "inode");
  if (at === -1) fail("net: no inode column");
  const out = [];
  for (const line of lines.slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length > at && f[0] !== "") out.push(Number(f[at]));
  }
  return out;
}

/**
 * Every socket of the process is a Unix or netlink socket, at the instant of the snapshot (an allowlist: an internet, ICMP,
 * UDP-Lite or packet socket is in neither table, so it fails). Every fd link and both tables must have been readable (null: not
 * read), and at least one socket must be seen (the process's own IPC), so the check cannot pass on a process it could not see.
 */
export function checkNoNetwork(targets, { unix, netlink }) {
  if (targets.length === 0 || targets.includes(null) || typeof unix !== "string" || typeof netlink !== "string") fail("network: an fd link or a net table was not readable");
  const mine = socketInodes(targets);
  if (mine.length === 0) fail("network: no socket seen (the snapshot saw nothing)");
  const local = new Set([...localInodes(unix), ...localInodes(netlink)]);
  const other = mine.filter((i) => !local.has(i));
  if (other.length > 0) fail(`network: sockets that are not Unix or netlink: ${other.join(", ")}`);
  return mine.length;
}

/** The pinned Electron is the one running (the ABI tested is the shipped one). */
export function checkVersion(running, pinned) {
  if (typeof pinned !== "string" || running !== pinned) fail(`electron: ${running} is running, ${pinned} is pinned`);
}

/** A refusal's stderr: exactly one line, exactly the closed message, and nothing naming the file or the tree. */
export function checkClosedLine(stderr, closed, root) {
  const lines = stderr.split("\n").filter((l) => l.includes(closed));
  if (lines.length !== 1 || lines[0].trim() !== closed) fail(`stderr: ${JSON.stringify(stderr)}`);
  if (stderr.includes("pty.node") || stderr.includes(root)) fail("stderr names the file");
}

/** The cleanup: the pids not gone. A failure here is added to the run's first failure, never in its place. */
export function strays(pids, gone) {
  return pids.filter((p) => !gone(p));
}

/** Every expected check ran (passed or failed) and nothing else: the record cannot pass by skipping one. */
export function checkRecord(record, expected) {
  const names = Object.keys(record).sort();
  const want = [...expected].sort();
  if (JSON.stringify(names) !== JSON.stringify(want)) fail(`record: ran ${names.join(", ")}; expected ${want.join(", ")}`);
  return Object.entries(record).filter(([, v]) => v !== "pass").map(([k]) => k).sort();
}

/** The checks each run must record (passed or failed): a run that skips one fails its record check. */
export const LEVEL1_LOAD = Object.freeze(["electron-version", "control", "main-maps-no-native", "spawn", "native-load", "io", "resize", "child-fds", "no-network", "exit-code", "group-kill", "input-meter", "exec", "pty-process-alive"]);
export const LEVEL1_REFUSE = Object.freeze(["electron-version", "control", "main-maps-no-native", "refused-1", "refused-2", "refused-one-closed-line", "refused-nothing-mapped", "exec", "pty-process-alive"]);
export const LEVEL2 = Object.freeze(["electron-abi", "load", "native-load", "write-queue-shape", "meter-and-group", "exit-code", "no-loader-line"]);

/** A run's record of its checks, and the bounded wrappers that fill it: `check` stops the run, `soft` keeps going. */
export function recorder() {
  const record = {};
  const failed = [];
  const message = (name, e) => `FAILED check: ${name}: ${e instanceof Error ? e.message : String(e)}`;
  return {
    record,
    failed,
    async check(name, fn) {
      try {
        const r = await fn();
        record[name] = "pass";
        return r;
      } catch (e) {
        record[name] = "fail";
        throw new ConformanceError(message(name, e));
      }
    },
    async soft(name, fn) {
      try {
        await fn();
        record[name] = "pass";
      } catch (e) {
        record[name] = "fail";
        failed.push(message(name, e));
      }
    },
  };
}

/** The error a run ends with: its own first failure, with a cleanup failure added after it, never in its place. */
export function finalError(primary, left) {
  const first = primary === undefined ? undefined : primary instanceof Error ? primary.message : String(primary);
  const lines = [first, left.length > 0 ? `FAILED check: cleanup: processes left ${left.join(", ")}` : undefined].filter(Boolean);
  return lines.length === 0 ? undefined : new ConformanceError(lines.join("\n"));
}

/** Gone, or a zombie (dead, not yet reaped by its parent: an interactive dash reaps only before a prompt). */
export function gone(pid, proc = "/proc") {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code === "ESRCH";
  }
  try {
    const stat = readFileSync(`${proc}/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z";
  } catch {
    return true;
  }
}
