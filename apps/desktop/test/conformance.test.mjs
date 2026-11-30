// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P5: the native conformance's own parsers and guards (conformance/checks.mjs, expected.mjs, stage.mjs's refusals), and
// the scratch-manifest bundle's TEST stamp (scripts/bundle.mjs). No native code runs here: the job in CI is the real run. The
// readelf and objdump fixtures are those tools' output for the first build e333c757…, whose pinned facts the promoted
// patched build b4f8ef67… shares (the conformance runs check them on it). Mutants: scripts/mutation/os-3p-conform.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConformanceError, LEVEL1_LOAD, PINNED, checkBinary, checkChildFds, checkClosedLine, checkLoaded, checkNoNetwork, checkRecord, checkSession, checkTree, checkVersion, compareVersions, finalError, gone, localInodes, mapsDevice, maxVersions, parseDynamic, recorder, strays } from "../conformance/checks.mjs";
import { expectedHash } from "../conformance/expected.mjs";
import { outsideRepo, stage } from "../conformance/stage.mjs";
import { TEST_BUNDLE_MARKER, assertShippable, bundle } from "../scripts/bundle.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const F = (n) => readFileSync(join(here, "fixtures", "conformance", n), "utf8");
const DYN = F("readelf-d.txt");
const OBJ = F("objdump-T.txt");
const fails = (re) => (e) => e instanceof ConformanceError && re.test(e.message);
const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), "axis-conform-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

test("the built module's facts: exactly the pinned libraries, no RPATH or RUNPATH, its SONAME, the newest symbol versions", () => {
  assert.deepEqual(checkBinary({ dynamic: DYN, objdump: OBJ }), { needed: PINNED.needed, glibcMax: "2.34", glibcxxMax: "3.4.22" });
  const line = (type, v) => ` 0x000000000000001d (${type})             Library: [${v}]`;
  for (const [what, dyn, obj, re] of [
    ["another library", `${DYN}\n${line("NEEDED", "libssl.so.3")}`, OBJ, /NEEDED/],
    ["a missing library", DYN.replace(/.*libgcc_s.*\n/, ""), OBJ, /NEEDED/],
    ["a RUNPATH", `${DYN}\n${line("RUNPATH", "$ORIGIN")}`, OBJ, /RPATH or RUNPATH/],
    ["an RPATH", `${DYN}\n${line("RPATH", "/opt/lib")}`, OBJ, /RPATH or RUNPATH/],
    ["another SONAME", DYN.replace("[pty.node]", "[other.node]"), OBJ, /SONAME/],
    ["a newer glibc", DYN, `${OBJ}\n0000000000000000      DF *UND*  0000000000000000 (GLIBC_2.38)  foo`, /GLIBC 2.38/],
    ["an older newest glibc", DYN, OBJ.replaceAll("GLIBC_2.34", "GLIBC_2.17"), /GLIBC 2.32/],
    ["a newer libstdc++", DYN, `${OBJ}\n0000000000000000      DF *UND*  0000000000000000 (GLIBCXX_3.4.30) bar`, /GLIBCXX 3.4.30/],
    ["no dynamic section", "", OBJ, /no dynamic section/],
  ]) assert.throws(() => checkBinary({ dynamic: dyn, objdump: obj }), fails(re), what);
  assert.deepEqual(parseDynamic(DYN).needed.sort(), PINNED.needed);
  assert.deepEqual(maxVersions("GLIBC_2.9 GLIBC_2.34 GLIBC_2.4 GLIBCXX_3.4.9 GLIBCXX_3.4.22"), { GLIBC: "2.34", GLIBCXX: "3.4.22" }, "numerically, not as text");
  assert.equal(compareVersions("2.9", "2.34"), -1);
  assert.equal(compareVersions("3.4", "3.4.0"), 0);
});

