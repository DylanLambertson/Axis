// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The native terminal backend's pinned inputs and staging rule (OS-3p P1, docs/design/own-shell-terminal-backend.md §5 and §6).
// Nothing here builds or loads native code: it verifies the inputs against the committed manifest and stages ONLY the approved
// files, compared by sha256, into a private package copy. Every refusal throws; there is no fallback and no silent skip.
//
// - The package: `node-pty`'s version and the lock's integrity must be the manifest's (npm ci verifies the tarball against the
//   lock; this pins the lock entry itself).
// - The builder (for P2): the pinned Node toolchain's own node-gyp, its version and the sha256 of its package.json.
// - The headers (for P2): a downloaded tarball is accepted only when its sha256 is the manifest's committed literal.
// - Staging: EXACTLY the manifest's runtime files (package.json and the top-level lib JavaScript, no tests or maps) and native
//   files for the target platform, each a regular file with no symlink in any path component, compared by sha256; an unlisted
//   top-level lib/*.js refuses (it is not staged either way: the refusal is a tripwire for a changed install). The
//   verified bytes themselves are written, then hashed again. A platform the manifest does not list, or lists as "unpromoted"
//   (linux-x64 until its first build is promoted, §5), refuses. It stages into a fresh private sibling directory and renames it
//   into place only when every file passed, so a refusal leaves nothing, and an existing output (or a dangling link) refuses.
// - lib/shared and lib/worker are Windows-only and not staged (Windows is refused in v1, §8). lib/utils.js is REPLACED (P4): the
//   staged file is ours (apps/desktop/native/node-pty-utils.js, one approved path, no search, §6), checked against the entry's
//   sha256, while upstream's own copy must still be the entry's upstreamSha256 (a tripwire for a changed package).
// - nativeList: the approved list bundled into the pty entry at build time (P4), derived from the manifest alone.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
/** The one replaced runtime file, and its replacement (a path in this repository). */
export const REPLACED = Object.freeze({ path: "lib/utils.js", replacedBy: "apps/desktop/native/node-pty-utils.js" });
/** The one path a platform's native module may load from (the loader's fixed table, §6). darwin waits for OS-21 (§8). */
export const NATIVE_TABLE = Object.freeze({ "linux-x64": "build/Release/pty.node" });

export class NativeInputError extends Error {}
const refuse = (why) => {
  throw new NativeInputError(why);
};
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const HEX64 = /^[0-9a-f]{64}$/;

/** The manifest, with its shape checked (a malformed manifest refuses: every later check reads it). */
export function readManifest(path) {
  const m = JSON.parse(readFileSync(path, "utf8"));
  if (m?.package?.name !== "node-pty" || typeof m.package.version !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(m.package.integrity ?? "")) refuse("manifest: package");
  if (!HEX64.test(m?.headers?.sha256 ?? "") || typeof m.headers.file !== "string") refuse("manifest: headers");
  if (m?.builder?.name !== "node-gyp" || typeof m.builder.version !== "string" || !HEX64.test(m.builder.packageJsonSha256 ?? "")) refuse("manifest: builder");
  if (typeof m?.nodeAddonApi?.version !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(m.nodeAddonApi.integrity ?? "")) refuse("manifest: node-addon-api");
  // The one source change (RR-120): exactly this file and this patch text, with all three hashes.
  const p = m?.patch;
  if (p?.file !== "src/unix/pty.cc" || p.source !== "apps/desktop/native/pty-close-fds.inc" || ![p.originalSha256, p.patchSha256, p.patchedSha256].every((h) => HEX64.test(h ?? ""))) refuse("manifest: patch");
  // An allowlist of exact names, never a denylist of bad ones.
  const RUNTIME = /^(package\.json|lib\/[A-Za-z0-9_]+\.js)$/;
  const NATIVE = /^(prebuilds\/(darwin|linux)-(arm64|x64)\/(pty\.node|spawn-helper)|build\/Release\/pty\.node)$/;
  const safe = (re) => (f) => typeof f?.path === "string" && re.test(f.path) && HEX64.test(f.sha256 ?? "");
  const unique = (list) => new Set(list.map((f) => f.path)).size === list.length;
  if (!Array.isArray(m?.runtimeFiles) || m.runtimeFiles.length === 0 || !m.runtimeFiles.every(safe(RUNTIME)) || !unique(m.runtimeFiles)) refuse("manifest: runtime files");
  // Exactly lib/utils.js is replaced, by exactly our file, and upstream's own hash is kept beside it.
  for (const f of m.runtimeFiles) {
    const replaced = f.replacedBy !== undefined || f.upstreamSha256 !== undefined;
    if (replaced !== (f.path === REPLACED.path) || (replaced && (f.replacedBy !== REPLACED.replacedBy || !HEX64.test(f.upstreamSha256 ?? "")))) refuse("manifest: replaced runtime file");
  }
  const REGISTRY = /^https:\/\/registry\.npmjs\.org\//;
  if (!REGISTRY.test(m.package.resolved ?? "") || m.package.dependencies === null || typeof m.package.dependencies !== "object" || !REGISTRY.test(m.nodeAddonApi?.resolved ?? "")) refuse("manifest: package source");
  for (const [key, files] of Object.entries(m?.native ?? {})) {
    if (files === "unpromoted") continue;
    if (!Array.isArray(files) || files.length === 0) refuse(`manifest: native ${key}`);
    for (const f of files) if (!safe(NATIVE)(f)) refuse(`manifest: native ${key} entry`);
    if (!unique(files)) refuse(`manifest: native ${key} duplicate`);
  }
  return m;
}

