// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The parse checks of worker-rules.mjs, called by stage-ast.mjs scanModules (so by the import lint, the staging hook and the
// staged-tree check alike): the backup store client's one worker construction, and how every shipped file opens node:sqlite.
import ts from "typescript6";
import { prototypeWrites } from "./prototype-lint.mjs";
import { BACKUP_STORE_BUILTINS, SQLITE_BUILTIN, SQLITE_OPTION_KEYS, WORKER_BUILTIN, WORKER_FILES, WORKER_MODULE, WORKER_OPTION_KEYS, WORKER_SHARED_NAMES, WORKER_STARTER } from "./worker-rules.mjs";

const K = ts.SyntaxKind;

/**
 * One node of a shipped file: only MessageChannel and MessagePort may be taken from node:worker_threads (Worker would run
 * code from a string or data: URL), plus the one name WORKER_FILES gives the backup store's two files, never by alias or
 * in a type-only clause; and `import w = require(...)` never takes the whole module.
 */
export function workerImports(n, staged, at) {
  if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression) && n.moduleReference.expression.text === WORKER_BUILTIN) {
    return [`${at(n)}: node:worker_threads is never taken with import = require`];
  }
  if (!(ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === WORKER_BUILTIN)) return [];
  const nb = n.importClause?.namedBindings;
  const extra = WORKER_FILES.get(staged ?? "") ?? new Set();
  const typeClause = n.importClause?.isTypeOnly === true;
  const ok = (e) => WORKER_SHARED_NAMES.has((e.propertyName ?? e.name).text) || (extra.has(e.name.text) && e.propertyName === undefined && !e.isTypeOnly && !typeClause);
  const names = nb !== undefined && ts.isNamedImports(nb) ? nb.elements : null;
  return n.importClause?.name !== undefined || names === null || !names.every(ok) ? [`${at(n)}: only MessageChannel and MessagePort may be imported from node:worker_threads`] : [];
}

/** The whole-file checks: the client's one worker, how node:sqlite is opened, and the backup store's built-ins and prototypes. */
export function workerFileForms(sf, refs, staged, at) {
  const bad = [];
  if (staged === WORKER_STARTER) bad.push(...workerStarts(sf, at));
  bad.push(...sqliteOpens(sf, at));
  if (staged?.startsWith("backup-store/") === true) {
    bad.push(...prototypeWrites(sf, at)); // best effort, as for pty-process
    for (const r of refs) if (r.spec.startsWith("node:") && !BACKUP_STORE_BUILTINS.has(r.spec)) bad.push(`${r.spec} is not one of the backup store's built-ins (worker-rules.mjs BACKUP_STORE_BUILTINS)`);
  }
  return bad;
}

