// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The own shell's renderer boundary (OS-20 part 1, ADR 0011 Decision 5), checked on the TypeScript syntax tree of every
// renderer-side file. test/packages/renderer-boundary.test.mjs runs the rules on the real tree; renderer-boundary-evasions
// runs every evasion the rules know and the negatives; scripts/mutation/renderer-rules.mjs
// mutates the rules themselves. Every scan first requires the file to parse without errors.
//
//   R1 preload and ports (this file): only PORT_MODULES (the bridge and its import-free handoff module) may reach the preload's
//      `axis` global or a message port. The page's global object is `window`, `globalThis`, `self`, `top`, `parent` or
//      `frames` when no non-ambient binding of an enclosing scope declares that name, `win` always (the shell's name for a
//      received window), any of these on it, and `.defaultView` or `.contentWindow` on any object (`.view` too, for reads).
//      Refused: the global object used as anything but the object of a member read, `typeof`'s operand or a side of a
//      comparison (so no alias, argument, element, property value, default, branch or assignment carries it under another
//      name; only WINDOW_HOLDERS, the renderer entry's call to installKeyboard, passes it to a call); `axis` read on it by dot or literal bracket
//      through any wrapper, any computed key on it, and reflection on it or on navigator, location or document
//      (`Reflect.*`, `Object.keys`, `Object.assign`, `Object.getOwnPropertyDescriptor(s)` and the like); a bare `axis`
//      that no enclosing scope declares; an ambient declaration (`declare`, `declare global`) of any page name these rules
//      read, or an ambient interface member `axis`; `this` outside a method, accessor, constructor or class body;
//      `postMessage`, `onmessage` and `onmessageerror` in any spelling; `addEventListener` for "message" or
//      "messageerror" or a computed event, called bare, by bracket, or through call, apply or bind, or taken as a value;
//      `new` MessageChannel, BroadcastChannel, Worker or SharedWorker and `navigator.serviceWorker`; electron (import,
//      export, `import =`, dynamic import), ipcRenderer and any require. @axis/protocol is imported for types only (a value
//      import would bring the zod schemas into the renderer bundle). The renderer bundle also starts with "use strict"
//      (apps/desktop/scripts/bundle.mjs, pinned by apps/desktop/test/bundle.test.mjs), so a plain function's `this` is
//      undefined at run time too.
//   R4 no network and no navigation from the renderer (this file): fetch, XMLHttpRequest, WebSocket, EventSource,
//      WebTransport, RTCPeerConnection, importScripts, Audio and sendBeacon in any spelling, destructuring from
//      navigator, location or document included; `open()` on the global or bare; a write to `location` or its `href`,
//      `location.assign` and `location.replace` (`location.hash` is the router's and stays allowed); an import whose
//      specifier has a URL scheme, and a dynamic import of anything but a relative or `@axis/` literal; the elements
//      iframe, frame, frameset, webview, object, embed, portal, applet, script, base, link and meta, in JSX or through
//      createElement(NS), an http-equiv attribute, and document.createElement(NS) with a computed tag.
//   R2 HTML, code and URL sinks: scripts/lint/renderer-sinks.mjs.   R3 daemon free text: scripts/lint/reader-fields.mjs.
//
// Limits, stated exactly. These are syntax rules without types and without data flow. A global object reaches these
// rules only under the names and spellings above: one a function returns (a call result such as `getWin()`), or one
// reached through a property chain of an object of unknown origin other than `.defaultView`, `.contentWindow` and
// `.view`, is not followed; that includes an event's `currentTarget` or `target` in a listener registered on the global
// (`window.addEventListener("resize", (e) => e.currentTarget.axis)`), which no runtime layer covers either. A type-only
// import binds nothing, like an ambient declaration (the renderer type check refuses its name as a value, TS2693). A key built at run time is caught where the read is on a recognised global (a computed key
// there is refused outright), not on an object of unknown origin. An `axis` declared in an enclosing scope exempts that
// scope only; an ambient declaration exempts nothing. Not seen, and left to the runtime layers: media elements other
// than `new Audio` (`<audio>`, `<video>`, `<img>` with a remote URL), `Object.assign` on an element's location-like
// property, and style `url()`. The runtime layers behind these pins are CSP (`default-src 'none'`, `connect-src 'none'`,
// `frame-src 'none'`, `img-src 'self'`, `script-src 'self'`, `worker-src 'self'`), Trusted Types, and main's denial of
// navigation and window.open; nothing at run time limits which renderer module reaches the preload global, so R1 is the
// enforcement.
import ts from "typescript6";
import { collector, globals, isAmbient, isLocal, isValueUse, inType, keyOf, literal, parse, scopesDeclaring, unwrap } from "./renderer-ast.mjs";

