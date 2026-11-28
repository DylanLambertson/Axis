// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The own shell's renderer boundary (OS-20 part 1, ADR 0011 Decision 5), checked on the TypeScript syntax tree of every
// renderer-side file: the renderer packages' sources and apps/desktop/renderer (the preload and main are pinned elsewhere).
// test/packages/renderer-boundary.test.mjs runs these rules on the real tree and on a mutant of each evasion.
//
//   R1 preload and ports: only PORT_MODULES may reach the preload's `axis` global or a message port (MessageChannel,
//      postMessage, a "message" listener, onmessage), and no renderer file loads `electron`, names `ipcRenderer` or calls
//      `require`. Today PORT_MODULES is empty: nothing connects yet; the connect path adds exactly one module, with review.
//   R2 HTML and URL sinks: no dangerouslySetInnerHTML; no write to innerHTML, outerHTML or srcdoc; no insertAdjacentHTML,
//      document.write, createContextualFragment or parseFromString; no eval, Function or string timer; a URL-bearing JSX
//      attribute on an HTML or SVG element (href, src, srcSet, action, formAction, srcDoc, poster, data, ping, xlinkHref,
//      background) takes a plain string literal only; no `javascript:` literal anywhere.
//   R3 free text from the daemon: in the shell-core daemon layer, the fields read through text(), absolutePath() or
//      cleanDisplayText() are exactly a pinned list (user data: names, branches, paths, times, and the approval summary).
//      Every other reply value is an id, a count, a flag or a closed set, and errors reach the shell as closed codes only.
//
// Limits, stated exactly: these are syntax rules without types. R1's bare-identifier check sees an `axis` identifier used
// as a value in a file that declares no `axis` binding; an alias of a global object made first (`const w = window;
// w.axis`) is caught only when the alias's name is one of the global names listed below. R2 sees the sinks by name, so a
// computed key (`el[k] = html`) is not seen. Neither rule follows a value through a variable: which strings reach the
// screen is bounded by R3 at the one place daemon data enters (the daemon calls are confined to that layer by the
// daemon-call rule), not by tracing JSX.
import ts from "typescript6";

/** Files that may reach the preload global or a message port. Empty until the connect path (OS-3.2b) lands. */
export const PORT_MODULES = Object.freeze([]);

/** The daemon layer's free-text fields, as `field` names; a new one needs a review and this list. */
export const READER_TEXT_FIELDS = Object.freeze(["baseRef", "branch", "createdAt", "endedAt", "name", "path", "startedAt", "targetSummary"]);
const TEXT_READERS = new Set(["text", "absolutePath", "cleanDisplayText"]);

const GLOBALS = new Set(["window", "globalThis", "self", "top", "parent", "frames", "win"]);
const PORT_NAMES = new Set(["MessageChannel", "BroadcastChannel"]);
const MESSAGE_EVENTS = new Set(["message", "messageerror"]);
const URL_ATTRS = new Set(["href", "src", "srcSet", "action", "formAction", "srcDoc", "poster", "data", "ping", "xlinkHref", "background"]);
const HTML_PROPS = new Set(["innerHTML", "outerHTML", "srcdoc"]);
const HTML_CALLS = new Set(["insertAdjacentHTML", "createContextualFragment", "parseFromString"]);

const literal = (n) => n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : undefined;
const kindOf = (file) => (file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const parse = (file, text) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kindOf(file));
const nameOf = (n) => (n === undefined ? undefined : ts.isIdentifier(n) || ts.isPrivateIdentifier(n) ? n.text : literal(n));

function walker(file, sf) {
  const out = [];
  const at = (n) => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
  return { out, flag: (n, what) => out.push(`${at(n)}: ${what}`) };
}

/** Whether `sf` declares a binding named `name` anywhere (variable, parameter, function, class, import, destructuring). */
function declares(sf, name) {
  let found = false;
  const visit = (n) => {
    if (found) return;
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isBindingElement(n) || ts.isImportSpecifier(n) || ts.isImportClause(n) || ts.isNamespaceImport(n)) && n.name !== undefined && ts.isIdentifier(n.name) && n.name.text === name) found = true;
    else ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** Whether identifier `n` is used as a value (not a property name, a declaration's name, a type, or an import name). */
function isValueUse(n) {
  const p = n.parent;
  if (p === undefined) return false;
  if ((ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p)) && p.name === n) return false;
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isEnumMember(p)) && p.name === n) return false;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p)) && p.name === n) return false;
  if (ts.isBindingElement(p) && (p.name === n || p.propertyName === n)) return false;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
  if (ts.isTypeReferenceNode(p) || ts.isJsxAttribute(p) || ts.isLabeledStatement(p)) return false;
  return true;
}

