// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-20 part 2, the module pins of shell-modules.md section 11, on the TypeScript syntax tree:
// - module imports: a module package's files import only @axis/shell-sdk, @axis/ui, @axis/ui-editor, react, @axis/protocol as
//   types and their own files (its tests also node:*); never @axis/shell-core, another module, react-dom, the preload, electron
//   or anything else;
// - the manifest file: a type-only import of @axis/shell-sdk and one `export const manifest` of plain data, nothing else, so
//   its import graph cannot pull the module's code into the initial chunk and the manifest can be read without running code;
// - daemon pairs: every `.request` in a module is called with two literals, and the pairs equal the manifest's
//   `requires.contracts` (module-typed.mjs holds the same line on the type checker, where a key in a const or a template is
//   visible and the context is held to two exact types);
// - the module table (apps/desktop/renderer/modules.ts): literal `import("@axis/module-<name>")` loaders and static
//   imports of each module's manifest subpath, nothing else;
// - the bundle: no static import edge from the renderer entry reaches a module's files (esbuild's metafile).
// A file that does not parse fails every scan. Limits: like the other renderer rules these are syntax checks over
// first-party code, not protection against same-realm code (RR-112).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript6";
import { collector, keyOf, literal, parse, unwrap } from "./renderer-ast.mjs";

export const MODULE_PACKAGE = /^module-[a-z][a-z0-9-]{0,30}$/;
/**
 * What a module may import, exactly: the module SDK, the UI packages and `react` (a module's views are React components).
 * Not `react-dom` or any other package. The JSX transform (`jsx: react-jsx`) also emits imports of `react/jsx-runtime` in a
 * module's compiled output, which the bundler resolves; no source names it, so it is not on this list.
 */
export const MODULE_IMPORTS = Object.freeze(["@axis/shell-sdk", "@axis/ui", "@axis/ui-editor", "react"]);
export const TYPE_ONLY_IMPORTS = Object.freeze(["@axis/protocol"]);
export const MODULE_TABLE = "apps/desktop/renderer/modules.ts";

/** Every module specifier a file names, with whether it is erased (type only); non-literal forms are flagged. */
function specifiers(sf, flag) {
  const out = [];
  const visit = (n) => {
    if (ts.isImportDeclaration(n)) {
      out.push({ n, spec: literal(n.moduleSpecifier), typeOnly: n.importClause?.isTypeOnly === true, dynamic: false });
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier !== undefined) {
      out.push({ n, spec: literal(n.moduleSpecifier), typeOnly: n.isTypeOnly, dynamic: false });
    } else if (ts.isImportEqualsDeclaration(n)) {
      if (ts.isExternalModuleReference(n.moduleReference)) out.push({ n, spec: literal(n.moduleReference.expression), typeOnly: n.isTypeOnly, dynamic: false });
    } else if (ts.isImportTypeNode(n)) {
      const arg = ts.isLiteralTypeNode(n.argument) ? literal(n.argument.literal) : undefined;
      out.push({ n, spec: arg, typeOnly: true, dynamic: false });
    } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = literal(n.arguments[0]);
      if (spec === undefined || n.arguments.length !== 1) flag(n, "import() with a computed specifier");
      out.push({ n, spec, typeOnly: false, dynamic: true });
    } else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require") {
      flag(n, "require()");
    } else if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) {
      flag(n, "import.meta");
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out.filter((s) => s.spec !== undefined);
}

/**
 * The module import rule for `file` (repo-relative) of the module package at `pkgRoot` (`packages/module-<name>`). A
 * relative import must resolve inside the package; a `src/` file's must stay in `src/`.
 */
