// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The own shell's renderer boundary (OS-20 part 1, ADR 0011 Decision 5), checked on the TypeScript syntax tree of every
// renderer-side file. test/packages/renderer-boundary.test.mjs runs the rules on the real tree; renderer-boundary-evasions
// runs every evasion the rules know (review 1's fixtures included) and the negatives; scripts/mutation/renderer-rules.mjs
// mutates the rules themselves. Every scan first requires the file to parse without errors.
//
//   R1 preload and ports (this file): only PORT_MODULES (empty until the connect path, OS-3.2b) may reach the preload's
//      `axis` global or a message port. Refused: the global read by dot, literal or computed bracket, through a cast or
//      parentheses, under `globalThis.window` or `document.defaultView`, by reflection (`Reflect.*`, `Object.keys`,
//      `Object.getOwnPropertyDescriptor(s)` and the like on the global), by destructuring, or as a bare `axis` that no
//      enclosing scope declares; a global object aliased to a variable; `postMessage`, `onmessage` and `onmessageerror`
//      in any spelling; `addEventListener` for "message" or "messageerror" or a computed event, called bare, by bracket,
//      or through call, apply or bind, or taken as a value; `new` MessageChannel, BroadcastChannel, Worker or
//      SharedWorker and `navigator.serviceWorker`; electron (import, export, `import =`, dynamic import), ipcRenderer
//      and any require. @axis/protocol is imported for types only (a value import would bring the zod schemas into the
//      renderer bundle).
//   R4 no network and no navigation from the renderer (this file): fetch, XMLHttpRequest, WebSocket, EventSource,
//      WebTransport, RTCPeerConnection, importScripts and sendBeacon in any spelling; `open()` on the global or bare; a
//      write to `location` or its `href`, `location.assign` and `location.replace` (`location.hash` is the router's and
//      stays allowed); an import whose specifier has a URL scheme, and a dynamic import of anything but a relative or
//      `@axis/` literal; the elements iframe, frame, frameset, webview, object, embed, portal, applet, script, base and
//      link, in JSX or through createElement(NS), and document.createElement(NS) with a computed tag.
//   R2 HTML, code and URL sinks: scripts/lint/renderer-sinks.mjs.   R3 daemon free text: scripts/lint/reader-fields.mjs.
//
// Limits, stated exactly. These are syntax rules without types and without data flow. A global object reaches a rule
// only under GLOBAL_NAMES or the spellings above: one passed as an argument into a parameter of another name, or
// returned from a function, is not followed. A key built at run time is caught where the read is on a recognised
// global (a computed key there is refused outright), not on an object of unknown origin. An `axis` declared in an
// enclosing scope exempts that scope only. The runtime layers behind these pins are CSP (`connect-src 'none'`,
// `frame-src 'none'`, `script-src 'self'`, `worker-src 'self'`), Trusted Types, and main's denial of navigation and
// window.open; nothing at run time limits which renderer module reaches the preload global, so R1 is the enforcement.
import ts from "typescript6";
import { collector, isGlobal, isLocal, isValueUse, inType, keyOf, literal, parse, scopesDeclaring, unwrap } from "./renderer-ast.mjs";

export { scanSinks } from "./renderer-sinks.mjs";
export { READER_CHECKED_FIELDS, READER_TEXT_FIELDS, scanReaderFields } from "./reader-fields.mjs";

/** Files that may reach the preload global or a message port. Empty until the connect path (OS-3.2b) lands. */
export const PORT_MODULES = Object.freeze([]);

const PORT_KEYS = new Set(["postMessage", "onmessage", "onmessageerror"]);
const MESSAGE_EVENTS = new Set(["message", "messageerror"]);
const PORT_CONSTRUCTORS = new Set(["MessageChannel", "BroadcastChannel", "Worker", "SharedWorker"]);
const REFLECT = new Set(["get", "getOwnPropertyDescriptor", "ownKeys", "has", "apply", "set", "defineProperty"]);
const OBJECT_READS = new Set(["getOwnPropertyDescriptor", "getOwnPropertyDescriptors", "getOwnPropertyNames", "keys", "values", "entries", "assign", "defineProperty", "getPrototypeOf"]);
const NETWORK = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "WebTransport", "RTCPeerConnection", "importScripts"]);
const FRAMES = new Set(["iframe", "frame", "frameset", "webview", "object", "embed", "portal", "applet", "script", "base", "link"]);
const BIND = new Set(["call", "apply", "bind"]);

