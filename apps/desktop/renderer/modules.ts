// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The app's module table (OS-7; shell-modules.md section 5): the only place that knows the modules. Each row is a static
// import of a module's manifest subpath (`@axis/module-<name>/manifest`, data only) and a literal loader
// `() => import("@axis/module-<name>")`; nothing else may live here (test/packages/module-boundary.test.mjs). The first
// module is the read-only file manager (OS-14a).
import type { ModuleEntry } from "@axis/shell-sdk";
import { manifest as files } from "@axis/module-files/manifest";

export const MODULES: readonly ModuleEntry[] = Object.freeze([{ manifest: files, load: () => import("@axis/module-files") }]);