export function scanModuleImports(file, text, pkgRoot) {
  const { sf, errors } = parse(file, text);
  const { out, flag } = collector(file, sf);
  out.push(...errors);
  const inSrc = file.startsWith(`${pkgRoot}/src/`);
  // A JSX pragma makes the bundler import a runtime no specifier shows; a triple-slash reference pulls in other types.
  if (/@jsx(ImportSource|Runtime|Frag)?\b/.test(text)) out.push(`${file}: a JSX pragma (the build's own JSX settings only)`);
  if (/^\s*\/\/\/\s*<(reference|amd-module|amd-dependency)\b/m.test(text)) out.push(`${file}: a triple-slash directive`);
  // Loaders and reflection a module never needs: any use of these names (an alias, `module.require`, `require.resolve`,
  // `Reflect.apply(Reflect.get(ctx, "daemon"), ...)`) could load code or reach the daemon past the specifier and pair rules.
  const visit = (n) => {
    const named = ts.isIdentifier(n) ? n.text : ts.isPropertyAccessExpression(n) ? n.name.text : undefined;
    if (ts.isIdentifier(n) && ["require", "eval", "Function", "Reflect"].includes(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) flag(n, `${n.text} used in a module`);
    else if (ts.isPropertyAccessExpression(n) && named === "require") flag(n, "a require member used in a module");
    ts.forEachChild(n, visit);
  };
  visit(sf);
  for (const { n, spec, typeOnly } of specifiers(sf, flag)) {
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const target = posix.normalize(posix.join(posix.dirname(file), spec));
      const home = inSrc ? `${pkgRoot}/src/` : `${pkgRoot}/`;
      if (!target.startsWith(home)) flag(n, `${spec} leaves the module's own files`);
    } else if (MODULE_IMPORTS.includes(spec) || (!inSrc && spec.startsWith("node:"))) {
      continue;
    } else if (TYPE_ONLY_IMPORTS.includes(spec)) {
      if (!typeOnly) flag(n, `${spec} only as types (import type)`);
    } else {
      flag(n, `${spec} is not a module import (shell-sdk, ui, ui-editor, protocol types and the module's own files only)`);
    }
  }
  return out;
}

/** A plain data literal's value: objects of named properties, arrays without holes or spreads, strings, numbers, booleans. */
function data(n, flag) {
  const e = unwrap(n);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(e)) {
    return e.elements.map((x) => (ts.isSpreadElement(x) || ts.isOmittedExpression(x) ? flag(x, "a spread or hole in the manifest") : data(x, flag)));
  }
  if (ts.isObjectLiteralExpression(e)) {
    const o = {};
    for (const p of e.properties) {
      const key = ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
      if (key === undefined || key === "__proto__" || Object.hasOwn(o, key)) {
        flag(p, "a manifest property that is not a plain named value");
        continue;
      }
      o[key] = data(p.initializer, flag);
    }
    return o;
  }
  flag(e, "a manifest value that is not plain data");
  return undefined;
}

/** The manifest file: `import type` from @axis/shell-sdk and one `export const manifest = <data>`; its data, or violations. */
export function scanManifestFile(file, text) {
  const { sf, errors } = parse(file, text);
  const { out, flag } = collector(file, sf);
  out.push(...errors);
  let manifest;
  let exports = 0;
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s) && s.importClause?.isTypeOnly === true && literal(s.moduleSpecifier) === "@axis/shell-sdk") continue;
    const decl = ts.isVariableStatement(s) && s.declarationList.declarations.length === 1 ? s.declarationList.declarations[0] : undefined;
    const exported = s.modifiers?.length === 1 && s.modifiers[0].kind === ts.SyntaxKind.ExportKeyword;
    if (decl !== undefined && exported && (s.declarationList.flags & ts.NodeFlags.Const) !== 0 && ts.isIdentifier(decl.name) && decl.name.text === "manifest" && decl.initializer !== undefined) {
      exports++;
      manifest = data(decl.initializer, flag);
      continue;
    }
    flag(s, "a manifest file holds a type-only @axis/shell-sdk import and `export const manifest` only");
  }
  for (const { n } of specifiers(sf, () => {})) if (!(ts.isImportDeclaration(n) && n.importClause?.isTypeOnly === true && literal(n.moduleSpecifier) === "@axis/shell-sdk")) flag(n, "a manifest file imports nothing but @axis/shell-sdk types");
  if (exports !== 1) out.push(`${file}: one \`export const manifest\` expected, found ${exports}`);
  return { violations: out, manifest };
}