/** The lock's node-pty entry and the installed package are exactly the manifest's version and integrity. */
export function verifyPackage({ manifest, lock, pkgDir }) {
  const all = Object.keys(lock?.packages ?? {});
  const named = (n) => all.filter((k) => k === n || k.endsWith(`/${n}`));
  if (named("node-pty").length !== 1 || named("node-pty")[0] !== "node_modules/node-pty") refuse("lock: exactly one node-pty, at the root");
  if (named("node-addon-api").length !== 1 || named("node-addon-api")[0] !== "node_modules/node-addon-api") refuse("lock: exactly one node-addon-api, at the root");
  if (all.some((k) => k.startsWith("node_modules/node-pty/node_modules/"))) refuse("lock: nothing nested under node-pty");
  const entry = lock.packages["node_modules/node-pty"];
  // An npm alias carries its real name in `name`; the source and the exact dependency set are pinned too.
  if (entry.name !== undefined && entry.name !== "node-pty") refuse("lock: node-pty is an alias");
  if (entry.resolved !== manifest.package.resolved) refuse("lock: node-pty source");
  if (JSON.stringify(entry.dependencies ?? {}) !== JSON.stringify(manifest.package.dependencies)) refuse("lock: node-pty dependencies");
  if (entry.version !== manifest.package.version) refuse("lock: node-pty version");
  if (entry.integrity !== manifest.package.integrity) refuse("lock: node-pty integrity");
  const addon = lock.packages["node_modules/node-addon-api"];
  if (addon?.version !== manifest.nodeAddonApi.version || addon?.integrity !== manifest.nodeAddonApi.integrity || addon?.resolved !== manifest.nodeAddonApi.resolved || (addon?.name !== undefined && addon.name !== "node-addon-api") || addon?.dependencies !== undefined) refuse("lock: node-addon-api");
  const installed = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  if (installed.name !== "node-pty" || installed.version !== manifest.package.version) refuse("installed: node-pty version");
}

/**
 * A directory's content as one sha256: every regular file below it (Python's own caches excluded), by sorted relative path,
 * as `path sha256` lines. A symlink or any other entry refuses.
 */
export function treeHash(dir) {
  const lines = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.name === "__pycache__" || e.name.endsWith(".pyc")) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) lines.push(`${p} ${sha256(readFileSync(join(dir, p)))}`);
      else refuse(`tree: ${p} is not a regular file`);
    }
  };
  walk("");
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/**
 * The pinned toolchain: node-gyp is the manifest's version, its package.json and its whole tree are byte for byte the
 * manifest's, and (when the manifest pins it) `bin/node` is the official release's binary.
 */
export function verifyBuilder({ manifest, nodeRoot }) {
  const pj = join(nodeRoot, manifest.builder.path, "package.json");
  if (!existsSync(pj)) refuse("builder: missing");
  const bytes = readFileSync(pj);
  if (JSON.parse(bytes.toString("utf8")).version !== manifest.builder.version) refuse("builder: version");
  if (sha256(bytes) !== manifest.builder.packageJsonSha256) refuse("builder: package.json hash");
  if (manifest.builder.treeSha256 !== undefined && treeHash(join(nodeRoot, manifest.builder.path)) !== manifest.builder.treeSha256) refuse("builder: tree hash");
  if (manifest.builder.nodeBinarySha256 !== undefined && sha256(readFileSync(join(nodeRoot, "bin", "node"))) !== manifest.builder.nodeBinarySha256) refuse("builder: bin/node hash");
}

/** A downloaded headers tarball is accepted only against the committed literal (never a hash fetched next to it). */
export function verifyHeaders({ manifest, bytes }) {
  if (sha256(bytes) !== manifest.headers.sha256) refuse("headers: sha256");
}

/** A listed file's bytes: no symlink in ANY component of its path below `dir`, a regular file, exactly its sha256. */
function verified(dir, f, what) {
  const parts = f.path.split("/");
  let st;
  for (let k = 1; k <= parts.length; k++) {
    try {
      st = lstatSync(join(dir, ...parts.slice(0, k)));
    } catch {
      refuse(`stage: missing ${f.path}`);
    }
    if (st.isSymbolicLink()) refuse(`stage: ${parts.slice(0, k).join("/")} is a symlink`);
  }
  if (!st.isFile()) refuse(`stage: ${f.path} is not a regular file`);
  const from = join(dir, f.path);
  const bytes = readFileSync(from);
  if (sha256(bytes) !== f.sha256) refuse(`stage: ${f.path} does not match its sha256 (${what})`);
  return { ...f, bytes };
}

