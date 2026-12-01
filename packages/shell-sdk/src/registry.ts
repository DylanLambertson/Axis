// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The module registry (shell-modules.md sections 3 and 4): the app's module table read once. Each entry's manifest becomes
// a snapshot or a refusal with its table index; an id the core reserves, one outside the app's first-party list, or one
// already registered is refused (the first keeps working); past the module limit the rest are refused. Contribution ids are namespaced by the module id, so a
// module cannot shadow a core command, route or setting, nor another module's.

import { CORE_IDS, type ModuleDiagnostic } from "./ids.js";
import { LIMITS, type ModuleManifest } from "./manifest.js";
import { readManifest } from "./reader.js";

/** One row of the app's module table (apps/desktop/renderer/modules.ts): a manifest and a literal loader. */
export interface ModuleEntry {
  readonly manifest: unknown;
  readonly load: () => Promise<unknown>;
}

export interface RegisteredModule {
  /** The row's index in the module table, the only thing a diagnostic names. */
  readonly index: number;
  readonly manifest: ModuleManifest;
  readonly load: () => Promise<unknown>;
}

export interface Registration {
  readonly modules: readonly RegisteredModule[];
  readonly refusals: readonly ModuleDiagnostic[];
}

/**
 * Reads the module table. The table itself is the app's own code; each manifest in it is read as untrusted data. With
 * `allowed`, the app's first-party module ids, any other id is refused (`id_not_allowed`): modules share the shell's page,
 * so only modules reviewed in the repository load (renderer-lockdown.md).
 */
export function registerModules(entries: readonly ModuleEntry[], allowed?: ReadonlySet<string>): Registration {
  const modules: RegisteredModule[] = [];
  const refusals: ModuleDiagnostic[] = [];
  entries.forEach((entry, index) => {
    if (index >= LIMITS.modules) {
      refusals.push({ code: "manifest_shape", index });
      return;
    }
    const load = entry.load;
    if (typeof load !== "function") {
      refusals.push({ code: "manifest_shape", index });
      return;
    }
    const read = readManifest(entry.manifest);
    if (!read.ok) {
      refusals.push({ code: read.code, index });
      return;
    }
    const { id } = read.manifest;
    if (CORE_IDS.includes(id)) {
      refusals.push({ code: "id_reserved", index });
      return;
    }
    if (allowed !== undefined && !allowed.has(id)) {
      refusals.push({ code: "id_not_allowed", index });
      return;
    }
    if (modules.some((m) => m.manifest.id === id)) {
      refusals.push({ code: "id_duplicate", index });
      return;
    }
    modules.push(Object.freeze({ index, manifest: read.manifest, load }));
  });
  return Object.freeze({ modules: Object.freeze(modules), refusals: Object.freeze(refusals) });
}

/** The full id of a contribution: `<moduleId>.<suffix>`. */
export const contributionId = (manifest: ModuleManifest, suffix: string): string => `${manifest.id}.${suffix}`;

/** The route path of a module route: `m/<name>/<suffix>`, `<name>` being the module id after `axis.`. */
export const routePath = (manifest: ModuleManifest, suffix: string): string => `m/${manifest.id.slice("axis.".length)}/${suffix}`;