/** R1: the preload global, message ports, electron and require. */
export function scanPortReach(file, text) {
  const sf = parse(file, text);
  const { out, flag } = walker(file, sf);
  const localAxis = declares(sf, "axis");
  const visit = (n) => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && GLOBALS.has(n.expression.text) && n.name.text === "axis") flag(n, "the preload's axis global");
    else if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression) && GLOBALS.has(n.expression.text) && literal(n.argumentExpression) === "axis") flag(n, "the preload's axis global, by bracket");
    else if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer !== undefined && ts.isIdentifier(n.initializer) && GLOBALS.has(n.initializer.text) && n.name.elements.some((e) => nameOf(e.propertyName ?? e.name) === "axis")) flag(n, "the preload's axis global, destructured");
    else if (ts.isIdentifier(n) && n.text === "axis" && !localAxis && isValueUse(n)) flag(n, "the preload's axis global, bare");
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && PORT_NAMES.has(n.expression.text)) flag(n, `new ${n.expression.text}`);
    if (ts.isPropertyAccessExpression(n) && (n.name.text === "postMessage" || n.name.text === "onmessage" || n.name.text === "onmessageerror")) flag(n, `.${n.name.text}`);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "addEventListener" && MESSAGE_EVENTS.has(literal(n.arguments[0]) ?? "")) flag(n, `a "${literal(n.arguments[0])}" listener`);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "addEventListener" && n.arguments[0] !== undefined && literal(n.arguments[0]) === undefined) flag(n, "addEventListener with a computed event name");
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && literal(n.moduleSpecifier) === "electron") flag(n, "imports electron");
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && literal(n.arguments[0]) === "electron") flag(n, "imports electron");
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require") flag(n, "require()");
    if (ts.isIdentifier(n) && n.text === "ipcRenderer") flag(n, "ipcRenderer");
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Whether a JSX attribute sits on an HTML or SVG element (`<a>`, `<img>`), not on a component (`<EmptyState action>`). */
function intrinsic(attr) {
  const el = attr.parent?.parent;
  const tag = el !== undefined && (ts.isJsxOpeningElement(el) || ts.isJsxSelfClosingElement(el)) ? el.tagName : undefined;
  return tag !== undefined && ts.isIdentifier(tag) && /^[a-z]/.test(tag.text);
}

/** R2: HTML sinks, code from strings, and URL attributes that are not plain literals. */
export function scanSinks(file, text) {
  const sf = parse(file, text);
  const { out, flag } = walker(file, sf);
  const visit = (n) => {
    if (ts.isJsxAttribute(n)) {
      const name = n.name.getText(sf);
      if (name === "dangerouslySetInnerHTML") flag(n, "dangerouslySetInnerHTML");
      else if ((URL_ATTRS.has(name) || name === "xlink:href") && intrinsic(n)) {
        const init = n.initializer;
        if (init === undefined || !ts.isStringLiteral(init)) flag(n, `${name} is not a plain string literal`);
      }
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const left = n.left;
      const prop = ts.isPropertyAccessExpression(left) ? left.name.text : ts.isElementAccessExpression(left) ? literal(left.argumentExpression) : undefined;
      if (prop !== undefined && HTML_PROPS.has(prop)) flag(n, `writes ${prop}`);
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : undefined;
      if (name !== undefined && HTML_CALLS.has(name)) flag(n, `${name}()`);
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "document" && (name === "write" || name === "writeln")) flag(n, `document.${name}()`);
      if (ts.isIdentifier(callee) && (name === "eval" || name === "Function")) flag(n, `${name}()`);
      if ((name === "setTimeout" || name === "setInterval") && n.arguments[0] !== undefined && !ts.isArrowFunction(n.arguments[0]) && !ts.isFunctionExpression(n.arguments[0]) && !ts.isIdentifier(n.arguments[0]) && !ts.isPropertyAccessExpression(n.arguments[0])) flag(n, `${name} with code as a string`);
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Function") flag(n, "new Function()");
    const s = literal(n) ?? (ts.isJsxText(n) ? n.text : undefined);
    if (s !== undefined && /^\s*javascript:/i.test(s)) flag(n, "a javascript: URL");
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** R3: the fields of one daemon-layer file whose value is read through a free-text reader, sorted, without repeats. */
export function readerTextFields(file, text) {
  const sf = parse(file, text);
  const fields = new Set();
  const readsText = (node) => {
    let hit = false;
    const visit = (n) => {
      if (hit) return;
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && TEXT_READERS.has(n.expression.text)) hit = true;
      else if (!ts.isObjectLiteralExpression(n)) ts.forEachChild(n, visit); // a nested object's fields are counted on their own
    };
    visit(node);
    return hit;
  };
  const visit = (n) => {
    // The free-text readers' own bodies are the helpers, not fields.
    if (ts.isFunctionDeclaration(n) && n.name !== undefined && TEXT_READERS.has(n.name.text)) return;
    if ((ts.isPropertyAssignment(n) || ts.isVariableDeclaration(n)) && n.initializer !== undefined && ts.isIdentifier(n.name) && readsText(n.initializer)) fields.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...fields].sort();
}
