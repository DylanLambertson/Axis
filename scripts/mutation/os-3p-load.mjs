// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3p P4, the native terminal loader: the verifier and its cache (pty/native-loader.ts, compiled), the pty
// entry's spawn choice (pty/pty-spawn.ts), our lib/utils.js, the bundled list, the attestation check and the replaced runtime file
// (scripts/native-stage.mjs).
//
//   npm run build && node scripts/mutation/os-3p-load.mjs "$PWD"
//
// Each mutant edits ONE file, runs the tests that must catch it, and restores the file (run.mjs).
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const A = `${root}/apps/desktop`;
const F = { l: `${A}/dist/tsc/pty/native-loader.js`, s: `${A}/dist/tsc/pty/pty-spawn.js`, u: `${A}/native/node-pty-utils.js`, n: `${A}/scripts/native-stage.mjs` };
const T = { l: [`${A}/dist/tsc/test/native-loader.test.js`], s: [`${A}/dist/tsc/test/native-loader.test.js`], u: [`${A}/test/native-list.test.mjs`], n: [`${A}/test/native-list.test.mjs`] };
const M = [
  // The platform and the list.
  ["l", "any platform loads", "want === undefined || ", "", "with no table entry `want` is undefined, and no listed path equals undefined, so the path comparison refuses it too (two guards)"],
  ["l", "more than one native entry", " || d.list.native.length !== 1", ""],
  ["l", "another native path", " || d.list.native[0]?.path !== want", ""],
  ["l", "no runtime files accepted", " || d.list.runtime.length === 0", ""],
  ["l", "a path of any shape", "SAFE_REL.test(f.path) && ", ""],
  ["l", "a hash of any shape", " && HEX64.test(f.sha256)", "", "a hash that is not 64 lowercase hex never equals a computed sha256, so the file comparison refuses it in any case (a shape backstop)"],
  ["l", "a duplicate path accepted", "if (expected.size !== listed.length)", "if (false)"],
  // The root and the tree.
  ["l", "an ancestor of another owner accepted", "if (!st.isDirectory() || (st.uid !== d.uid && st.uid !== 0) || ", "if (!st.isDirectory() || "],
  ["l", "only app.asar refused", 'part.endsWith(".asar")', 'part === "app.asar"'],
  ["l", "a sticky writable directory inside the tree accepted", "|| (st.mode & 0o022) !== 0)", "|| ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0))"],
  ["l", "the entry's root from the working directory", 'root: join(dir, "native", "node-pty")', 'root: join(process.cwd(), "native", "node-pty")'],
  ["l", "the entry's require from the loader's own file", "requireFrom: createRequire,", "requireFrom: () => createRequire(import.meta.url),"],
  ["l", "the parent chain not checked", "if (!st.isDirectory() || (st.uid !== d.uid && st.uid !== 0) || ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0))", "if (false)"],
  ["l", "a writable parent accepted", " || ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0))", ")"],
  ["l", "a sticky parent refused", " && (st.mode & 0o1000) === 0))", "))"],
  ["l", "the chain stops at the parent", "        if (dir === dirname(dir))\n            break;", "        break;"],
  ["l", "a relative root", "if (!isAbsolute(d.root) || ", "if (", "realpath of a relative path is absolute, so the realpath comparison refuses it too (the absolute check names the reason)"],
  ["l", "a root not in its canonical form", " || realpathSync(d.root) !== d.root)", ")"],
  ["l", "a root inside an asar archive", 'if (d.root.split("/").some((part) => part.endsWith(".asar")))', "if (false)"],
  ["l", "another owner accepted", "(st.uid !== uid && st.uid !== 0) || ", ""],
  ["l", "a group- or other-writable entry accepted", " || (st.mode & 0o022) !== 0)", ")"],
  ["l", "a group-writable entry accepted", "|| (st.mode & 0o022) !== 0)", "|| (st.mode & 0o002) !== 0)"],
  ["l", "an extra directory accepted", "            if (!dirs.has(rel))\n                refuse();\n", ""],
  ["l", "a directory's mode not checked", "            privateEntry(st, d.uid);\n", ""],
  ["l", "an extra file accepted", "if (!st.isFile() || !expected.has(rel))", "if (!st.isFile())"],
  ["l", "a link in the tree accepted", "if (!st.isFile() || !expected.has(rel))", "if (!expected.has(rel))", "a link at a listed path is refused again by the per-file lstat before it is hashed, and a link at any other path is not listed (two guards)"],
  ["l", "a missing listed file accepted", "    for (const p of expected.keys())\n        if (!found.has(p))\n            refuse();\n", "", "a missing listed file fails its per-file lstat (ENOENT) before it is hashed, which refuses too (two guards)"],
  // Each file.
  ["l", "a hash mismatch accepted", "if (hashListed(join(d.root, rel), d.uid, lstat) !== sha)", "if (hashListed(join(d.root, rel), d.uid, lstat) === null)"],
  ["l", "a hard link accepted", " || st.nlink !== 1 || st.size === 0", " || st.size === 0"],
  ["l", "a file's mode not checked", "    privateEntry(seen, uid);\n", ""],
  ["l", "an empty file accepted", " || st.size === 0", ""],
  ["l", "the size cap removed", " || st.size > MAX_FILE", ""],
  ["l", "O_NOFOLLOW dropped", "constants.O_RDONLY | constants.O_NOFOLLOW", "constants.O_RDONLY", "the walk and lstat refused every link just before: O_NOFOLLOW closes only the race between the two, which a test cannot stage"],
  ["l", "the opened inode not compared", " || st.ino !== seen.ino || st.dev !== seen.dev", "", "the same file was lstat'ed just before with no link on its path: a different inode needs a swap between the two (a race backstop)"],
  ["l", "the short-read check dropped", "if (readSync(fd, bytes, 0, st.size, 0) !== st.size)", "if (readSync(fd, bytes, 0, st.size, 0) !== st.size && false)", "a regular file read at its fstat size: a short read needs it to shrink between the two (a race backstop)"],
  // The load and the cache.
  ["l", "the package by a bare name", 'd.requireFrom(join(d.root, "package.json"))("./lib/index.js")', 'd.requireFrom(join(d.root, "package.json"))("node-pty")'],
  ["l", "the package from elsewhere", 'd.requireFrom(join(d.root, "package.json"))', 'd.requireFrom(join(d.root, "..", "package.json"))'],
  ["l", "a package without spawn accepted", 'if (typeof mod?.spawn !== "function")', "if (mod === undefined)"],
  ["l", "a failure not cached", "            if (state === \"failed\")\n                throw new Error(UNAVAILABLE);\n", ""],
  ["l", "the cause in the message", "            catch {\n                state = \"failed\";\n                deps.stderr(UNAVAILABLE);\n                throw new Error(UNAVAILABLE);", "            catch (e) {\n                state = \"failed\";\n                deps.stderr(UNAVAILABLE);\n                throw new Error(`${UNAVAILABLE}: ${String(e)}`);"],
  ["l", "the cause in the stderr line", "            catch {\n                state = \"failed\";\n                deps.stderr(UNAVAILABLE);", "            catch (e) {\n                state = \"failed\";\n                deps.stderr(`${UNAVAILABLE}: ${String(e)}`);"],
  ["l", "no closed line", "                deps.stderr(UNAVAILABLE);\n", ""],
  // The spawn choice.
  ["s", "off builds the loader", "    if (!enabled)\n        return refusedSpawn;\n    const loader = makeLoader();", "    const loader = makeLoader();\n    if (!enabled)\n        return refusedSpawn;"],
  ["s", "off spawns through the loader", "    if (!enabled)\n        return refusedSpawn;\n", ""],
  ["s", "another refusal", 'throw new Error("no terminal backend");', 'throw new Error("no terminal");'],
  ["s", "the platform not passed", "(file, args, options), platform);", "(file, args, options));"],
  // Our utils.js.
  ["u", "any name loads", 'if (name !== "pty" || dir === undefined)', "if (dir === undefined)"],
  ["u", "any platform loads", 'if (name !== "pty" || dir === undefined)', 'if (name !== "pty")'],
  ["u", "a search with a fallback", 'return { dir: `../${dir}/`, module: require(require("node:path").join(__dirname, "..", dir, "pty.node")) };', 'for (const c of [dir, "build/Debug"]) { try { return { dir: `../${c}/`, module: require(require("node:path").join(__dirname, "..", c, "pty.node")) }; } catch {} } throw new Error("x");'],
  ["u", "an inherited key as a platform", "Object.hasOwn(APPROVED, `${process.platform}-${process.arch}`) ? ", "APPROVED[`${process.platform}-${process.arch}`] !== undefined ? "],
  ["u", "upstream's shape of dir changed", "dir: `../${dir}/`", "dir: `${dir}`"],
  // The list, the attestation check and the replaced file.
  ["n", "a list for any key", "const want = Object.hasOwn(NATIVE_TABLE, key) ? NATIVE_TABLE[key] : undefined;", "const want = NATIVE_TABLE[key] ?? \"build/Release/pty.node\";"],
  ["n", "a list from several entries", " || files.length !== 1 || ", " || "],
  ["n", "a list from another path", " || files[0].path !== want", ""],
  ["n", "a list from a short hash", " || !HEX64.test(files[0].sha256 ?? \"\")", ""],
  ["n", "a list from an entry with extra fields", ' || Object.keys(files[0]).sort().join() !== "path,sha256")', ")"],
  ["n", "a missing attestation accepted", "        gaps.push(`${key}: no attestation for ${f.sha256}`);\n", ""],
  ["n", "a mismatched attestation accepted", " || a.sha256 !== f.sha256 || ", " || "],
  ["n", "an attestation of another kind accepted", 'a.kind !== "axis.native-build/1" || ', ""],
  ["n", "an attestation of another platform accepted", " || a.platform !== key", ""],
  ["n", "an attestation of another file accepted", " || a.file !== f.path)", ")"],
  ["n", "upstream's utils.js not checked", '    verified(pkgDir, { path: f.path, sha256: f.upstreamSha256 }, "upstream");\n', ""],
  ["n", "upstream's bytes staged", 'return { ...verified(repoRoot, { path: f.replacedBy, sha256: f.sha256 }, "replacement"), path: f.path };', 'return verified(pkgDir, { path: f.path, sha256: f.upstreamSha256 }, "upstream");'],
  ["n", "any file replaced", "if (replaced !== (f.path === REPLACED.path) || ", "if ("],
  ["n", "any replacement", "(f.replacedBy !== REPLACED.replacedBy || ", "(false || "],
];
runMutants({ root, files: F, tests: T, mutants: M });
