// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The ADR 0005 D2 import boundary of packages/*: the rule tables and the verdict, moved out of imports.test.mjs (which runs
// them over every package) so the test file stays under 500 lines and other tests import the rules without running that
// suite. test/code-oss/stage-graph.test.mjs reads the restricted-module tables from this file.
import { readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isScriptFile } from "./loaders.mjs";
import { projectTrustVerdict, ptyClientVerdict } from "./pty-client-rule.mjs";
import { vaultVerdict } from "./vault-importers-rule.mjs";
import { daemonTestingVerdict } from "./daemon-testing-rule.mjs";
import { LOADER_BUILTINS } from "../../scripts/code-oss/stage-scan.mjs";
import { egressClientEdgeRefusal, listenerBuiltinRefusal, webHostEdgeRefusal } from "../../scripts/code-oss/web-rules.mjs";
import { egressBuiltinRefusal } from "../../scripts/code-oss/egress-rules.mjs";
import { RENDERER_PACKAGES } from "./renderer-packages.mjs";
import { MODULE_IMPORTS, MODULE_PACKAGE, TYPE_ONLY_IMPORTS } from "../../scripts/lint/module-rules.mjs";

export const packagesDir = fileURLToPath(new URL("../../packages/", import.meta.url));

// The own shell's renderer packages, shared with the renderer boundary pins (test/packages/renderer-packages.mjs).
export { RENDERER_PACKAGES };

/** Packages that must stay free of Node imports (contracts shared with the web target, and the renderer packages). */
export const NO_NODE = new Set(["protocol", ...RENDERER_PACKAGES]);

// The scanners imported above are the staging hook's own (scripts/code-oss/stage-ast.mjs, a TypeScript parse), so the lint and the
// hook cannot disagree about what a file imports.
/**
 * Subpaths of @axis/journal and the only packages that may import them. The user principal is minted by the
 * daemon's connection layer from the attested connection; nothing else may be able to create one. Any other
 * `@axis/journal/...` deep import is refused. Other packages' subpaths (for example `@axis/providers/contract`)
 * are unrestricted, as before.
 */
export const JOURNAL_SUBPATHS = new Map([["@axis/journal/daemon-principal", new Set(["daemon"])]]);

/** The trust attestation is minted by the daemon's connection layer from main's attestation (threat model TRU-2). */
export const RUNS_SUBPATHS = new Map([["@axis/runs/daemon-attestation", new Set(["daemon"])]]);

/**
 * The composition root (docs/design/daemon-host.md section 2.1). It is the only package that may import every other
 * package, and nothing imports it. Some packages are reachable only from named files of `daemon-host`, relative to its
 * directory; `@axis/journal/daemon-principal` is also kept for the daemon package, as above.
 */
export const HOST_PACKAGE = "daemon-host";
export const HOST_FILE_RULES = new Map([
  ["@axis/journal/daemon-principal", ["src/handlers/review.ts"]],
  ["@axis/git-snapshot", ["src/bindings/snapshot.ts"]],
  ["@axis/worktrees", ["src/bindings/worktrees.ts"]],
  ["@axis/worktrees/daemon-confirm", ["src/gate/worktrees-confirm.ts"]],
  ["@axis/runs/daemon-attestation", ["src/gate/run-trust.ts"]],
]);
/**
 * The files that may load the two minter modules (`gate/worktrees-confirm.ts`, `gate/run-trust.ts`): the public index (which re-exports
 * their closed-over factories) and the composition root (ticket H12), the one place that builds the gate and hands handler code only
 * the registrar. A handler, a service, a binding or another composition part may not.
 */
/** The files that may load the composition root: the public index, and the utility process entry (it calls `composeDaemonHost` and nothing else of it). */
export const COMPOSE_IMPORTERS = new Set(["src/index.ts", "src/entry.ts"]);
export const COMPOSITION_FILES = new Set(["src/index.ts", "src/compose.ts"]);
/** The files that may load `src/bindings/providers.ts` (the egress point): the composition root, the host (its audit allowlist) and the public index. */
export const PROVIDERS_IMPORTERS = new Set(["src/compose.ts", "src/host.ts", "src/index.ts"]);
/** Packages whose bindings live in `src/bindings/*.ts` of the host (they land with their own changes). */
export const HOST_BINDING_PACKAGES = ["@axis/broker", "@axis/runs", "@axis/review"];

