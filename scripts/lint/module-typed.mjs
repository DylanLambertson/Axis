// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The module daemon rule on the type checker: a TypeScript Program over each module package's src/ (not its tests, which
// may use fakes), in which the daemon is reachable only as `<x>.daemon.request(<literal>, <literal>, ...)`. The syntax rules
// of module-rules.mjs stay the first line. The rule allows the SMALLEST CAPABILITY (module-typed-exact.mjs): a value that
// holds the daemon is ModuleContext or Pick<ModuleContext, "daemon">, by symbol, in five places; any other place, and any
// declaration whose type holds the daemon by structure (module-typed-kinds.mjs), is refused. A JSX element that carries the
// context stays a returned value or a JSX child and is never read back (module-typed-react.mjs), a module writes to,
// aliases and reflects on only what it owns (module-typed-realm.mjs, a first line until the renderer freezes its intrinsics),
// and it names a closed list of globals and never holds the page's own values (module-typed-page.mjs).
//
// Fail closed, before any rule runs, the package is refused on: any diagnostic (config, options, global, syntactic,
// semantic); a ModuleContext in the SDK that is missing or has no daemon with a request; a source file missing from the
// Program; a declaration file (`.d.ts`, `.d.<ext>.ts`), a script that is not `.ts` or `.tsx`, a `node_modules` or `@types`
// directory or a symbolic link under src/; a package tsconfig that sets an option the repository's build does not set, or
// another value (module-typed-options.mjs). The scan never takes the package's options: it has its own complete set, and
// @axis/shell-sdk resolves to the SDK's own sources. It expects node_modules at its real path (a symbolic link to it makes
// React's declarations another path, and the rule then refuses the module's React calls: it fails closed).
//
// Besides the places, a module's src has no ambient declaration (`declare`, `declare global`, `declare module`, a
// namespace, `export =`, `import x =`), no written `any`, no `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`, no non-null `!`,
// no `arguments`, no dynamic import(), no triple-slash reference, no JSX pragma; a cast to a type that holds the daemon is refused, and a cast
// from unknown, any, `object`, `{}` or `Object` only targets a type with no call or construct signature and no `request` or
// `daemon` member anywhere; the entry's `activate` takes a context-like parameter. The run-time pair check in shell-sdk
// host.ts (`contract_not_allowed`) stays the backstop behind both rules.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript6";
import { typeKinds } from "./module-typed-kinds.mjs";
import { exactRule } from "./module-typed-exact.mjs";
import { fixedOptions, packageOptionViolations } from "./module-typed-options.mjs";
import { reactRule } from "./module-typed-react.mjs";
import { pageRule } from "./module-typed-page.mjs";
import { realmRule } from "./module-typed-realm.mjs";

const SDK_SRC = "packages/shell-sdk/src";
const DIRECTIVE = /@ts-(ignore|expect-error|nocheck)\b/;
/** A JSX pragma (`@jsx`, `@jsxFrag`, `@jsxImportSource`, `@jsxRuntime`, any case, any comment form): it would make JSX call a
 * function the rule never saw take the props. Any `@jsx` text is refused, strings included. */
const JSX_PRAGMA = /@jsx/gi;
const LIBS = new Map();
/** A declaration file: `x.d.ts`, or `x.d.<ext>.ts`, which TypeScript also reads as one (allowArbitraryExtensions). */
const isDeclarationName = (name) => /\.d\.ts$|\.d\.[^./\\]+\.ts$/.test(name);

/** The files under `packages/<pkg>/src` on disk, absolute; `.refused` lists the ones no rule may take (`.d.ts`, a `node_modules`
 * directory, a symbolic link: the checker would read another file than the one the module's build takes, or none). */
export function moduleSources(base, pkg) {
  const out = [];
  const refused = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) refused.push(p);
      else if (st.isDirectory()) {
        if (name === "node_modules" || name === "@types") refused.push(p);
        else walk(p);
      } else if (isDeclarationName(name) || (/\.[cm]?[jt]sx?$/.test(name) && !/\.tsx?$/.test(name))) refused.push(p);
      else if (/\.tsx?$/.test(name)) out.push(p);
    }
  };
  const src = join(base, "packages", pkg, "src");
  if (existsSync(src)) walk(src);
  return Object.assign(out, { refused });
}

