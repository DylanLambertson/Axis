// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// What a package's package.json may declare (ADR 0005 D2; OS-14a for modules). Every package may depend on zod and
// @axis/* only. A module package (listed in MODULE_PACKAGES, nothing else) may also name `react`, and only as a peer
// dependency pinned to exactly the version apps/desktop pins: the app provides the one React the renderer runs, and a
// module never brings its own. No module may name any other peer, and no package names react as a dependency of any kind.
import { MODULE_PACKAGES } from "./renderer-packages.mjs";

const FIELDS = Object.freeze(["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]);

/**
 * The problems with one package's manifest, as `field.name` strings (empty when it is clean).
 * @param {string} pkg the directory name under packages/
 * @param {Record<string, unknown>} json the parsed package.json
 * @param {string} reactPin apps/desktop's exact react version
 */
export function manifestProblems(pkg, json, reactPin, modules = MODULE_PACKAGES) {
  const problems = [];
  const isModule = modules.has(pkg);
  for (const field of FIELDS) {
    const deps = json[field] ?? {};
    for (const [name, version] of Object.entries(deps)) {
      if (field === "peerDependencies" && isModule) {
        if (name !== "react") problems.push(`${field}.${name}: a module's only peer is react`);
        else if (version !== reactPin) problems.push(`${field}.${name}: must be exactly ${reactPin}, the app's pin`);
        continue;
      }
      // No package depends on a module (only the renderer's module table loads one; staging leaves modules out).
      if (name.startsWith("@axis/module-")) {
        problems.push(`${field}.${name}: no package depends on a module`);
        continue;
      }
      if (field === "devDependencies") continue; // build tools live at the root; a package's own dev entries are not shipped
      if (name !== "zod" && !name.startsWith("@axis/")) problems.push(`${field}.${name}`);
    }
  }
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    if (json[field]?.react !== undefined && !problems.includes(`${field}.react`)) problems.push(`${field}.react`);
  }
  return problems;
}

/** The react entries a lockfile holds: one, the root's, or the app runs two Reacts. */
export const reactEntries = (lock) => Object.keys(lock.packages ?? {}).filter((k) => /(^|\/)node_modules\/react$/.test(k));
