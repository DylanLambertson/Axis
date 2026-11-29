// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// How a shipped file may open node:sqlite. A database loads a native library (`loadExtension`) only when it was opened with
// `allowExtension`, and node:sqlite reads that option from the options object THROUGH ITS PROTOTYPE CHAIN, so a polluted
// Object.prototype turns it on for any ordinary options object. So, in every shipped file:
//   1. node:sqlite is reached only by a static, plain named import (no default, namespace, alias, dynamic import(),
//      require(), `import = require`, re-export or `export *`; a type-only import or `import("node:sqlite")` type is fine);
//   2. every value use of `DatabaseSync` is `new DatabaseSync(path)` with no options (nothing is read), or
//      `new DatabaseSync(path, { __proto__: null, <listed keys> })` (a null-prototype literal: nothing is inherited), never
//      a spread, an alias, a subclass, a property of another object or any other reference.
// stage-ast.mjs scanModules calls it, so the import lint, the staging hook and the staged-tree check judge alike.
import ts from "typescript6";

const K = ts.SyntaxKind;
export const SQLITE_BUILTIN = "node:sqlite";
/**
 * The one file that may import node:sqlite as a value: it installs the run-time fence (throwing, non-writable,
 * non-configurable stubs for the native loaders on the prototype) before it opens anything, and every other file reaches a database through @axis/audit.
 */
export const SQLITE_VALUE_FILES = new Set(["audit/db.ts"]);
/** The options a construction may set after its `__proto__: null`. */
export const SQLITE_OPTION_KEYS = new Set(["open", "readOnly", "enableForeignKeyConstraints", "enableDoubleQuotedStringLiterals", "timeout"]);

const isSqlite = (spec) => spec === SQLITE_BUILTIN || spec.startsWith(`${SQLITE_BUILTIN}/`);

/** True in a type position. `extends X` and `X<T>` used as a value are values; only `implements X` is a type. */
const typePosition = (n) => {
  for (let p = n.parent; p !== undefined; p = p.parent) {
    if (ts.isExpressionWithTypeArguments(p)) return ts.isHeritageClause(p.parent) && p.parent.token === K.ImplementsKeyword;
    if (ts.isTypeNode(p) || ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p)) return true;
    if (ts.isExpression(p) || ts.isStatement(p)) return false;
  }
  return false;
};

/** The options literal: `__proto__: null` first, then listed keys only, no spread, no computed key. */
const isOptions = (o) => {
  if (o === undefined || !ts.isObjectLiteralExpression(o) || o.properties.length === 0) return false;
  const [first, ...rest] = o.properties;
  const nullProto = ts.isPropertyAssignment(first) && ts.isIdentifier(first.name) && first.name.text === "__proto__" && first.initializer.kind === K.NullKeyword;
  return nullProto && rest.every((p) => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && SQLITE_OPTION_KEYS.has(p.name.text));
};

/** `refs`: the scanner's module references (`{ spec, kind }`), whatever literal form the specifier had. */
export function sqliteForms(sf, refs, at, staged) {
  const owner = SQLITE_VALUE_FILES.has(staged ?? "");
  const bad = [];
  // Rule 1 on the references the scanner resolved (a template literal counts as the specifier it spells).
  for (const r of refs) {
    if (!isSqlite(r.spec)) continue;
    if (r.spec !== SQLITE_BUILTIN) bad.push(`${r.spec}: node:sqlite has no subpath to load`);
    else if (r.kind !== "import" && r.kind !== "import-type" && r.kind !== "export-from") bad.push(`node:sqlite is reached only by a static named import (not ${r.kind})`);
  }
  const visit = (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && isSqlite(n.moduleSpecifier.text) && n.importClause?.isTypeOnly !== true) {
      const nb = n.importClause?.namedBindings;
      const plain = n.importClause?.name === undefined && nb !== undefined && ts.isNamedImports(nb) && nb.elements.every((e) => e.propertyName === undefined);
      if (!plain) bad.push(`${at(n)}: node:sqlite is taken only by plain named imports`);
      else if (!owner) bad.push(`${at(n)}: only ${[...SQLITE_VALUE_FILES].join(", ")} imports node:sqlite as a value (the others reach it through @axis/audit)`);
    }
    if (ts.isExportDeclaration(n) && n.moduleSpecifier !== undefined && ts.isStringLiteral(n.moduleSpecifier) && isSqlite(n.moduleSpecifier.text) && !n.isTypeOnly) bad.push(`${at(n)}: node:sqlite is never re-exported`);
    if (ts.isIdentifier(n) && n.text === "DatabaseSync") {
      const p = n.parent;
      const typeOnly = typePosition(n) || (ts.isImportSpecifier(p) && p.name === n) || (ts.isExportSpecifier(p) && (p.isTypeOnly || p.parent.parent.isTypeOnly));
      const args = ts.isNewExpression(p) && p.expression === n ? p.arguments ?? [] : undefined;
      const opened = args !== undefined && args[0] !== undefined && !ts.isSpreadElement(args[0]) && (args.length === 1 || (args.length === 2 && isOptions(args[1])));
      // The owner names `DatabaseSync.prototype` once more: to install the throwing stubs on it.
      const fence = owner && ts.isPropertyAccessExpression(p) && p.expression === n && p.name.text === "prototype";
      if (!typeOnly && !opened && !fence) bad.push(`${at(n)}: DatabaseSync is used only as new DatabaseSync(path) or new DatabaseSync(path, { __proto__: null, ... })`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return bad;
}