/** The Program over `packages/<pkg>/src` (plus `overlay`: absolute path -> text, or null for a file the host cannot read). */
export function moduleProgram(base, pkg, overlay = new Map()) {
  const cfgErrors = [];
  const sys = { ...ts.sys, readFile: (f) => (overlay.has(f) ? (overlay.get(f) ?? undefined) : ts.sys.readFile(f)), fileExists: (f) => overlay.has(f) || ts.sys.fileExists(f) };
  const parsed = ts.getParsedCommandLineOfConfigFile(join(base, "packages", pkg, "tsconfig.json"), {}, { ...sys, onUnRecoverableConfigFileDiagnostic: (d) => cfgErrors.push(d) });
  // The package's options are never taken (module-typed-options.mjs): the scan's own set, the package's checked apart.
  const options = fixedOptions(join(base, SDK_SRC, "index.ts"));
  const host = ts.createCompilerHost(options, true);
  const getSourceFile = host.getSourceFile.bind(host);
  const libDir = join(base, "node_modules") + sep;
  // The repository's installed declarations (TypeScript's libs, @types) do not change between runs: parsed once per process.
  const parsedOnce = (f, lang, ...rest) => {
    if (!f.startsWith(libDir)) return getSourceFile(f, lang, ...rest);
    const key = `${typeof lang === "object" ? JSON.stringify(lang) : lang}:${f}`;
    if (!LIBS.has(key)) LIBS.set(key, getSourceFile(f, lang, ...rest));
    return LIBS.get(key);
  };
  host.getSourceFile = (f, lang, ...rest) => (!overlay.has(f) ? parsedOnce(f, lang, ...rest) : overlay.get(f) === null ? undefined : ts.createSourceFile(f, overlay.get(f), lang, true));
  host.readFile = sys.readFile;
  host.fileExists = sys.fileExists;
  const srcDir = join(base, "packages", pkg, "src") + sep;
  const disk = moduleSources(base, pkg);
  const extra = [...overlay.keys()].filter((f) => f.startsWith(srcDir));
  const bad = (f) => isDeclarationName(f) || /\.(c|m)?js$|\.jsx$|\.[cm]ts$/.test(f) || f.slice(srcDir.length).split(sep).some((x) => x === "node_modules" || x === "@types");
  const roots = [...new Set([...disk, ...extra.filter((f) => /\.tsx?$/.test(f) && !bad(f))])].sort();
  const refused = [...disk.refused, ...extra.filter(bad)];
  const program = ts.createProgram({ rootNames: roots, options, host });
  const optionErrors = packageOptionViolations(parsed, join(base, "packages", pkg).split(sep).join("/"), `packages/${pkg}/tsconfig.json`);
  return { program, roots, refused, srcDir, cfgErrors: [...cfgErrors, ...(parsed?.errors ?? [])], optionErrors };
}

/** The type rules over one module package; returns its violations (`<repo path>:<line>: <what>`). */
export function checkModuleTyped(base, pkg, overlay = new Map()) {
  const { program, roots, refused, srcDir, cfgErrors, optionErrors } = moduleProgram(base, pkg, overlay);
  const checker = program.getTypeChecker();
  const rel = (f) => relative(base, f).split(sep).join("/");
  const out = [...optionErrors, ...refused.map((f) => `${rel(f)}: a declaration file, a script that is not .ts or .tsx, a node_modules or @types directory, or a symbolic link in a module's src`)];
  const say = (d) => {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
    out.push(d.file === undefined ? `${pkg}: diagnostic TS${d.code}: ${msg}` : `${rel(d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1}: diagnostic TS${d.code}: ${msg}`);
  };
  [...cfgErrors, ...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()].forEach(say);
  const files = [];
  for (const r of roots) {
    const sf = program.getSourceFile(r);
    if (sf === undefined) out.push(`${rel(r)}: missing from the module's Program`);
    else files.push(sf);
  }
  for (const sf of files) [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)].forEach(say);
  // The SDK's ModuleContext, resolved in this Program: its daemon must be daemon-like, or every rule below reads nothing.
  const sdkHost = program.getSourceFile(join(base, SDK_SRC, "host.ts"));
  const ctxDecl = sdkHost?.statements.find((s) => ts.isInterfaceDeclaration(s) && s.name.text === "ModuleContext");
  const kinds = typeKinds(checker, program, srcDir);
  if (ctxDecl === undefined || !kinds.contextLike(checker.getTypeAtLocation(ctxDecl.name))) out.push(`${pkg}: ModuleContext from @axis/shell-sdk does not resolve to a context with a daemon`);
  if (out.length > 0) return out;
  const entry = files.find((sf) => sf.fileName === join(base, "packages", pkg, "src", `${pkg}.ts`));
  checkActivate(checker, kinds, entry, rel, out);
  const rule = exactRule(checker, program, kinds, ctxDecl, { srcDir, reactDir: join(base, "node_modules", "@types", "react") + sep });
  const react = reactRule(checker, kinds, rule, files);
  const realm = realmRule(checker, program, kinds, rule);
  const page = pageRule(checker, program, rule);
  for (const sf of files) out.push(...scanFile(sf, rel(sf.fileName), checker, kinds, rule, react, realm, page));
  return [...new Set(out)];
}

/** The entry's exported `activate` takes a context-like first parameter (a wider one would take the context as unknown). */
function checkActivate(checker, kinds, entry, rel, out) {
  const sym = entry === undefined ? undefined : checker.getSymbolAtLocation(entry)?.exports?.get("activate");
  const sigs = sym === undefined ? [] : checker.getTypeOfSymbol(sym).getCallSignatures();
  const ok = sigs.length > 0 && sigs.every((s) => s.parameters.length >= 1 && kinds.contextLike(checker.getTypeOfSymbol(s.parameters[0])));
  if (!ok) out.push(`${entry === undefined ? "the module entry" : rel(entry.fileName)}: activate(ctx) is exported with its context typed (ModuleContext or a context-like type)`);
}

