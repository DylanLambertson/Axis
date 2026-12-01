// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's compiler options (module-typed.mjs). The scan never takes the package's options: it type-checks a
// module with its OWN complete set (FIXED), so no option, including one nobody thought of (a JSX factory, a plugin, a
// resolution mode), can make the program the rule types differ from the one the module runs as. The package's tsconfig
// gives the rule nothing but its existence and its parse: every option it sets (through `extends` too) must be one the
// repository's build sets today, with that value (PACKAGE_ALLOWED), and its top level holds only the keys a package needs.
// Anything else is a violation, `module tsconfig sets <option>`.
import ts from "typescript6";

/** The scan's options: the shared base's checking flags, the module's lib and JSX, fixed resolution, no global types. */
export function fixedOptions(sdkIndex) {
  return {
    target: ts.ScriptTarget.ES2023,
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    noImplicitAny: true,
    strictNullChecks: true,
    strictFunctionTypes: true,
    strictBindCallApply: true,
    strictPropertyInitialization: true,
    useUnknownInCatchVariables: true,
    noImplicitThis: true,
    alwaysStrict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noImplicitOverride: true,
    noFallthroughCasesInSwitch: true,
    noImplicitReturns: true,
    verbatimModuleSyntax: true,
    isolatedModules: true,
    forceConsistentCasingInFileNames: true,
    noUnusedLocals: true,
    skipLibCheck: true,
    types: [],
    paths: { "@axis/shell-sdk": [sdkIndex] },
  };
}

/** The options a module package's tsconfig may set, each with the one value it may have (a function for a path). */
const SAME = (want) => (v) => JSON.stringify(v) === JSON.stringify(want);
export const PACKAGE_ALLOWED = Object.freeze({
  target: SAME(ts.ScriptTarget.ES2023),
  lib: SAME(["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"]),
  module: SAME(ts.ModuleKind.NodeNext),
  moduleResolution: SAME(ts.ModuleResolutionKind.NodeNext),
  jsx: SAME(ts.JsxEmit.ReactJSX),
  strict: SAME(true),
  noUncheckedIndexedAccess: SAME(true),
  exactOptionalPropertyTypes: SAME(true),
  noImplicitOverride: SAME(true),
  noFallthroughCasesInSwitch: SAME(true),
  noImplicitReturns: SAME(true),
  verbatimModuleSyntax: SAME(true),
  isolatedModules: SAME(true),
  forceConsistentCasingInFileNames: SAME(true),
  noUnusedLocals: SAME(true),
  skipLibCheck: SAME(true),
  declaration: SAME(true),
  composite: SAME(true),
  sourceMap: SAME(true),
  types: SAME(["node"]),
  // The build's own folders (the scan emits nothing): the package's folder and its dist.
  rootDir: (v, dir) => v === dir,
  outDir: (v, dir) => v === `${dir}/dist`,
});
/** TypeScript's own bookkeeping in parsed options, not set by the package. */
const INTERNAL = new Set(["configFilePath", "pathsBasePath"]);
/** The one tsconfig a module package's extends: the repository's base. */
export const BASE = "../../tsconfig.base.json";
/** The top-level keys a module package's tsconfig may have, and the exact values of the two that name files. */
const TOP = new Set(["extends", "compilerOptions", "include", "references"]);
export const INCLUDE = ["src", "test"];
export const REFERENCES = [{ path: "../shell-sdk" }];

/** The violations of a package's parsed tsconfig (`dir`: the package folder, `/`-separated). */
export function packageOptionViolations(parsed, dir, at) {
  const out = [];
  for (const k of Object.keys(parsed?.raw ?? {})) if (!TOP.has(k)) out.push(`${at}: module tsconfig sets ${k}`);
  // Its options come from the repository's base and nowhere else (the build reads the chain too).
  if (parsed?.raw !== undefined && parsed.raw.extends !== BASE) out.push(`${at}: module tsconfig extends ${BASE} only`);
  if (parsed?.raw !== undefined && JSON.stringify(parsed.raw.include) !== JSON.stringify(INCLUDE)) out.push(`${at}: module tsconfig includes ${JSON.stringify(INCLUDE)} only`);
  if (parsed?.raw !== undefined && JSON.stringify(parsed.raw.references) !== JSON.stringify(REFERENCES)) out.push(`${at}: module tsconfig references the SDK only`);
  for (const [k, v] of Object.entries(parsed?.options ?? {})) {
    if (INTERNAL.has(k)) continue;
    const ok = Object.hasOwn(PACKAGE_ALLOWED, k) ? PACKAGE_ALLOWED[k] : undefined;
    if (ok === undefined || !ok(v, dir)) out.push(`${at}: module tsconfig sets ${k}`);
  }
  return out;
}