/** The name `n` refers to: an identifier's text, or the key of a member expression read by name. */
const nameOf = (n) => {
  const e = unwrap(n);
  if (e === undefined) return undefined;
  if (ts.isIdentifier(e)) return e.text;
  return keyOf(e)?.name;
};

/** Whether `n` is a reference to the name `name` as a free value (not declared in an enclosing scope of `sf`). */
function freeRef(sf, n, name, cache) {
  if (!ts.isIdentifier(n) || n.text !== name || !isValueUse(n) || inType(n)) return false;
  if (!cache.has(name)) cache.set(name, scopesDeclaring(sf, name));
  return !isLocal(sf, n, cache.get(name));
}

/** Whether an import or export declaration brings in types only (`import type`, or every named specifier `type`). */
function typeOnly(n) {
  if (ts.isImportDeclaration(n)) {
    const c = n.importClause;
    if (c === undefined) return false; // a side-effect import runs the module
    if (c.isTypeOnly) return true;
    const b = c.namedBindings;
    return c.name === undefined && b !== undefined && ts.isNamedImports(b) && b.elements.length > 0 && b.elements.every((e) => e.isTypeOnly);
  }
  if (n.isTypeOnly) return true;
  const c = n.exportClause;
  return c !== undefined && ts.isNamedExports(c) && c.elements.length > 0 && c.elements.every((e) => e.isTypeOnly);
}