test("the maps: exactly one native module mapped, the staged path, with the verified device and inode", () => {
  const P = "/run/x/good/native/node-pty/build/Release/pty.node";
  const map = (path, inode, dev = "08:01") => `7f0000000000-7f0000001000 r--p 00000000 ${dev} ${inode}                   ${path}`;
  const lib = map("/usr/lib/x86_64-linux-gnu/libc.so.6", 5);
  checkLoaded([lib, map(P, 42), map(P, 42)].join("\n"), P, 42, "08:01");
  for (const [what, maps, re] of [
    ["nothing mapped", lib, /none/],
    ["another inode", map(P, 43), /mapped as 08:01\/43, not 08:01\/42/],
    ["another device", map(P, 42, "08:02"), /not 08:01\/42/],
    ["two inodes of the staged path", [map(P, 42), map(P, 43)].join("\n"), /mapped as/],
    ["a second pty.node", [map(P, 42), map("/tmp/evil/pty.node", 7)].join("\n"), /mapped are/],
    ["another .node module", [map(P, 42), map("/tmp/evil/other.node", 7)].join("\n"), /mapped are/],
    ["a second module from a deleted file", [map(P, 42), `${map("/tmp/evil/x.node", 7)} (deleted)`].join("\n"), /x.node \(deleted\)/],
    ["the staged file deleted", `${map(P, 42)} (deleted)`, /mapped are/],
    ["the module from elsewhere", map("/other/build/Release/pty.node", 42), /mapped are/],
  ]) assert.throws(() => checkLoaded(maps, P, 42, "08:01"), fails(re), what);
  // The device as maps prints it, cross-checked against the real /proc: the file this process runs is mapped with stat's device.
  const exePath = realpathSync(process.execPath);
  const exe = readFileSync("/proc/self/maps", "utf8").split("\n").find((l) => l.endsWith(` ${exePath}`));
  const [, dev, ino] = /^\S+\s+\S+\s+\S+\s+(\S+)\s+(\d+)\s/.exec(exe);
  const st = statSync(exePath, { bigint: true });
  assert.deepEqual([mapsDevice(st.dev), st.ino.toString()], [dev, ino], exePath);
  assert.equal(mapsDevice(66305), "103:01", "a major above 255");
});

test("the fds a shell inside the terminal sees: exactly 0, 1 and 2 on one pts, plus ls's own listing", () => {
  const l = (fd, to) => `lrwx------ 1 runner runner 64 Nov 29 10:00 ${fd} -> ${to}`;
  const good = ["total 0", l(0, "/dev/pts/3"), l(1, "/dev/pts/3"), l(2, "/dev/pts/3"), l(3, "/proc/4242/fd")].join("\n");
  assert.equal(checkChildFds(good), "/dev/pts/3");
  assert.throws(() => checkChildFds(`${good}\n${l(32, "'socket:[17645]'")}`), fails(/32 -> socket:\[17645\]/), "the quotes are stripped from the reported target");
  for (const [what, listing] of [
    ["a leaked socket", `${good}\n${l(4, "socket:[123]")}`],
    ["the leaks the first real run found (GNU ls quotes the socket)", `${good}\n${l(30, "anon_inode:inotify")}\n${l(32, "'socket:[17645]'")}\n${l(103, "/x/electron/dist/v8_context_snapshot.bin")}`],
    ["a leaked pipe", `${good}\n${l(9, "pipe:[77]")}`],
    ["another pts", good.replace("1 -> /dev/pts/3", "1 -> /dev/pts/9")],
    ["not a pts", good.replaceAll("/dev/pts/3", "/dev/null")],
    ["no stdin", good.replace(/.* 0 -> .*\n/, "")],
    ["no listing fd", good.replace(/.*\/proc\/4242\/fd/, "")],
  ]) assert.throws(() => checkChildFds(listing), fails(/fds:/), what);
});

test("the session: the shell leads its session and group, with a controlling terminal; a comm with spaces and parentheses parses", () => {
  assert.deepEqual(checkSession("4242 (sh) S 4200 4242 4242 34816 4242 4194560 0 0"), { pid: 4242, pgrp: 4242, session: 4242, ttyNr: 34816 });
  assert.equal(checkSession("77 (a (b) c) S 1 77 77 34817 0").pid, 77);
  for (const [what, stat] of [["not the group leader", "4242 (sh) S 4200 4200 4242 34816"], ["not the session leader", "4242 (sh) S 4200 4242 1 34816"], ["no terminal", "4242 (sh) S 4200 4242 4242 0"], ["unreadable", "garbage"]]) {
    assert.throws(() => checkSession(stat), fails(/session|stat/), what);
  }
});