export { scanSinks } from "./renderer-sinks.mjs";
export { READER_CHECKED_FIELDS, READER_TEXT_FIELDS, scanReaderFields } from "./reader-fields.mjs";

/**
 * The one file that may reach the preload global or a message port: the renderer's bridge (OS-9 created it for the project
 * actions; the connect path, OS-3.2b, extends it and adds no second entry).
 */
export const PORT_MODULES = Object.freeze(["apps/desktop/renderer/data/bridge.ts", "apps/desktop/renderer/data/handoff.ts"]);

const PORT_KEYS = new Set(["postMessage", "onmessage", "onmessageerror"]);
const MESSAGE_EVENTS = new Set(["message", "messageerror"]);
const PORT_CONSTRUCTORS = new Set(["MessageChannel", "BroadcastChannel", "Worker", "SharedWorker"]);
const REFLECT = new Set(["get", "getOwnPropertyDescriptor", "ownKeys", "has", "apply", "set", "defineProperty"]);
const OBJECT_READS = new Set(["getOwnPropertyDescriptor", "getOwnPropertyDescriptors", "getOwnPropertyNames", "keys", "values", "entries", "assign", "defineProperty", "getPrototypeOf"]);
const NETWORK = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "WebTransport", "RTCPeerConnection", "importScripts", "Audio"]);
const FRAMES = new Set(["iframe", "frame", "frameset", "webview", "object", "embed", "portal", "applet", "script", "base", "link", "meta"]);
/** Names an ambient declaration may not type in a renderer file: the page's own, which the declaration would hide from the rules. */
const PROTECTED = new Set(["axis", "eval", "Function", "open", "location", "navigator", "document", "addEventListener", "removeEventListener", ...PORT_KEYS, ...NETWORK, ...PORT_CONSTRUCTORS, "window", "globalThis", "self", "top", "parent", "frames", "sendBeacon"]);
/** The page objects whose destructured members reach the network or navigation. */
const PAGE_OBJECTS = new Set(["navigator", "location", "document"]);
/** Where the global object may be passed as a value: the renderer's entries (the production one and the development one,
 * OS-8) hand `window` to the keyboard driver only, whose parameter `win` the rules always treat as the global. */
export const WINDOW_HOLDERS = Object.freeze({ "apps/desktop/renderer/main.tsx": Object.freeze(["installKeyboard"]), "apps/desktop/renderer/dev-main.tsx": Object.freeze(["installKeyboard"]) });
const mayHoldWindow = (file, call) => ts.isIdentifier(call.expression) && (WINDOW_HOLDERS[file] ?? []).includes(call.expression.text);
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

/** The node a value sits in once parentheses and type wrappers are skipped, and the wrapped node itself. */
const wrapped = (n) => {
  let c = n;
  while (c.parent !== undefined && (ts.isParenthesizedExpression(c.parent) || ts.isAsExpression(c.parent) || ts.isSatisfiesExpression(c.parent) || ts.isNonNullExpression(c.parent) || ts.isTypeAssertionExpression(c.parent))) c = c.parent;
  return c;
};
const outer = (n) => wrapped(n).parent;
/** Whether `n` is used as the object of a member read or call, `typeof`'s operand or a side of a comparison: not as a value. */
function memberObject(n) {
  const c = wrapped(n);
  const p = c.parent;
  if (p === undefined) return true;
  if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === c) return true;
  if (ts.isTypeOfExpression(p) || ts.isTypeQueryNode(p) || ts.isExpressionWithTypeArguments(p)) return true;
  if (ts.isBinaryExpression(p) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(p.operatorToken.kind)) return true;
  if (ts.isBinaryExpression(p) && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment && p.left === c) return true; // written, not read
  return false;
}
/** Whether `this` here is not bound by a method, accessor, constructor, class body or class field: a plain function's or the file's. */
function sloppyThis(n) {
  for (let p = n.parent; p !== undefined; p = p.parent) {
    if (ts.isArrowFunction(p)) continue;
    if (ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isConstructorDeclaration(p) || ts.isClassStaticBlockDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isClassLike(p)) return false;
    if (ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isSourceFile(p)) return true;
  }
  return true;
}