/** R1 and R4 for one file. */
export function scanPortReach(file, text) {
  const { sf, errors } = parse(file, text);
  const { out, flag } = collector(file, sf);
  out.push(...errors);
  const scopes = new Map();
  const free = (n, name) => freeRef(sf, n, name, scopes);
  const visit = (n) => {
    // The preload global and computed or reflective reads of the global object.
    const key = keyOf(n);
    if (key !== undefined && isGlobal(n.expression)) {
      if (key.name === "axis") flag(n, "the preload's axis global");
      else if (key.computed) flag(n, "a computed key on the global object");
    }
    if (free(n, "axis")) flag(n, "the preload's axis global, bare");
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression);
      const k = keyOf(callee);
      const owner = k === undefined ? undefined : nameOf(callee.expression);
      if (k?.name !== undefined && ((owner === "Reflect" && REFLECT.has(k.name)) || (owner === "Object" && OBJECT_READS.has(k.name))) && n.arguments.some((a) => isGlobal(a))) flag(n, `${owner}.${k.name} on the global object`);
    }
    if (ts.isVariableDeclaration(n) && n.initializer !== undefined && isGlobal(n.initializer)) flag(n, ts.isIdentifier(n.name) ? "the global object aliased" : "the global object destructured");
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && isGlobal(n.right) && !isGlobal(n.left)) flag(n, "the global object aliased");
    if (ts.isWithStatement(n)) flag(n, "a with statement");

    // Message ports.
    if (key?.name !== undefined && PORT_KEYS.has(key.name)) flag(n, key.name);
    for (const name of PORT_KEYS) if (free(n, name)) flag(n, `${name}, bare`);
    if (ts.isBindingElement(n) && PORT_KEYS.has(nameOf(n.propertyName ?? n.name) ?? "")) flag(n, `${nameOf(n.propertyName ?? n.name)}, destructured`);
    const isListener = (e) => nameOf(e) === "addEventListener" && (keyOf(unwrap(e)) !== undefined || free(unwrap(e), "addEventListener"));
    if (ts.isCallExpression(n) && isListener(n.expression)) {
      const ev = literal(unwrap(n.arguments[0]));
      if (ev === undefined) flag(n, "addEventListener with a computed event name");
      else if (MESSAGE_EVENTS.has(ev)) flag(n, `a "${ev}" listener`);
    }
    if (key?.name !== undefined && BIND.has(key.name) && isListener(n.expression)) flag(n, `addEventListener through ${key.name}`);
    if ((keyOf(n) !== undefined || ts.isIdentifier(n)) && isListener(n)) {
      const p = n.parent;
      const called = (ts.isCallExpression(p) && p.expression === n) || (keyOf(p) !== undefined && p.expression === n && BIND.has(keyOf(p).name ?? ""));
      if (!called && !(ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p))) flag(n, "addEventListener taken as a value");
    }
    if (ts.isBindingElement(n) && nameOf(n.propertyName ?? n.name) === "addEventListener") flag(n, "addEventListener, destructured");
    if (ts.isNewExpression(n) && PORT_CONSTRUCTORS.has(nameOf(n.expression) ?? "")) flag(n, `new ${nameOf(n.expression)}`);
    if (key?.name === "serviceWorker") flag(n, "navigator.serviceWorker");

    // Electron and require.
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && literal(n.moduleSpecifier) === "electron") flag(n, "imports electron");
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && literal(n.moduleSpecifier) === "@axis/protocol" && !typeOnly(n)) flag(n, "a runtime import of @axis/protocol");
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && literal(unwrap(n.arguments[0])) === "@axis/protocol") flag(n, "a runtime import of @axis/protocol");
    if (ts.isImportEqualsDeclaration(n)) flag(n, "import = require");
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && literal(unwrap(n.arguments[0])) === "electron") flag(n, "imports electron");
    if (ts.isCallExpression(n) && nameOf(n.expression) === "require") flag(n, "require()");
    if (ts.isIdentifier(n) && n.text === "ipcRenderer") flag(n, "ipcRenderer");

    // R4: network and navigation.
    if (key?.name !== undefined && NETWORK.has(key.name) && isGlobal(n.expression)) flag(n, key.name);
    for (const name of NETWORK) if (free(n, name)) flag(n, name);
    if (key?.name === "sendBeacon") flag(n, "sendBeacon");
    if (ts.isCallExpression(n) && ((keyOf(unwrap(n.expression))?.name === "open" && isGlobal(unwrap(n.expression).expression)) || free(unwrap(n.expression), "open"))) flag(n, "open()");
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const left = unwrap(n.left);
      const lk = keyOf(left);
      const isLocation = (e) => free(unwrap(e), "location") || (keyOf(unwrap(e))?.name === "location" && (isGlobal(unwrap(e).expression) || nameOf(unwrap(e).expression) === "document"));
      if (isLocation(left) || (lk?.name === "href" && isLocation(left.expression))) flag(n, "a navigation (a write to location)");
    }
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression);
      const k = keyOf(callee);
      if ((k?.name === "assign" || k?.name === "replace") && nameOf(callee.expression) === "location") flag(n, `location.${k.name}()`);
    }
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      const spec = literal(n.moduleSpecifier);
      if (spec !== undefined && /^[a-z][a-z0-9+.-]*:/i.test(spec)) flag(n, "an import with a URL scheme");
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = literal(unwrap(n.arguments[0]));
      if (spec === undefined || !/^(\.\.?\/|@axis\/)/.test(spec)) flag(n, "a dynamic import of anything but a relative or @axis/ literal");
    }
    if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && !(ts.isIdentifier(n.tagName) && /^[A-Z]/.test(n.tagName.text)) && FRAMES.has(n.tagName.getText(sf).replace(/^.*[.:]/, "").toLowerCase())) flag(n, `a <${n.tagName.getText(sf)}> element`);
    if (ts.isCallExpression(n) && (nameOf(n.expression) === "createElement" || nameOf(n.expression) === "createElementNS")) {
      const tag = literal(unwrap(n.arguments[nameOf(n.expression) === "createElementNS" ? 1 : 0]));
      const owner = unwrap(n.expression).expression;
      const onDocument = owner !== undefined && (nameOf(owner) === "document" || nameOf(owner) === "ownerDocument");
      if (tag === undefined && onDocument) flag(n, `document.${nameOf(n.expression)} with a computed tag`);
      else if (tag !== undefined && FRAMES.has(tag.toLowerCase())) flag(n, `${nameOf(n.expression)}("${tag}")`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...new Set(out)];
}