/**
 * Stage the private package copy for `platform-arch` into `outDir` (which must not exist). `nativeDir` holds the native files at
 * the manifest's paths (the installed package for the macOS prebuilds; P2's build output for Linux). Returns what was staged.
 */
export function stageNative({ manifest, pkgDir, nativeDir = pkgDir, outDir, platform, arch, repoRoot = REPO_ROOT }) {
  const key = `${platform}-${arch}`;
  const files = manifest.native[key];
  if (files === undefined) refuse(`stage: ${key} is not a supported platform`);
  if (files === "unpromoted") refuse(`stage: ${key} has no promoted native build yet`);
  // Every file is checked before anything is written; an unlisted top-level lib/*.js refuses (it would be loadable).
  const listed = new Set(manifest.runtimeFiles.map((f) => f.path));
  for (const n of readdirSync(join(pkgDir, "lib"))) if (n.endsWith(".js") && !n.endsWith(".test.js") && !listed.has(`lib/${n}`)) refuse(`stage: lib/${n} is not listed`);
  // A replaced file: upstream's copy must still be the pinned one, and our replacement's bytes are what is staged.
  const runtime = (f) => {
    if (f.replacedBy === undefined) return verified(pkgDir, f, "runtime");
    verified(pkgDir, { path: f.path, sha256: f.upstreamSha256 }, "upstream");
    return { ...verified(repoRoot, { path: f.replacedBy, sha256: f.sha256 }, "replacement"), path: f.path };
  };
  const checked = [...manifest.runtimeFiles.map(runtime), ...files.map((f) => verified(nativeDir, f, "native"))];
  // A fresh private sibling, renamed into place only when everything passed: a refusal leaves nothing behind.
  const work = join(dirname(outDir), `.${basename(outDir)}.staging-${process.pid}-${Date.now()}`);
  mkdirSync(work);
  chmodSync(work, 0o700); // exact, whatever the umask: the staged copy is private (P4 loads from it)
  try {
    const staged = [];
    for (const f of checked) {
      const to = join(work, f.path);
      let d = work;
      for (const part of f.path.split("/").slice(0, -1)) {
        d = join(d, part);
        if (!existsSync(d)) {
          mkdirSync(d);
          chmodSync(d, 0o700);
        }
      }
      // The verified bytes themselves, into a new file; then hashed again from disk.
      writeFileSync(to, f.bytes, { flag: "wx" });
      chmodSync(to, f.executable === true ? 0o755 : 0o644); // exact, whatever the umask
      if (sha256(readFileSync(to)) !== f.sha256) refuse(`stage: ${f.path} changed while it was written`);
      staged.push({ path: f.path, sha256: f.sha256, executable: f.executable === true });
    }
    // An existing output (a directory, a file or a dangling link) refuses: renameSync onto a non-empty directory throws, and
    // lstat catches the rest before it.
    let exists = true;
    try {
      lstatSync(outDir);
    } catch {
      exists = false;
    }
    if (exists) refuse("stage: the output directory already exists");
    renameSync(work, outDir);
    return staged;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * The approved list the pty entry carries (bundled at build time, P4): the platform's native entries and every runtime file's
 * staged hash. Anything but exactly one promoted entry at the fixed table's path gives an EMPTY list, which the loader refuses.
 */
export function nativeList(manifest, key) {
  const files = manifest.native?.[key];
  const want = Object.hasOwn(NATIVE_TABLE, key) ? NATIVE_TABLE[key] : undefined;
  if (want === undefined || !Array.isArray(files) || files.length !== 1 || files[0].path !== want || !HEX64.test(files[0].sha256 ?? "") || Object.keys(files[0]).sort().join() !== "path,sha256") return { native: [], runtime: [] };
  return { native: [{ path: want, sha256: files[0].sha256 }], runtime: manifest.runtimeFiles.map((f) => ({ path: f.path, sha256: f.sha256 })) };
}

/** Promoted Linux hashes with no committed attestation of the same hash (the record and the manifest kept in step; CI only). */
export function attestationGaps(manifest, attestationsDir) {
  const gaps = [];
  for (const [key, files] of Object.entries(manifest.native)) {
    if (!Object.hasOwn(NATIVE_TABLE, key) || !Array.isArray(files)) continue;
    for (const f of files) {
      const p = join(attestationsDir, `${key}-${f.sha256}.json`);
      let a;
      try {
        a = JSON.parse(readFileSync(p, "utf8"));
      } catch {
        gaps.push(`${key}: no attestation for ${f.sha256}`);
        continue;
      }
      if (a.kind !== "axis.native-build/1" || a.platform !== key || a.sha256 !== f.sha256 || a.file !== f.path) gaps.push(`${key}: the attestation does not match ${f.sha256}`);
    }
  }
  return gaps;
}