test("no network: every socket of the process is a Unix or netlink socket (an allowlist), with nothing unread", async () => {
  // The real tables of this process: a Unix socket it opens is listed, an internet socket it opens is not, so it fails.
  const net = await import("node:net");
  const { readdirSync, readlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "axis-net-"));
  const unixServer = net.createServer().listen(join(dir, "s"));
  const tcpServer = net.createServer().listen(0, "127.0.0.1");
  await new Promise((r) => setTimeout(r, 100));
  try {
    const read = (n) => readFileSync(`/proc/self/net/${n}`, "utf8");
    const links = readdirSync("/proc/self/fd").map((n) => { try { return readlinkSync(`/proc/self/fd/${n}`); } catch { return "gone"; } });
    const sockets = links.filter((l) => l.startsWith("socket:"));
    const unix = read("unix");
    const local = new Set(localInodes(unix));
    const mineLocal = sockets.filter((l) => local.has(Number(/\[([0-9]+)\]/.exec(l)[1])));
    assert.ok(mineLocal.length >= 1, "the Unix socket is in the unix table");
    assert.throws(() => checkNoNetwork(sockets, { unix, netlink: read("netlink") }), fails(/not Unix or netlink/), "the TCP listener is caught");
    assert.equal(checkNoNetwork(mineLocal, { unix, netlink: read("netlink") }), mineLocal.length);
  } finally {
    unixServer.close();
    tcpServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
  const U = "Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000003 00000000 00000000 0001 03 11 @x\n0000000000000000: 00000003 00000000 00000000 0001 03 12\n";
  const N = "sk               Eth Pid        Groups   Rmem     Wmem     Dump  Locks    Drops    Inode\n0000000000000000 0   320126     00000113 0        0        0     2        0        13\n";
  assert.deepEqual([localInodes(U), localInodes(N)], [[11, 12], [13]]);
  assert.equal(checkNoNetwork(["socket:[11]", "socket:[13]", "/dev/null", "pipe:[3]"], { unix: U, netlink: N }), 2);
  assert.throws(() => checkNoNetwork(["socket:[13]", "socket:[99]"], { unix: U, netlink: N }), fails(/not Unix or netlink: 99/), "an ICMP or packet socket is in neither");
  assert.throws(() => checkNoNetwork(["socket:[13]"], { unix: U, netlink: "sk Eth Pid\n" }), fails(/no inode column/));
  assert.throws(() => checkNoNetwork(["socket:[11]", null], { unix: U, netlink: N }), fails(/not readable/), "an unreadable link");
  assert.throws(() => checkNoNetwork(["socket:[11]"], { unix: null, netlink: N }), fails(/not readable/), "an unreadable table");
  assert.throws(() => checkNoNetwork([], { unix: U, netlink: N }), fails(/not readable/), "no fd at all");
  assert.throws(() => checkNoNetwork(["/dev/null", "pipe:[3]"], { unix: U, netlink: N }), fails(/no socket seen/), "a snapshot that saw no socket");
  assert.throws(() => localInodes("no header"), fails(/no inode column/));
});

