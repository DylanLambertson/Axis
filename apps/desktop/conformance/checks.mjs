// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P5, the native conformance's pure checks (docs/design/own-shell-terminal-backend.md §9): the pinned facts of the built
// binary, the parsers of readelf, objdump, /proc/<pid>/maps and an fd listing, and the staged tree compared with the loader's
// list. Nothing here runs native code; the conformance job feeds these the outputs it collects. Mutants:
// scripts/mutation/os-3p-conform.mjs.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

export class ConformanceError extends Error {}
const fail = (why) => {
  throw new ConformanceError(why);
};

/**
 * The binary's facts, pinned exactly (read from the promoted build e333c757…, the first three runs): a drift fails. The only
 * libraries it may need, no RPATH or RUNPATH (no library is looked up next to it), and the newest symbol versions it may need,
 * which set the run-time floor (glibc 2.34, libstdc++ of GCC 11's GLIBCXX_3.4.22 or newer).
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

/** `/proc/<pid>/maps`: the mappings of exactly `path`, each with its inode. */
export function mappingsOf(maps, path) {
  const out = [];
  for (const line of maps.split("\n")) {
    // address perms offset dev inode pathname
    const m = /^[0-9a-f]+-[0-9a-f]+\s+\S{4}\s+[0-9a-f]+\s+[0-9a-f]+:[0-9a-f]+\s+([0-9]+)\s+(.*)$/.exec(line);
    if (m !== null && m[2] === path) out.push(Number(m[1]));
  }
  return out;
}

/** Every mapped file whose name ends in pty.node (any directory): the loaded native modules. */
export function nativeMappings(maps) {
  const names = new Set();
  for (const line of maps.split("\n")) {
    const m = /^[0-9a-f]+-[0-9a-f]+\s+\S{4}\s+[0-9a-f]+\s+[0-9a-f]+:[0-9a-f]+\s+[0-9]+\s+(\/.*\.node)(?: \(deleted\))?$/.exec(line);
    if (m !== null) names.add(m[1]);
  }
  return [...names].sort();
}

/** The loaded native module is exactly the staged file: one mapped path, that path, that inode. */
export function checkLoaded(maps, staged, inode) {
  const names = nativeMappings(maps);
  if (JSON.stringify(names) !== JSON.stringify([staged])) fail(`maps: the native modules mapped are ${names.join(", ") || "none"}`);
  const inodes = new Set(mappingsOf(maps, staged));
  if (inodes.size !== 1 || !inodes.has(inode)) fail(`maps: the staged file is mapped with inode ${[...inodes].join(", ")}, not ${inode}`);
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

/** The socket inodes a /proc/<pid>/net/{tcp,tcp6,udp,udp6,raw,raw6} table lists (its inode column). */
export function inetInodes(table) {
  const out = [];
  const lines = table.split("\n");
  const head = (lines[0] ?? "").trim().split(/\s+/);
  const at = head.indexOf("inode");
  if (at === -1) fail("net: no inode column");
  // The header's "tx_queue rx_queue" and "tr tm->when" are ONE field each in a row, so a row's inode is two fields to the left.
  for (const line of lines.slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length > at - 2 && f[0] !== "") out.push(Number(f[at - 2]));
  }
  return out;
}

/** No socket of the process is an internet socket: its IPC is Unix sockets only, so it reaches no network. */
export function checkNoNetwork(targets, tables) {
  const mine = new Set(socketInodes(targets));
  const hits = tables.flatMap(inetInodes).filter((i) => mine.has(i));
  if (hits.length > 0) fail(`network: internet sockets ${hits.join(", ")}`);
  return mine.size;
}
