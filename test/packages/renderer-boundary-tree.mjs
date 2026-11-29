// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer-side tree the boundary pins walk (renderer-boundary.test.mjs, renderer-boundary-evasions.test.mjs): every
// renderer package's src (from RENDERER_PACKAGES, shared with imports.test.mjs) and the app's renderer directory. The walk
// refuses to pass vacuously: a missing or empty root, too few files, or a file whose extension the pins do not read fails
// it, since esbuild bundles .js, .jsx, .mjs, .cjs, .mts and .cts too.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MODULE_PACKAGES, RENDERER_APP_DIRS, RENDERER_PACKAGES } from "./renderer-packages.mjs";

export const REPO = fileURLToPath(new URL("../../", import.meta.url));
export const ROOTS = Object.freeze([...[...RENDERER_PACKAGES, ...MODULE_PACKAGES].sort().map((p) => `packages/${p}/src`), ...RENDERER_APP_DIRS]);
export const CORE = "packages/shell-core/src/daemon/axisDaemonReconnect.ts";
export const DAEMON_LAYER = "packages/shell-core/src/daemon/";
/** The tree had 59 renderer-side files when this pin was written; fewer means a root moved or the walk broke. */
export const MIN_FILES = 50;
export const MUST_SCAN = Object.freeze(["packages/shell-core/src/daemon/axisDaemonApi.ts", CORE, "packages/shell-core/src/daemon/axisDaemonReplies.ts", "apps/desktop/renderer/App.tsx", "apps/desktop/renderer/components/StateScreen.tsx", "packages/ui/src/palette.ts"]);

/** Scanned: TypeScript sources. Read by no pin but allowed: declarations, styles and the app's page. Anything else fails. */
const SCANNED = /\.tsx?$/;
const UNSCANNED = /(\.d\.ts|\.css|\.html)$/;

/**
 * The sorted .ts and .tsx files under `roots` (relative to `base`). Throws when a root is missing or has no source, when
 * the walk finds fewer than `min`, or on a file of any other kind.
 */
export function collect(base, roots, min) {
  const out = [];
  for (const root of roots) {
    const before = out.length;
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        const rel = relative(base, p).split(sep).join("/");
        if (statSync(p).isDirectory()) walk(p);
        else if (UNSCANNED.test(name)) continue;
        else if (SCANNED.test(name)) out.push(rel);
        else throw new Error(`renderer boundary: ${rel} is a kind of file the pins do not read`);
      }
    };
    walk(join(base, root));
    if (out.length === before) throw new Error(`renderer boundary: ${root} has no source`);
  }
  if (out.length < min) throw new Error(`renderer boundary: scanned ${out.length} files under ${roots.join(", ")}, expected at least ${min}`);
  return out.sort();
}

export const FILES = collect(REPO, ROOTS, MIN_FILES);
export const read = (f) => readFileSync(join(REPO, f), "utf8");

/** A real file's source with `to` appended (`from` "") or with `from` replaced once; refuses a no-op. */
export function mutate(file, from, to) {
  const text = read(file);
  if (from === "") return `${text}\n${to}\n`;
  if (!text.includes(from)) throw new Error(`${file} no longer contains ${from}: update the mutant`);
  return text.replace(from, to);
}