/** Judge the host-only rules; null means no host rule applies and the general rules decide. */
export function hostViolation(pkg, spec, file, pkgDir) {
  if (spec === "@axis/daemon-host" || spec.startsWith("@axis/daemon-host/")) {
    return "nothing in packages/* may import the daemon host";
  }
  const ptyClient = pkg === HOST_PACKAGE ? ptyClientVerdict(spec, file === null || pkgDir === null ? null : relative(pkgDir, file).split(sep).join("/")) : null;
  if (ptyClient !== null) return ptyClient;
  const vault = pkg === HOST_PACKAGE ? vaultVerdict(spec, file === null || pkgDir === null ? null : relative(pkgDir, file).split(sep).join("/")) : null;
  if (vault !== null) return vault;
  const files = HOST_FILE_RULES.get(spec);
  const binding = HOST_BINDING_PACKAGES.some((p) => spec === p || spec.startsWith(`${p}/`));
  if (files === undefined && !binding) return null;
  // Other packages keep their existing rules for these specifiers (checked by the caller after this returns null).
  if (pkg !== HOST_PACKAGE) return null;
  if (file === null || pkgDir === null) return "this specifier is allowed only in named files of the daemon host";
  const rel = relative(pkgDir, file).split(sep).join("/");
  if (files !== undefined) return files.includes(rel) ? "ok" : `only ${files.join(", ")} may import this`;
  // A type test may import the real types to compile the port against them (type-only, never shipped).
  return /^src\/bindings\/[^/]+\.ts$/.test(rel) || /^test\/types\/[^/]+\.ts$/.test(rel) ? "ok" : "only src/bindings/*.ts may import this";
}

/**
 * Why a specifier is not allowed in `pkg`, or null when it is. The node:*
 * ban for contract packages (D2.4) applies to shipped sources under `src/`;
 * tests and test-support entry points (`test/`, `contract/`) may use node:*.
 * A call without a file is judged as `src/`.
 */