/** The daemon pairs a module's file sends: every `.request` called with two literals; any other use is a violation. */
export function scanModuleDaemonPairs(file, text) {
  const { sf, errors } = parse(file, text);
  const { out, flag } = collector(file, sf);
  out.push(...errors);
  const pairs = new Set();
  const visit = (n) => {
    if (ts.isBindingElement(n) && ["request", "daemon"].includes((n.propertyName ?? n.name).getText?.(sf))) flag(n, `${(n.propertyName ?? n.name).getText(sf)} destructured`);
    // `daemon` is used in one form only, `<x>.daemon.request(...)`: an alias, a bracket, Reflect or Object.values would
    // send a pair this rule cannot see.
    const daemonUse = keyOf(n)?.name === "daemon" || (ts.isIdentifier(n) && n.text === "daemon" && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !ts.isBindingElement(n.parent));
    if (daemonUse) {
      const up = n.parent;
      const ok = !ts.isElementAccessExpression(n) && ts.isPropertyAccessExpression(up) && up.expression === n && up.name.text === "request" && ts.isCallExpression(up.parent) && up.parent.expression === up;
      if (!ok) flag(n, "daemon used other than as daemon.request(...)");
    }
    const key = keyOf(n);
    const onDaemon = ts.isElementAccessExpression(n) && (() => { const r = unwrap(n.expression); return (ts.isIdentifier(r) && r.text === "daemon") || keyOf(r)?.name === "daemon"; })();
    if (key?.name === "request" || (key?.computed === true && onDaemon)) {
      const p = n.parent;
      const called = ts.isCallExpression(p) && p.expression === n;
      if (ts.isElementAccessExpression(n)) flag(n, "a bracket member access (request is called by name only)");
      else if (!called) flag(n, "request used as a value");
      else {
        const [c, m] = [literal(p.arguments[0]), literal(p.arguments[1])];
        if (c === undefined || m === undefined) flag(p, "request with a computed contract or method");
        else pairs.add(`${c} ${m}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { violations: out, pairs };
}

/** The pairs a manifest's `requires.contracts` names. */
export function manifestPairs(manifest) {
  const contracts = manifest?.requires?.contracts ?? {};
  return new Set(Object.entries(contracts).flatMap(([c, methods]) => (Array.isArray(methods) ? methods.map((m) => `${c} ${m}`) : [])));
}

/**
 * The module table: `import type` from @axis/shell-sdk, `import { manifest as <id> } from "@axis/module-<name>/manifest"`, and
 * `export const MODULES ... = Object.freeze([...])` whose rows are `{ manifest: <id>, load: () => import("@axis/module-<name>") }`
 * with the same name, each module once. Returns the module names in order.
 */
export function scanModuleTable(file, text) {
  const { sf, errors } = parse(file, text);
  const { out, flag } = collector(file, sf);
  out.push(...errors);
  const manifests = new Map(); // local name -> package
  const rows = [];
  let tables = 0;
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s)) {
      const spec = literal(s.moduleSpecifier);
      if (s.importClause?.isTypeOnly === true && spec === "@axis/shell-sdk") continue;
      const named = s.importClause?.namedBindings;
      const m = /^@axis\/(module-[a-z][a-z0-9-]{0,30})\/manifest$/.exec(spec ?? "");
      if (m !== null && s.importClause?.name === undefined && s.importClause?.isTypeOnly !== true && named !== undefined && ts.isNamedImports(named) && named.elements.length === 1 && !named.elements[0].isTypeOnly && (named.elements[0].propertyName ?? named.elements[0].name).text === "manifest") {
        manifests.set(named.elements[0].name.text, m[1]);
        continue;
      }
      flag(s, "the module table imports only @axis/shell-sdk types and each module's manifest subpath");
      continue;
    }
    const decl = ts.isVariableStatement(s) && s.declarationList.declarations.length === 1 ? s.declarationList.declarations[0] : undefined;
    const init = decl?.initializer === undefined ? undefined : unwrap(decl.initializer);
    const frozen = init !== undefined && ts.isCallExpression(init) && init.arguments.length === 1 && ts.isPropertyAccessExpression(init.expression) && ts.isIdentifier(init.expression.expression) && init.expression.expression.text === "Object" && init.expression.name.text === "freeze" ? unwrap(init.arguments[0]) : undefined;
    const exportedConst = ts.isVariableStatement(s) && s.modifiers?.length === 1 && s.modifiers[0].kind === ts.SyntaxKind.ExportKeyword && (s.declarationList.flags & ts.NodeFlags.Const) !== 0;
    if (exportedConst && decl !== undefined && ts.isIdentifier(decl.name) && decl.name.text === "MODULES" && frozen !== undefined && ts.isArrayLiteralExpression(frozen)) {
      tables++;
      for (const row of frozen.elements) rows.push(row);
      continue;
    }
    flag(s, "the module table holds its imports and `MODULES` only");
  }
  if (tables !== 1) out.push(`${file}: one \`export const MODULES = Object.freeze([...])\` expected, found ${tables}`);
  const names = [];
  const used = new Set();
  for (const row of rows) {
    const props = ts.isObjectLiteralExpression(row) ? row.properties : undefined;
    const get = (k) => props?.find((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === k);
    const mf = get("manifest");
    const ld = get("load");
    const local = mf !== undefined && ts.isIdentifier(mf.initializer) ? mf.initializer.text : undefined;
    const pkg = local === undefined ? undefined : manifests.get(local);
    const fn = ld === undefined ? undefined : ld.initializer;
    const body = fn !== undefined && ts.isArrowFunction(fn) && fn.parameters.length === 0 ? unwrap(fn.body) : undefined;
    const target = body !== undefined && ts.isCallExpression(body) && body.expression.kind === ts.SyntaxKind.ImportKeyword && body.arguments.length === 1 ? literal(body.arguments[0]) : undefined;
    if (props === undefined || props.length !== 2 || pkg === undefined || target !== `@axis/${pkg}` || used.has(pkg)) {
      flag(row, "a module row is { manifest: <its manifest import>, load: () => import(\"@axis/module-<name>\") }, each module once");
      continue;
    }
    used.add(pkg);
    names.push(pkg);
  }
  for (const [local, pkg] of manifests) if (!used.has(pkg)) out.push(`${file}: the manifest import ${local} is not used by a row`);
  return { violations: out, modules: names };
}

/** A module's manifest file: the one module file the table imports statically. */
export const isManifestInput = (p) => /(^|\/)packages\/module-[^/]+\/(dist\/)?src\/manifest\.(ts|js)$/.test(p);

/**
 * The bundle check over an esbuild metafile: the inputs a static edge from an entry reaches that `isModule` says belong to a
 * module (an eager edge), and the inputs other than `table` with a dynamic edge into a module. A manifest file may be
 * reached statically (the table imports it) as long as it imports nothing itself (its graph is data only).
 */
export function moduleEdges(metafile, isModule, table, isManifest = isManifestInput) {
  const inputs = metafile.inputs;
  // With code splitting a dynamically imported file is an output's entry point too; only the real entries start the walk.
  const lazy = new Set(Object.values(inputs).flatMap((input) => input.imports.filter((i) => i.kind === "dynamic-import").map((i) => i.path)));
  const entries = Object.values(metafile.outputs).map((o) => o.entryPoint).filter((e) => e !== undefined && !lazy.has(e));
  const eager = new Set();
  const seen = new Set();
  const stack = [...entries];
  const dynamicFrom = new Set();
  for (const [from, input] of Object.entries(inputs)) for (const i of input.imports) if (i.kind === "dynamic-import" && isModule(i.path) && from !== table) dynamicFrom.add(from);
  // An eager edge into a manifest from anywhere but the table is still a module reached outside it.
  for (const [from, input] of Object.entries(inputs)) for (const i of input.imports) if (i.kind !== "dynamic-import" && isManifest(i.path) && from !== table && !isModule(from)) dynamicFrom.add(from);
  while (stack.length > 0) {
    const at = stack.pop();
    if (seen.has(at)) continue;
    seen.add(at);
    if (isModule(at) && !(isManifest(at) && (inputs[at]?.imports ?? []).length === 0)) eager.add(at);
    for (const i of inputs[at]?.imports ?? []) if (i.kind !== "dynamic-import" && i.external !== true) stack.push(i.path);
  }
  return { eager: [...eager].sort(), dynamicFrom: [...dynamicFrom].sort(), reached: seen.size };
}

/**
 * Every module pin over one module package `packages/<pkg>` under `base`: the import rule on all its script files, the
 * manifest file `src/manifest.ts` (data only, read by `readManifest`), and the daemon pairs of its `src/` equal to the
 * manifest's. Returns the violations.
 */
/** A module package's tsconfig: its top-level keys, the only compiler options it sets, with their values, and its files. */
const TSCONFIG_KEYS = new Set(["extends", "compilerOptions", "include", "references"]);
const TSCONFIG_FILES = Object.freeze({ include: ["src", "test"], references: [{ path: "../shell-sdk" }] });
const TSCONFIG_OPTIONS = Object.freeze({ rootDir: ".", outDir: "dist", lib: ["ES2023", "DOM", "DOM.Iterable"], jsx: "react-jsx" });

export function checkModulePackage(base, pkg, readManifest) {
  const root = `packages/${pkg}`;
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(join(base, dir))) {
      const rel = `${dir}/${name}`;
      if (name === "dist" || name === "node_modules") continue;
      if (statSync(join(base, rel)).isDirectory()) walk(rel);
      else if (/\.(c|m)?(j|t)sx?$/.test(name) && !name.endsWith(".d.ts")) files.push(rel);
    }
  };
  walk(root);
  const out = [];
  if (!MODULE_PACKAGE.test(pkg)) out.push(`${root}: a module package is named module-<name>`);
  for (const f of files) {
    if (!/\.tsx?$/.test(f)) out.push(`${f}: a module's sources are .ts or .tsx`);
    else out.push(...scanModuleImports(f, readFileSync(join(base, f), "utf8"), root));
  }
  // The package exposes its entry and its manifest only, the manifest subpath naming the manifest file.
  let pkgJson;
  try {
    pkgJson = JSON.parse(readFileSync(join(base, root, "package.json"), "utf8"));
  } catch {
    out.push(`${root}/package.json: missing or not JSON`);
  }
  if (pkgJson !== undefined) {
    const exp = pkgJson.exports;
    const target = (e) => (typeof e === "string" ? [e] : e !== null && typeof e === "object" ? Object.values(e).filter((v) => typeof v === "string") : []);
    if (exp === null || typeof exp !== "object" || JSON.stringify(Object.keys(exp)) !== JSON.stringify([".", "./manifest"])) out.push(`${root}/package.json: exports are exactly "." and "./manifest"`);
    else if (target(exp["./manifest"]).length === 0 || !target(exp["./manifest"]).every((t) => /^\.\/(dist\/)?src\/manifest\.(js|d\.ts|ts)$/.test(t))) out.push(`${root}/package.json: "./manifest" names the manifest file only`);
    for (const field of ["main", "module", "browser", "imports"]) if (Object.hasOwn(pkgJson, field)) out.push(`${root}/package.json: no ${field}`);
  }
  // The package's tsconfig: the build (tsc -b, then the bundler, which reads paths and baseUrl) takes it, so it extends the
  // repository's base and sets the build's own values only (module-typed.mjs checks the parsed chain the same way).
  let cfg;
  try {
    const r = ts.parseConfigFileTextToJson("tsconfig.json", readFileSync(join(base, root, "tsconfig.json"), "utf8"));
    cfg = r.error === undefined && r.config !== null && typeof r.config === "object" ? r.config : undefined;
  } catch {
    cfg = undefined;
  }
  if (cfg === undefined) out.push(`${root}/tsconfig.json: missing or not JSON`);
  else {
    for (const k of Object.keys(cfg)) if (!TSCONFIG_KEYS.has(k)) out.push(`${root}/tsconfig.json: no ${k}`);
    if (cfg.extends !== "../../tsconfig.base.json") out.push(`${root}/tsconfig.json: extends ../../tsconfig.base.json`);
    for (const [k, v] of Object.entries(TSCONFIG_FILES)) if (JSON.stringify(cfg[k]) !== JSON.stringify(v)) out.push(`${root}/tsconfig.json: ${k} is ${JSON.stringify(v)}`);
    for (const [k, v] of Object.entries(cfg.compilerOptions ?? {})) if (!Object.hasOwn(TSCONFIG_OPTIONS, k) || JSON.stringify(TSCONFIG_OPTIONS[k]) !== JSON.stringify(v)) out.push(`${root}/tsconfig.json: compilerOptions.${k} is not the build's`);
  }
  const manifestFile = `${root}/src/manifest.ts`;
  if (!files.includes(manifestFile)) return [...out, `${manifestFile}: missing`];
  const m = scanManifestFile(manifestFile, readFileSync(join(base, manifestFile), "utf8"));
  out.push(...m.violations);
  const read = readManifest(m.manifest);
  if (!read.ok) out.push(`${manifestFile}: the manifest is refused (${read.code})`);
  else if (read.manifest.id !== `axis.${pkg.slice("module-".length)}`) out.push(`${manifestFile}: the id of ${pkg} is axis.${pkg.slice("module-".length)}`);
  const pairs = new Set();
  for (const f of files.filter((x) => x.startsWith(`${root}/src/`) && x !== manifestFile && /\.tsx?$/.test(x))) {
    const r = scanModuleDaemonPairs(f, readFileSync(join(base, f), "utf8"));
    out.push(...r.violations);
    r.pairs.forEach((p) => pairs.add(p));
  }
  const declared = manifestPairs(m.manifest);
  const missing = [...declared].filter((p) => !pairs.has(p));
  const extra = [...pairs].filter((p) => !declared.has(p));
  if (missing.length > 0 || extra.length > 0) out.push(`${root}: the source's daemon pairs differ from the manifest's (not sent: ${missing.sort().join(", ") || "none"}; not declared: ${extra.sort().join(", ") || "none"})`);
  return out;
}

/** The `packages/module-*` directories under `packagesDir` that `listed` (MODULE_PACKAGES) leaves out, and listed names with no directory. */
export function modulePackageDrift(packagesDir, listed) {
  const onDisk = readdirSync(packagesDir).filter((n) => n.startsWith("module-") && statSync(join(packagesDir, n)).isDirectory());
  return { unlisted: onDisk.filter((n) => !listed.has(n)).sort(), missing: [...listed].filter((n) => !onDisk.includes(n)).sort() };
}