test("the run's rules: the pinned version, the one closed line, the record of checks, the cleanup kept beside the first failure", async (t) => {
  checkVersion("45.3.2", "45.3.2");
  for (const [r, p] of [["45.3.1", "45.3.2"], ["45.3.2", undefined], [undefined, "45.3.2"]]) assert.throws(() => checkVersion(r, p), fails(/electron/), `${r} ${p}`);
  const U = "native terminal backend unavailable";
  checkClosedLine(`${U}\n`, U, "/w/tree");
  for (const [what, err] of [["none", ""], ["two", `${U}\n${U}\n`], ["with detail", `${U}: EACCES\n`], ["naming the file", `${U}\nopen pty.node\n`], ["naming the tree", `${U}\n/w/tree\n`]]) {
    assert.throws(() => checkClosedLine(err, U, "/w/tree"), fails(/stderr/), what);
  }
  const all = Object.fromEntries(LEVEL1_LOAD.map((n) => [n, "pass"]));
  assert.deepEqual(checkRecord({ ...all, "child-fds": "fail" }, LEVEL1_LOAD), ["child-fds"]);
  const { "no-network": _skipped, ...missing } = all;
  assert.throws(() => checkRecord(missing, LEVEL1_LOAD), fails(/record: ran/), "a skipped check");
  assert.throws(() => checkRecord({ ...all, extra: "pass" }, LEVEL1_LOAD), fails(/record: ran/), "an unexpected check");
  const r = recorder();
  assert.equal(await r.check("a", () => 1), 1);
  await assert.rejects(r.check("b", () => { throw new Error("x"); }), fails(/^FAILED check: b: x$/));
  await r.soft("c", () => { throw new Error("y"); });
  await r.soft("d", () => {});
  assert.deepEqual([r.record, r.failed], [{ a: "pass", b: "fail", c: "fail", d: "pass" }, ["FAILED check: c: y"]]);
  assert.equal(finalError(undefined, []), undefined);
  assert.equal(finalError(new Error("FAILED check: io: z"), [7]).message, "FAILED check: io: z\nFAILED check: cleanup: processes left 7", "the first failure is kept");
  assert.equal(finalError(undefined, [7, 8]).message, "FAILED check: cleanup: processes left 7, 8");
  assert.equal(finalError("a thrown string", [7]).message, "a thrown string\nFAILED check: cleanup: processes left 7", "a non-Error first failure is kept");
  assert.deepEqual(strays([1, 2, 3], (p) => p !== 2), [2]);
  // gone(): this process is alive; a zombie counts as gone; a pid that does not exist is gone.
  const proc = tmp(t);
  mkdirSync(join(proc, String(process.pid)));
  writeFileSync(join(proc, String(process.pid), "stat"), `${process.pid} (a (b) c) S 1 1 1 0`);
  assert.equal(gone(process.pid, proc), false);
  writeFileSync(join(proc, String(process.pid), "stat"), `${process.pid} (a (b) c) Z 1 1 1 0`);
  assert.equal(gone(process.pid, proc), true, "a zombie");
  assert.equal(gone(process.pid), false);
  assert.equal(gone(2 ** 22 + 12345), true);
});

test("the staged tree is exactly the list: no other entry, directories 0700, files 0644, nothing missing", (t) => {
  const list = { runtime: [{ path: "package.json" }, { path: "lib/index.js" }], native: [{ path: "build/Release/pty.node" }] };
  const make = (edit) => {
    const root = join(tmp(t), "node-pty");
    for (const p of ["package.json", "lib/index.js", "build/Release/pty.node"]) {
      mkdirSync(dirname(join(root, p)), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, p), "x", { mode: 0o644 });
    }
    for (const d of ["", "lib", "build", "build/Release"]) chmodSync(join(root, d), 0o700);
    edit?.(root);
    return root;
  };
  assert.deepEqual(checkTree(make(), list), ["build/Release/pty.node", "lib/index.js", "package.json"]);
  for (const [what, edit, re] of [
    ["an extra file", (r) => writeFileSync(join(r, "lib/x.js"), "x", { mode: 0o644 }), /unexpected entry lib\/x.js/],
    ["an extra directory", (r) => mkdirSync(join(r, "build/Debug"), { mode: 0o700 }), /unexpected entry build\/Debug/],
    ["a file of another mode", (r) => chmodSync(join(r, "lib/index.js"), 0o664), /mode 664/],
    ["a private file", (r) => chmodSync(join(r, "lib/index.js"), 0o600), /mode 600/],
    ["a directory of another mode", (r) => chmodSync(join(r, "lib"), 0o755), /mode 755/],
    ["a missing file", (r) => rmSync(join(r, "lib/index.js")), /missing/],
    ["a link", (r) => { rmSync(join(r, "package.json")); symlinkSync("/etc/hostname", join(r, "package.json")); }, /unexpected entry package.json/],
  ]) assert.throws(() => checkTree(make(edit), list), fails(re), what);
  assert.throws(() => checkTree(make(), { runtime: [], native: [] }), fails(/empty/));
});