const isTypePosition = (n) => n.kind >= ts.SyntaxKind.FirstTypeNode && n.kind <= ts.SyntaxKind.LastTypeNode;
const isAmbient = (n) => (ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) || ts.isModuleDeclaration(n) || (ts.isExportAssignment(n) && n.isExportEquals === true) || ts.isImportEqualsDeclaration(n);

/** Whether identifier `n` names something (a declaration, a member, a JSX tag or attribute) rather than reads a value. */
function isNameOnly(n) {
  const p = n.parent;
  if (ts.isShorthandPropertyAssignment(p)) return false;
  if ((ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p) || ts.isJsxClosingElement(p)) && p.tagName === n) return true;
  if (ts.isQualifiedName(p) || ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return true;
  return "name" in p && p.name === n;
}

/** The value expressions a holder is looked for in. */
const isValue = (n) => (ts.isIdentifier(n) ? !isNameOnly(n) : ts.isExpression(n) && !ts.isOmittedExpression(n) && n.kind !== ts.SyntaxKind.SuperKeyword);

function scanFile(sf, file, checker, kinds, rule, react, realm, page) {
  const out = [];
  const flag = (n, what) => out.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: ${what}`);
  for (const m of sf.getFullText().matchAll(new RegExp(DIRECTIVE, "g"))) out.push(`${file}:${sf.getLineAndCharacterOfPosition(m.index).line + 1}: a @ts-${m[1]} directive`);
  for (const m of sf.getFullText().matchAll(JSX_PRAGMA)) out.push(`${file}:${sf.getLineAndCharacterOfPosition(m.index).line + 1}: a JSX pragma`);
  // A triple-slash reference adds files, types or libs the forced options keep out (`types: []`, no typeRoots).
  for (const r of [...sf.referencedFiles, ...sf.typeReferenceDirectives, ...sf.libReferenceDirectives]) out.push(`${file}:${sf.getLineAndCharacterOfPosition(r.pos).line + 1}: a triple-slash reference directive`);
  const typeOf = (n) => checker.getTypeAtLocation(n);
  /** A cast's operand that says nothing of what it holds: unknown, any, object, {} or the Object interface. */
  const opaque = (t) => (t.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any | ts.TypeFlags.NonPrimitive)) !== 0 || ((t.flags & ts.TypeFlags.Object) !== 0 && checker.getPropertiesOfType(t).length === 0 && t.getCallSignatures().length === 0 && t.getConstructSignatures().length === 0 && checker.getIndexInfosOfType(t).length === 0) || (t.getSymbol()?.name === "Object" && kinds.inLib(t.getSymbol().declarations[0]));
  const seen = new Set();
  // Each check reports its own reason once per node (several checks may refuse the same node).
  const once = (n, why) => {
    if (why === undefined || seen.has(`${n.pos}:${n.end}:${why}`)) return;
    seen.add(`${n.pos}:${n.end}:${why}`);
    flag(n, why);
  };
  const visit = (n) => {
    if (n.kind === ts.SyntaxKind.AnyKeyword) flag(n, "an explicit any");
    if (isTypePosition(n) || n.kind === ts.SyntaxKind.AnyKeyword) return; // types are erased: no value flows through them
    if (ts.isHeritageClause(n) && (n.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(n.parent))) return; // types only
    if (isAmbient(n)) flag(n, "an ambient declaration, namespace or import/export alias in a module's source");
    if (ts.isNonNullExpression(n)) flag(n, "a non-null assertion (!)");
    if (ts.isIdentifier(n) && n.text === "arguments" && !isNameOnly(n)) flag(n, "arguments used in a module");
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) flag(n, "a dynamic import() in a module's source");
    if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n) || ts.isSatisfiesExpression(n)) {
      if (kinds.holds(typeOf(n))) flag(n, "a cast to a type that holds the daemon");
      else if (opaque(typeOf(n.expression)) && kinds.callable(typeOf(n))) flag(n, "a cast from unknown, any, object or {} to a type with a function or a request or daemon member");
    }
    once(n, rule.declaration(n));
    once(n, react.readAt(n));
    once(n, realm.realmAt(n));
    once(n, page.pageAt(n));
    if (react.isElement(n) && react.carries(n)) once(n, react.elementAt(n));
    if (isValue(n)) {
      const t = typeOf(n);
      if (rule.isDaemon(t)) once(n, rule.requestReceiver(n) ? undefined : "the daemon used other than as <x>.daemon.request(<literal>, <literal>, ...)");
      else if (rule.isHolder(t)) once(n, rule.holderAt(n));
      else if (kinds.holds(t)) once(n, rule.otherAt(n));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