export function violation(pkg, spec, file = null, pkgDir = null) {
  const inSrc = file === null || pkgDir === null || relative(pkgDir, file).split(sep)[0] === "src";
  const testingOnly = daemonTestingVerdict(spec, inSrc);
  if (testingOnly !== null) return testingOnly;
  // A module (packages/module-*) is loaded only by the renderer's module table (apps/desktop/renderer/modules.ts, its own
  // rule); no package imports one, so nothing staged for Code OSS (which leaves module packages out) can depend on one.
  if (/^@axis\/module-/.test(spec)) return "no package imports a module: only the renderer's module table loads one";
  if (spec.startsWith("./") || spec.startsWith("../")) {
    if (file === null || pkgDir === null) return null;
    const target = resolve(dirname(file), spec);
    const rel = relative(pkgDir, target);
    // Shipped code stays inside src/: a src file importing test/, testing/ or contract/ could launder a minter through a
    // test-support module (those may import the minters), so the rule holds for every package.
    if (relative(pkgDir, file).split(sep)[0] === "src" && !(rel === "src" || rel.startsWith(`src${sep}`)) && !(rel === ".." || rel.startsWith(`..${sep}`) || resolve(rel) === rel)) {
      return "src/ may not import outside src/ (test/, testing/ or contract/)";
    }
    // The module that mints the discard token: inside the host's src/, only the public index may load it (a handler
    // or a service reaching it by a relative path could mint a token with no spent approval).
    // The public index re-exports the wiring that closes over it: nothing inside src/ may load the index (a barrel hop).
    if (pkg === HOST_PACKAGE && /^src[\\/]index(\.[cm]?[jt]s)?$/.test(rel)) {
      const from = relative(pkgDir, file).split(sep).join("/");
      if (from.startsWith("src/")) return "nothing inside src/ may import the public index";
    }
    // The web host (docs/design/web-host-entry.md): only src/web/ may load src/web/, so no desktop entry can reach the listener.
    const fromSrc = relative(pkgDir, file).split(sep).join("/");
    if (fromSrc.startsWith("src/")) {
      const web = webHostEdgeRefusal(`${pkg}/${fromSrc.slice(4)}`, `${pkg}/${rel.split(sep).join("/").slice(4)}`);
      if (web !== null && rel.startsWith(`src${sep}`)) return web;
      const client = egressClientEdgeRefusal(`${pkg}/${fromSrc.slice(4)}`, `${pkg}/${rel.split(sep).join("/").slice(4).replace(/\.js$/, ".ts")}`);
      if (client !== null && rel.startsWith(`src${sep}`)) return client;
    }
    // The process entry reaches the composition root, so it is a composition point: nothing inside src/ may load it, only the overlay entry.
    if (pkg === HOST_PACKAGE && /^src[\\/]entry(\.[cm]?[jt]s)?$/.test(rel)) {
      const from = relative(pkgDir, file).split(sep).join("/");
      if (from.startsWith("src/")) return "nothing inside src/ may import the process entry src/entry.ts";
    }
    // The composition root loads both minters, so it is as privileged as the public index: only the index may load it.
    if (pkg === HOST_PACKAGE && /^src[\\/]compose(\.[cm]?[jt]s)?$/.test(rel)) {
      const from = relative(pkgDir, file).split(sep).join("/");
      if (from.startsWith("src/") && !COMPOSE_IMPORTERS.has(from)) return "only src/index.ts and the process entry src/entry.ts may import the composition root";
    }
    // The providers binding holds the one egress point (the adapter's fetch): only the composition files that build or describe it load it.
    if (pkg === HOST_PACKAGE && /^src[\\/]bindings[\\/]providers(\.[cm]?[jt]s)?$/.test(rel)) {
      const from = relative(pkgDir, file).split(sep).join("/");
      if (from.startsWith("src/") && !PROVIDERS_IMPORTERS.has(from)) return "only src/compose.ts, src/host.ts and src/index.ts may import the providers binding";
    }
    if (pkg === HOST_PACKAGE && /^src[\\/]gate[\\/]worktrees-confirm(\.[cm]?[jt]s)?$/.test(rel)) {
      const from = relative(pkgDir, file).split(sep).join("/");
      if (from.startsWith("src/") && !COMPOSITION_FILES.has(from)) return "only src/index.ts and the composition root src/compose.ts may import the discard token minter";
    }
    if (pkg === HOST_PACKAGE && /^src[\\/]gate[\\/]run-trust(\.[cm]?[jt]s)?$/.test(rel)) {
      const from = relative(pkgDir, file).split(sep).join("/");
      if (from.startsWith("src/") && !COMPOSITION_FILES.has(from)) return "only src/index.ts and the composition root src/compose.ts may import the run trust minter";
    }
    { const gate = pkg === HOST_PACKAGE ? projectTrustVerdict(rel.split(sep).join("/"), relative(pkgDir, file).split(sep).join("/")) : null; if (gate !== null) return gate; }
    return rel === ".." || rel.startsWith(`..${sep}`) || resolve(rel) === rel
      ? "relative import leaves the package directory"
      : null;
  }
  if (MODULE_PACKAGE.test(pkg)) {
    // A module (OS-7): @axis/shell-sdk, @axis/ui, @axis/ui-editor, react and @axis/protocol (as types:
    // scripts/lint/module-rules.mjs) only; never shell-core, another module, react-dom, zod, electron or node:* in what it ships.
    if (MODULE_IMPORTS.includes(spec) || TYPE_ONLY_IMPORTS.includes(spec)) return null;
    if (spec.startsWith("node:") && !inSrc) return null;
    return "a module imports only @axis/shell-sdk, @axis/ui, @axis/ui-editor, react, @axis/protocol types and its own files";
  }
  if (spec === "zod" || spec.startsWith("zod/")) return null;
  const host = hostViolation(pkg, spec, file, pkgDir);
  if (host === "ok") return null;
  if (host !== null) return host;
  if (spec === "@axis/worktrees/daemon-confirm" && pkg !== HOST_PACKAGE) {
    return "this subpath may only be imported by the daemon host gate adapter";
  }
  if (spec.startsWith("@axis/journal/")) {
    const allowed = JOURNAL_SUBPATHS.get(spec);
    if (allowed === undefined) return "deep imports into @axis/journal are not allowed";
    return allowed.has(pkg) ? null : "this subpath may only be imported by the daemon integration code";
  }
  if (spec.startsWith("@axis/runs/")) {
    const allowed = RUNS_SUBPATHS.get(spec);
    if (allowed === undefined) return "deep imports into @axis/runs are not allowed";
    return allowed.has(pkg) ? null : "this subpath may only be imported by the daemon integration code";
  }
  if (spec.startsWith("@axis/") && RENDERER_PACKAGES.has(pkg)) {
    const target = spec.slice("@axis/".length).split("/")[0];
    return target === "protocol" || RENDERER_PACKAGES.has(target) ? null : "a renderer package imports only @axis/protocol and the other renderer packages";
  }
  if (spec.startsWith("@axis/")) return null;
  if (spec.startsWith("node:")) {
    if (NO_NODE.has(pkg) && inSrc) return "node:* is not allowed in this package";
    const only = LOADER_BUILTINS.get(spec.replace(/\/.*$/, ""));
    if (only !== undefined && !only.has(pkg) && inSrc) return "this built-in loads or runs code without a module specifier";
    const staged = file === null || pkgDir === null ? null : `${pkg}/${relative(pkgDir, file).split(sep).join("/").slice(4)}`;
    return inSrc ? (listenerBuiltinRefusal(spec, staged) ?? egressBuiltinRefusal(spec, staged)) : null;
  }
  return "only relative, zod, @axis/* and node:* imports are allowed";
}

/** Directories never scanned: build output and installed dependencies. */
export const SKIP_DIRS = new Set(["dist", "node_modules"]);

/**
 * Every script file in a package (.js, .mjs, .cjs, .ts, .mts, .cts, .tsx, .jsx; not declaration files), not only `src/`: `contract/` is a
 * published entry point other packages import, and `test/` runs in CI (N9).
 */
export function* sourceFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!SKIP_DIRS.has(name)) yield* sourceFiles(p);
      continue;
    }
    if (isScriptFile(p)) yield p;
  }
}