test("the expected hash: the manifest's promoted entry, the only source; the first build's constant is gone", () => {
  const raw = JSON.parse(readFileSync(join(here, "..", "native", "node-pty.manifest.json"), "utf8"));
  const source = readFileSync(join(here, "..", "conformance", "expected.mjs"), "utf8");
  const entry = raw.native["linux-x64"];
  assert.ok(Array.isArray(entry) && entry.length === 1 && /^[0-9a-f]{64}$/.test(entry[0].sha256), "linux-x64 is promoted to exactly one hash");
  assert.equal(expectedHash(raw), entry[0].sha256, "the committed manifest's entry");
  assert.equal(source.match(/[0-9a-f]{64}/g), null, "no hash is written in expected.mjs");
  assert.ok(!source.includes("FIRST_BUILD_SHA256"), "the first build's constant was deleted by the promotion");
  const h = "e".repeat(64);
  assert.equal(expectedHash({ native: { "linux-x64": "unpromoted" } }), undefined, "unpromoted expects nothing without a fixture's hash");
  assert.equal(expectedHash({ native: { "linux-x64": "unpromoted" } }, h), h, "a fixture's hash, for the stage's unit tests");
  const promoted = { native: { "linux-x64": [{ path: "build/Release/pty.node", sha256: h }] } };
  assert.equal(expectedHash(promoted), h);
  assert.equal(expectedHash(promoted, "0".repeat(64)), h, "the promoted entry wins over a fixture's hash");
  for (const v of [[], [{ sha256: h }, { sha256: h }], undefined, "other"]) assert.equal(expectedHash({ native: { "linux-x64": v } }, "0".repeat(64)), undefined, JSON.stringify(v));
});

test("the stage refuses before anything is staged: another umask, a work directory in the repository, an unexpected hash", async (t) => {
  const art = tmp(t);
  mkdirSync(join(art, "artifact"));
  writeFileSync(join(art, "artifact", "pty.node"), "not the expected module");
  const repo = join(here, "..", "..", "..");
  assert.equal(outsideRepo(join(repo, "dist", "x")), false);
  assert.equal(outsideRepo(repo), false);
  assert.equal(outsideRepo("relative/dir"), false);
  assert.equal(outsideRepo("relative/dir", "/no-such-repo"), false, "a relative path, even one that resolves outside, is refused");
  assert.equal(outsideRepo(join(tmpdir(), "x")), true);
  assert.equal(outsideRepo(`${repo}/..foo`), false, "a name starting with two dots is inside");
  assert.equal(outsideRepo(join(repo, "..")), true);
  await assert.rejects(stage({ artifact: art, work: join(tmp(t), "w"), umask: 0o002 }), fails(/umask is 2/));
  await assert.rejects(stage({ artifact: art, work: join(repo, "apps", "desktop", "dist", "conformance-x"), umask: 0o022 }), fails(/outside the repository/));
  const w = join(tmp(t), "w");
  const committed = JSON.parse(readFileSync(join(here, "..", "native", "node-pty.manifest.json"), "utf8")).native["linux-x64"][0].sha256;
  await assert.rejects(stage({ artifact: art, work: w, umask: 0o022 }), fails(new RegExp(`expected ${committed}$`)), "the committed manifest's promoted hash");
  assert.equal(existsSync(join(w, "scratch-manifest.json")), false, "no scratch manifest before the hash matched");
  const { createHash } = await import("node:crypto");
  const real = createHash("sha256").update("not the expected module").digest("hex");
  // Fixture manifests outside the repository: the committed one with linux-x64 unpromoted, and promoted to this artifact's hash.
  const fixtures = tmp(t);
  const fixture = (name, entry) => {
    const raw = JSON.parse(readFileSync(join(here, "..", "native", "node-pty.manifest.json"), "utf8"));
    raw.native["linux-x64"] = entry;
    writeFileSync(join(fixtures, name), JSON.stringify(raw));
    return join(fixtures, name);
  };
  const unpromoted = fixture("unpromoted.json", "unpromoted");
  await assert.rejects(stage({ artifact: art, work: join(tmp(t), "wu"), umask: 0o022, manifestFile: unpromoted }), fails(/expected undefined$/), "unpromoted, with no first build's hash, expects nothing");
  await assert.rejects(stage({ artifact: art, work: join(tmp(t), "wp"), umask: 0o022, manifestFile: unpromoted, first: `${real.slice(0, 63)}${real[63] === "0" ? "1" : "0"}` }), fails(/expected/), "the whole hash, not a prefix");
  // Unpromoted and the hash matching: the scratch manifest is written (outside the repository) and a bundle that is not stamped refuses.
  const w2 = join(tmp(t), "w2");
  const built = [];
  await assert.rejects(
    stage({ artifact: art, work: w2, umask: 0o022, manifestFile: unpromoted, first: real, bundleFn: async (out, o) => void built.push([out, o]) }),
    fails(/the good test bundle is not stamped as one/),
  );
  const scratch = JSON.parse(readFileSync(join(w2, "scratch-manifest.json"), "utf8"));
  assert.deepEqual(scratch.native["linux-x64"], [{ path: "build/Release/pty.node", sha256: real }]);
  assert.deepEqual(built.map(([out, o]) => [out, o.manifestPath, o.nativeTerminal]), [[join(w2, "good"), join(w2, "scratch-manifest.json"), true]]);
  // Promoted (the committed state since the promotion) and the hash matching: no scratch manifest, the promoted manifest is used.
  const promoted = fixture("promoted.json", [{ path: "build/Release/pty.node", sha256: real }]);
  const w3 = join(tmp(t), "w3");
  const built3 = [];
  await assert.rejects(
    stage({ artifact: art, work: w3, umask: 0o022, manifestFile: promoted, first: "0".repeat(64), bundleFn: async (out, o) => void built3.push([out, o]) }),
    fails(/the good test bundle is not stamped as one/),
    "a promoted manifest's entry wins over any first build's hash",
  );
  assert.equal(existsSync(join(w3, "scratch-manifest.json")), false);
  assert.deepEqual(built3.map(([out, o]) => [out, o.manifestPath, o.nativeTerminal]), [[join(w3, "good"), promoted, true]]);
});