const typePosition = (n) => {
  for (let p = n.parent; p !== undefined; p = p.parent) {
    // `extends DatabaseSync` is a value use (a subclass constructs the class); only `implements` names a type.
    if (ts.isExpressionWithTypeArguments(p)) return ts.isHeritageClause(p.parent) && p.parent.token === K.ImplementsKeyword; // `D<never>` is a value
    if (ts.isTypeNode(p) || ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p)) return true;
    if (ts.isExpression(p) || ts.isStatement(p)) return false;
  }
  return false;
};
function sqliteOpens(sf, at) {
  const bad = [];
  const visit = (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === SQLITE_BUILTIN && !n.importClause?.isTypeOnly) {
      const nb = n.importClause?.namedBindings;
      const plain = n.importClause?.name === undefined && nb !== undefined && ts.isNamedImports(nb) && nb.elements.every((e) => e.propertyName === undefined);
      if (!plain) bad.push(`${at(n)}: node:sqlite is taken only by plain named imports`);
    }
    // Never passed on: `export *` or `export { ... } from` would hand the class to a module the pin cannot see.
    if (ts.isExportDeclaration(n) && n.moduleSpecifier !== undefined && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === SQLITE_BUILTIN && !n.isTypeOnly) bad.push(`${at(n)}: node:sqlite is never re-exported`);
    if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression) && n.moduleReference.expression.text === SQLITE_BUILTIN) bad.push(`${at(n)}: node:sqlite is never taken with import = require`);
    if (ts.isCallExpression(n) && (n.expression.kind === K.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require")) && n.arguments[0] !== undefined && ts.isStringLiteral(n.arguments[0]) && n.arguments[0].text === SQLITE_BUILTIN) bad.push(`${at(n)}: node:sqlite is never loaded dynamically`);
    // SQLite's own load_extension() runs only on a database opened with extension loading; its name is not written either.
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && /load_extension/i.test(n.text)) bad.push(`${at(n)}: SQL never names load_extension`);
    if (ts.isIdentifier(n) && n.text === "DatabaseSync") {
      const p = n.parent;
      const typeOnly = typePosition(n) || (ts.isImportSpecifier(p) && p.name === n) || (ts.isExportSpecifier(p) && (p.isTypeOnly || p.parent.parent.isTypeOnly));
      // The path is one plain argument: a spread could carry an options object the pin never sees.
      const path = p.arguments?.[0];
      const opened = ts.isNewExpression(p) && p.expression === n && path !== undefined && !ts.isSpreadElement(path) && (p.arguments?.length === 1 || (p.arguments?.length === 2 && isSqliteOptions(p.arguments[1])));
      const propertyName = ts.isPropertyAccessExpression(p) && p.name === n;
      if (!typeOnly && !opened && !propertyName) bad.push(`${at(n)}: DatabaseSync is used only as new DatabaseSync(path) or with a literal object of ${[...SQLITE_OPTION_KEYS].join(", ")}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return bad;
}
const isSqliteOptions = (o) =>
  o !== undefined && ts.isObjectLiteralExpression(o) &&
  o.properties.every((p) => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && SQLITE_OPTION_KEYS.has(p.name.text));

/**
 * The backup store's client (worker-rules.mjs): the ONLY reference to the imported `Worker` is ONE
 * `new Worker(new URL("./store-worker.js", import.meta.url), { <listed keys> })`, the options an object literal with no
 * spread and no computed key. Any other reference (a second construction, an alias, an argument, a type, `typeof`) refuses.
 */
function workerStarts(sf, at) {
  const bad = [];
  let starts = 0;
  // The path is a string built from this module's own directory: no URL object (a global another module could replace)
  // and no import.meta.url. `import.meta` belongs to this module alone, and `join` is an import binding no module can rebind.
  const isPath = (a) =>
    a !== undefined && ts.isCallExpression(a) && ts.isIdentifier(a.expression) && a.expression.text === "join" && a.arguments.length === 2 &&
    ts.isPropertyAccessExpression(a.arguments[0]) && ts.isMetaProperty(a.arguments[0].expression) && a.arguments[0].expression.keywordToken === K.ImportKeyword && a.arguments[0].name.text === "dirname" &&
    ts.isStringLiteral(a.arguments[1]) && a.arguments[1].text === WORKER_MODULE;
  const isOptions = (o) =>
    o !== undefined && ts.isObjectLiteralExpression(o) &&
    o.properties.every((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && WORKER_OPTION_KEYS.has(p.name.text));
  /** `c` is the `join(...)` call that is the first argument of the worker's construction. */
  const startPath = (c) => c !== undefined && ts.isCallExpression(c) && isPath(c) && ts.isNewExpression(c.parent) && c.parent.arguments?.[0] === c && ts.isIdentifier(c.parent.expression) && c.parent.expression.text === "Worker";
  let joinImported = false;
  const visit = (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === "node:path") {
      const nb = n.importClause?.namedBindings;
      const els = nb !== undefined && ts.isNamedImports(nb) ? nb.elements : [];
      if (n.importClause?.name !== undefined || nb === undefined || !ts.isNamedImports(nb)) bad.push(`${at(n)}: the client takes node:path only by plain named imports`);
      for (const e of els) if (e.name.text === "join" || e.propertyName?.text === "join") joinImported = e.propertyName === undefined && !e.isTypeOnly && n.importClause?.isTypeOnly !== true;
    }
    if (ts.isMetaProperty(n) && n.keywordToken === K.ImportKeyword && !(ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n && n.parent.name.text === "dirname" && startPath(n.parent.parent) && n.parent.parent.arguments[0] === n.parent)) {
      bad.push(`${at(n)}: in the backup store's client, import.meta appears only in the worker's path`);
    }
    if (ts.isIdentifier(n) && n.text === "join") {
      const p = n.parent;
      const imported = ts.isImportSpecifier(p) && p.name === n;
      const propertyName = ts.isPropertyAccessExpression(p) && p.name === n;
      if (!imported && !propertyName && !(ts.isCallExpression(p) && p.expression === n && startPath(p))) bad.push(`${at(n)}: in the backup store's client, join is used only in the worker's path`);
    }
    if (ts.isIdentifier(n) && n.text === "Worker") {
      const p = n.parent;
      const imported = ts.isImportSpecifier(p) && p.name === n;
      if (!imported) {
        const started = ts.isNewExpression(p) && p.expression === n && p.arguments?.length === 2 && isPath(p.arguments[0]) && isOptions(p.arguments[1]);
        if (!started) bad.push(`${at(n)}: Worker may only be constructed as new Worker(join(import.meta.dirname, "${WORKER_MODULE}"), { listed options })`);
        else if (++starts > 1) bad.push(`${at(n)}: the backup store starts exactly one worker`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (starts === 1 && !joinImported) bad.push(`the backup store's client takes join from node:path by a plain named import`);
  return bad;
}
