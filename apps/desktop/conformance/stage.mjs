// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P5, the native conformance's first step (CI only, docs/design/own-shell-terminal-backend.md §9): from THIS run's build
// artifact, stage three test bundles with the native terminal on, through the real bundle and staging code, and check what
// can be checked without running native code.
//
//   node apps/desktop/conformance/stage.mjs --artifact <the downloaded artifact dir> --work <a new directory outside the repo>
//
// - the umask must be 022 (the loader's ownership rules), and the work directory new, absolute and outside the repository;
// - artifact/pty.node is read as a regular file and must hash to the expected value (conformance/expected.mjs): the committed
//   manifest's promoted linux-x64 entry; anything else stops here;
// - the bundles are built from the committed manifest, each stamped as a test bundle (the native terminal is on), which
//   assertShippable refuses; only for an unpromoted manifest (the unit tests' fixtures, given a hash) is a SCRATCH manifest
//   written into the work directory first, that manifest with linux-x64 set to the hash;
// - "good": the staged tree must be exactly the loader's list (checks.mjs checkTree) and the binary its pins (readelf, objdump);
// - "tampered": the same, with one byte of the staged pty.node flipped AFTER staging; "extra": the same, with an extra
//   build/Debug/pty.node. The real loader must refuse both (level 1).
// It writes <work>/stage.json for the later steps.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertShippable, bundle } from "../scripts/bundle.mjs";
import { nativeList, readManifest } from "../scripts/native-stage.mjs";
import { readRegular } from "../scripts/promote-native.mjs";
import { ConformanceError, checkBinary, checkTree, mapsDevice } from "./checks.mjs";
import { expectedHash } from "./expected.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "..", "..", "..");
const MANIFEST = join(here, "..", "native", "node-pty.manifest.json");
const NATIVE = "build/Release/pty.node";
const fail = (why) => {
  throw new ConformanceError(why);
};
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** A path that is outside the repository (and so outside every dist directory in it). */
export function outsideRepo(path, repo = REPO) {
  const rel = relative(repo, resolve(path));
  return isAbsolute(path) && (rel === ".." || rel.startsWith("../") || isAbsolute(rel));
}

/** The process's umask, read without the deprecated no-argument call. */
function currentUmask() {
  const u = process.umask(0o022);
  process.umask(u);
  return u;
}

/** `first` and `bundleFn` are for the unit tests only (a fixture's hash, a bundle that does not stamp). */
export async function stage({ artifact, work, umask = currentUmask(), manifestFile = MANIFEST, first = undefined, bundleFn = bundle }) {
  if (umask !== 0o022) fail(`stage: the umask is ${umask.toString(8)}, not 022`);
  if (!outsideRepo(work)) fail("stage: the work directory must be absolute and outside the repository");
  mkdirSync(work, { mode: 0o700 });
  const bytes = readRegular(artifact, "artifact/pty.node");
  const committed = readManifest(manifestFile);
  const want = expectedHash(committed, first);
  const got = sha256(bytes);
  if (want === undefined || got !== want) fail(`stage: pty.node is ${got}, expected ${want}`);
  // The scratch promotion, only now that the hash is the expected one.
  let manifestPath = manifestFile;
  if (committed.native["linux-x64"] === "unpromoted") {
    manifestPath = join(work, "scratch-manifest.json");
    if (!outsideRepo(manifestPath)) fail("stage: the scratch manifest must be outside the repository");
    const raw = JSON.parse(readFileSync(manifestFile, "utf8"));
    raw.native["linux-x64"] = [{ path: NATIVE, sha256: got }];
    writeFileSync(manifestPath, `${JSON.stringify(raw, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  }
  const input = join(work, "native-input");
  mkdirSync(join(input, "build", "Release"), { recursive: true, mode: 0o700 });
  writeFileSync(join(input, NATIVE), bytes, { flag: "wx", mode: 0o644 });
  const list = nativeList(readManifest(manifestPath), "linux-x64");
  const trees = {};
  for (const name of ["good", "tampered", "extra"]) {
    const out = join(work, name);
    await bundleFn(out, { native: input, nativeTerminal: true, manifestPath, platform: "linux", arch: "x64" });
    {
      // Every conformance bundle (native terminal on, or another manifest) carries the test stamp: none can ship.
      let refused = false;
      try {
        assertShippable(out);
      } catch {
        refused = true;
      }
      if (!refused) fail(`stage: the ${name} test bundle is not stamped as one`);
    }
    const root = join(out, "native", "node-pty");
    checkTree(root, list);
    trees[name] = { out, root, entry: join(out, "pty-entry.cjs"), native: join(root, NATIVE) };
  }
  // The tampered tree: one byte flipped in the middle of the staged module (same size, same mode, same inode).
  const t = readFileSync(trees.tampered.native);
  t[t.length >> 1] ^= 0xff;
  writeFileSync(trees.tampered.native, t);
  // The extra tree: a second candidate where upstream's search would look next.
  mkdirSync(join(trees.extra.root, "build", "Debug"), { mode: 0o700 });
  writeFileSync(join(trees.extra.root, "build", "Debug", "pty.node"), bytes, { flag: "wx", mode: 0o644 });
  const binary = checkBinary({ dynamic: execFileSync("readelf", ["-d", trees.good.native], { encoding: "utf8" }), objdump: execFileSync("objdump", ["-T", trees.good.native], { encoding: "utf8" }) });
  const st = statSync(trees.good.native, { bigint: true });
  const record = { sha256: got, manifestPath, scratch: manifestPath !== manifestFile, inode: st.ino.toString(), device: mapsDevice(st.dev), binary, trees };
  writeFileSync(join(work, "stage.json"), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  return record;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const at = (flag) => {
    const i = process.argv.indexOf(flag);
    if (i === -1 || process.argv[i + 1] === undefined) fail(`stage: ${flag} <dir> is required`);
    return resolve(process.argv[i + 1]);
  };
  const r = await stage({ artifact: at("--artifact"), work: at("--work") });
  console.log(`conformance stage: pty.node ${r.sha256}${r.scratch ? " (scratch promotion)" : ""}; NEEDED ${r.binary.needed.join(" ")}; GLIBC ${r.binary.glibcMax}; GLIBCXX ${r.binary.glibcxxMax}; inode ${r.inode}`);
}