test("a bundle from another manifest is stamped as a TEST bundle, which assertShippable refuses; manifestPath has no CLI or env", async (t) => {
  const plain = join(tmp(t), "plain");
  await bundle(plain, {});
  assertShippable(plain);
  const scratch = join(tmp(t), "m.json");
  writeFileSync(scratch, readFileSync(join(here, "..", "native", "node-pty.manifest.json")));
  const test1 = join(tmp(t), "test");
  await bundle(test1, { manifestPath: scratch });
  assert.ok(existsSync(join(test1, TEST_BUNDLE_MARKER)));
  assert.throws(() => assertShippable(test1), /test bundle .* must never ship/);
  const src = readFileSync(join(here, "..", "scripts", "bundle.mjs"), "utf8");
  const at = src.indexOf('if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url))');
  assert.notEqual(at, -1, "the command line block is found");
  assert.ok(!/manifest/i.test(src.slice(at)), "the command line cannot set it");
  assert.deepEqual(src.match(/process\.env(?:\.[A-Za-z_]+|\[[^\]]*\])?/g) ?? [], ["process.env.NODE_ENV"], "nor the environment (only the renderer's NODE_ENV define)");
});

test("the bundle CLI ignores every plausible way to set another manifest or the native terminal: flags and environment", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const raw = JSON.parse(readFileSync(join(here, "..", "native", "node-pty.manifest.json"), "utf8"));
  raw.native["linux-x64"] = [{ path: "build/Release/pty.node", sha256: "e".repeat(64) }];
  const scratch = join(tmp(t), "promoted.json");
  writeFileSync(scratch, JSON.stringify(raw));
  const out = join(tmp(t), "cli");
  const opts = JSON.stringify({ manifestPath: scratch, nativeTerminal: true });
  const r = spawnSync(process.execPath, [join(here, "..", "scripts", "bundle.mjs"), "--out", out, "--manifest", scratch, "--manifestPath", scratch, "--manifest-path", scratch, "--opts", opts, "--nativeTerminal", "--native-terminal"], {
    encoding: "utf8",
    env: { ...process.env, MANIFEST: scratch, MANIFEST_PATH: scratch, AXIS_MANIFEST: scratch, AXIS_NATIVE_TERMINAL: "1", NATIVE_TERMINAL: "1" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(join(out, TEST_BUNDLE_MARKER)), false, "a production bundle: not stamped");
  const entry = readFileSync(join(out, "pty-entry.cjs"), "utf8");
  assert.match(entry, /spawn: refusedSpawn,/, "the native terminal stayed off");
  assert.equal(entry.includes("e".repeat(64)), false, "the scratch manifest's hash is nowhere");
});
