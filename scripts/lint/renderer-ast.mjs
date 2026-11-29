// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Syntax helpers shared by the renderer boundary rules (scripts/lint/renderer-rules.mjs, renderer-sinks.mjs, reader-fields.mjs and
// daemon-call-rule.mjs): a parse that reports its own errors, the wrappers TypeScript puts around an expression, the names
// of the page's global object, keys read by dot, literal bracket or computed bracket, and bindings resolved by scope.
import ts from "typescript6";

/** The page's global object under every name a renderer file can use for it. */
export const GLOBAL_NAMES = new Set(["window", "globalThis", "self", "top", "parent", "frames", "win"]);

export const literal = (n) => (n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : undefined);

/**
 * The source file, parsed as .tsx or .ts by extension, and its parse errors as violations. A file the parser cannot read
 * fails the pin rather than being skipped: error recovery could hide a node the bundler sees (review 1 S2).
 */
export function parse(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const errors = (sf.parseDiagnostics ?? []).map((d) => `${file}:${sf.getLineAndCharacterOfPosition(d.start ?? 0).line + 1}: does not parse: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
  return { sf, errors };
}

/** A violation collector for one file: `flag(node, what)` records `file:line: what`. */
export function collector(file, sf) {
  const out = [];
  return { out, flag: (n, what) => out.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: ${what}`) };
}

/** The expression inside parentheses, `as`, `satisfies`, `!` and `<T>` wrappers. */
export function unwrap(n) {
  let e = n;
  while (e !== undefined && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e))) e = e.expression;
  return e;
}

/**
 * The key a member expression reads: `{ name }` for `x.name` or `x["name"]`, `{ computed: true }` for `x[k]` or
 * `x["a" + "b"]`, undefined for anything that is not a member expression.
 */
export function keyOf(n) {
  if (ts.isPropertyAccessExpression(n)) return { name: n.name.text };
  if (ts.isElementAccessExpression(n)) {
    const k = literal(unwrap(n.argumentExpression));
    return k === undefined ? { computed: true } : { name: k };
  }
  return undefined;
}

/** Whether `n` (wrappers removed) is the page's global object: `window`, `(window as any)`, `globalThis.window`, `document.defaultView`. */
export function isGlobal(n) {
  const e = unwrap(n);
  if (e === undefined) return false;
  if (ts.isIdentifier(e)) return GLOBAL_NAMES.has(e.text);
  const key = keyOf(e);
  if (key?.name === undefined) return false;
  if (GLOBAL_NAMES.has(key.name) && isGlobal(e.expression)) return true;
  if (key.name === "defaultView") {
    const o = unwrap(e.expression);
    return (ts.isIdentifier(o) && o.text === "document") || (keyOf(o)?.name === "document" && isGlobal(o.expression)) || (keyOf(o)?.name === "ownerDocument");
  }
  return false;
}

/** Whether identifier `n` is used as a value: not a property name, a declaration's name, a type, an import or a label. */
export function isValueUse(n) {
  const p = n.parent;
  if (p === undefined) return false;
  if ((ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p)) && p.name === n) return false;
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isEnumMember(p)) && p.name === n) return false;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isClassExpression(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p) || ts.isModuleDeclaration(p)) && p.name === n) return false;
  if (ts.isBindingElement(p) && (p.name === n || p.propertyName === n)) return false;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isImportEqualsDeclaration(p)) return false;
  if (ts.isTypeReferenceNode(p) || ts.isExpressionWithTypeArguments(p) && ts.isHeritageClause(p.parent) && p.parent.token === ts.SyntaxKind.ImplementsKeyword) return false;
  if (ts.isTypeQueryNode(p) || ts.isJsxAttribute(p) || ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return false;
  if ((ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p) || ts.isJsxClosingElement(p)) && p.tagName === n && /^[a-z]/.test(n.text)) return false;
  return true;
}

/** Whether `n` sits in a type position (inside a type node), so it names a type, not a value. */
export function inType(n) {
  for (let p = n.parent; p !== undefined; p = p.parent) {
    if (ts.isTypeNode(p)) return true;
    if (ts.isExpression(p) || ts.isStatement(p)) return false;
  }
  return false;
}

/** The names a binding name declares (an identifier, or every identifier in an object or array pattern). */
function bound(name) {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : bound(e.name)));
}

const isScope = (n) => ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n) || ts.isCaseBlock(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) || ts.isCatchClause(n) || ts.isClassLike(n) || ts.isFunctionLike(n);
const functionScope = (n) => {
  for (let p = n.parent; p !== undefined; p = p.parent) if (ts.isFunctionLike(p) || ts.isSourceFile(p)) return p;
  return n.getSourceFile();
};
const blockScope = (n) => {
  for (let p = n.parent; p !== undefined; p = p.parent) if (isScope(p)) return p;
  return n.getSourceFile();
};

/**
 * The scopes in `sf` that declare `name`: `var` and parameters in their function, `let`, `const`, classes and functions
 * in their block, imports in the file, a catch variable in its clause. A use is local when one of these contains it.
 */
export function scopesDeclaring(sf, name) {
  const scopes = [];
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && bound(n.name).includes(name)) {
      const list = n.parent;
      const isVar = ts.isVariableDeclarationList(list) && (list.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0;
      scopes.push(ts.isCatchClause(list) ? list : isVar ? functionScope(n) : blockScope(list));
    } else if (ts.isParameter(n) && bound(n.name).includes(name)) scopes.push(n.parent);
    else if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isEnumDeclaration(n)) && n.name?.text === name) scopes.push(blockScope(n));
    else if ((ts.isFunctionExpression(n) || ts.isClassExpression(n)) && n.name?.text === name) scopes.push(n);
    else if ((ts.isImportSpecifier(n) || ts.isNamespaceImport(n) || ts.isImportClause(n) || ts.isImportEqualsDeclaration(n)) && n.name?.text === name) scopes.push(sf);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return scopes;
}

/** Whether identifier `use` resolves to a binding of its own name declared in `sf` (its scope contains the use). */
export function isLocal(sf, use, scopes = scopesDeclaring(sf, use.text)) {
  return scopes.some((s) => s.pos <= use.pos && use.end <= s.end);
}

/**
 * Whether a JSX attribute sits on an element React creates as HTML or SVG: a lower-case name (`<a>`), a namespaced name
 * (`<svg:a>`), or a member tag (`<x.a>`, which React renders as whatever `x.a` holds, a tag name string included).
 */
export function onElement(attr) {
  const el = attr.parent?.parent;
  const tag = el !== undefined && (ts.isJsxOpeningElement(el) || ts.isJsxSelfClosingElement(el)) ? el.tagName : undefined;
  if (tag === undefined) return false;
  if (ts.isIdentifier(tag)) return /^[a-z]/.test(tag.text);
  return ts.isJsxNamespacedName(tag) || ts.isPropertyAccessExpression(tag);
}

/** The tag text of a JSX element (`a`, `svg:a`, `x.a`). */
export const tagText = (el) => el.tagName.getText();