/** R1 and R4 for one file. */
export function scanPortReach(file, text) {
  const { sf, errors } = parse(file, text);
  const { out, flag } = collector(file, sf);
  out.push(...errors);
  const scopes = new Map();
  const free = (n, name) => freeRef(sf, n, name, scopes);
  const g = globals(sf);
  const pageObject = (e) => g.is(e) || PAGE_OBJECTS.has(nameOf(e) ?? "");
  const visit = (n) => {
    // The preload global and computed or reflective reads of the global object.
    const key = keyOf(n);
    if (key !== undefined && g.reads(n.expression)) {
      if (key.name === "axis") flag(n, "the preload's axis global");
      else if (key.computed) flag(n, "a computed key on the global object");
    }
    // A computed key on the page's other objects: `document["default" + "View"]` would reach the global by a name built at
    // run time. A member read on them by name stays allowed.
    if (key?.computed === true && (PAGE_OBJECTS.has(nameOf(unwrap(n.expression)) ?? "") || keyOf(unwrap(n.expression))?.name === "ownerDocument")) flag(n, "a computed key on document, navigator, location or ownerDocument");
    if (free(n, "axis")) flag(n, "the preload's axis global, bare");
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression);
      const k = keyOf(callee);
      const owner = k === undefined ? undefined : nameOf(callee.expression);
      if (k?.name !== undefined && ((owner === "Reflect" && REFLECT.has(k.name)) || (owner === "Object" && OBJECT_READS.has(k.name))) && n.arguments.some((a) => pageObject(a))) flag(n, `${owner}.${k.name} on the global object`);
    }
    if (ts.isVariableDeclaration(n) && n.initializer !== undefined && g.is(n.initializer)) flag(n, ts.isIdentifier(n.name) ? "the global object aliased" : "the global object destructured");
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && g.is(n.right) && !g.is(n.left)) flag(n, "the global object aliased");
    if (ts.isWithStatement(n)) flag(n, "a with statement");
    // The global object only as the object of a member read: as any other value (an argument, an element, a property
    // value, a default, a branch, the right side of any assignment) it could reach the rules under another name.
    if ((ts.isIdentifier(n) || keyOf(n) !== undefined) && (!ts.isIdentifier(n) || (isValueUse(n) && !inType(n))) && g.is(n) && !memberObject(n) && !(ts.isCallExpression(outer(n)) && outer(n).arguments.includes(wrapped(n)) && mayHoldWindow(file, outer(n)))) flag(n, "the global object used as a value");
    // `this` outside a method is the global object in sloppy code. The renderer bundle is an ES module now (strict, so
    // `this` there is undefined), but a source file may still be loaded another way, so the rule stays.
    if (n.kind === ts.SyntaxKind.ThisKeyword && sloppyThis(n)) flag(n, "this outside a method or class");
    // Ambient declarations: erased at build time, they would only hide a page name from these rules.
    if ((ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isModuleDeclaration(n)) && n.name !== undefined && ts.isIdentifier(n.name) && PROTECTED.has(n.name.text) && isAmbient(n)) flag(n, `an ambient declaration of ${n.name.text}`);
    if ((ts.isPropertySignature(n) || ts.isMethodSignature(n)) && n.name !== undefined && (nameOf(n.name) === "axis" || (ts.isComputedPropertyName(n.name) && [undefined, "axis"].includes(literal(unwrap(n.name.expression))))) && ts.isInterfaceDeclaration(n.parent) && isAmbient(n.parent)) flag(n, "a type for the preload's axis global");
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && ts.isVariableDeclaration(n.parent.parent) && n.parent.parent.initializer !== undefined && pageObject(unwrap(n.parent.parent.initializer))) {
      const k = nameOf(n.propertyName ?? n.name) ?? "";
      if (NETWORK.has(k) || k === "sendBeacon" || k === "open" || k === "href" || k === "assign" || k === "replace") flag(n, `${k}, destructured from a page object`);
    }
    if (ts.isJsxAttribute(n) && n.name.getText(sf).toLowerCase() === "httpequiv") flag(n, "an http-equiv attribute");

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
    if (key?.name !== undefined && NETWORK.has(key.name) && g.reads(n.expression)) flag(n, key.name);
    for (const name of NETWORK) if (free(n, name)) flag(n, name);
    if (key?.name === "sendBeacon") flag(n, "sendBeacon");
    if (ts.isCallExpression(n) && ((keyOf(unwrap(n.expression))?.name === "open" && g.reads(unwrap(n.expression).expression)) || free(unwrap(n.expression), "open"))) flag(n, "open()");
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const left = unwrap(n.left);
      const lk = keyOf(left);
      const isLocation = (e) => free(unwrap(e), "location") || (keyOf(unwrap(e))?.name === "location" && (g.reads(unwrap(e).expression) || nameOf(unwrap(e).expression) === "document"));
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
