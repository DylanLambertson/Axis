// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The app's module table (OS-7; shell-modules.md section 5): the only place that knows the modules. Each row is a static
// import of a module's manifest subpath (`@axis/module-<name>/manifest`, data only) and a literal loader
// `() => import("@axis/module-<name>")`; nothing else may live here (test/packages/module-boundary.test.mjs). Empty until
// the first module lands.
import type { ModuleEntry } from "@axis/shell-sdk";

export const MODULES: readonly ModuleEntry[] = Object.freeze([]);
