// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's page line (module-typed.mjs). A module runs in the shell's page, where the page's own channels carry
// authority no module context grants: a window `message` listener sees every port the preload posts, storage and the window's
// relatives are shared, and React keeps its internals on the page's DOM nodes. A module's source may:
// 1. name only the globals in GLOBALS: ECMAScript's own values, the timers, the clock and AbortController. Any other name the default library declares
//    (`window`, `document`, `self`, `globalThis`, `addEventListener`, `onmessage`, `postMessage`, `localStorage`, `top`,
//    `parent`, `opener`, `fetch`, `navigator`, `location`, `MessageChannel` ...) is refused, as a value and as a shorthand;
// 2. never hold a value whose static type is one of the page's own types (PAGE: the window, the document, storage, a port
//    or a channel; and React's AbstractView, the window a React event's `view` is): `e.view`, `el.ownerDocument`, a cast to
//    one of them;
// 3. never enumerate or copy a DOM object (Object.keys/values/entries/getOwnPropertyNames/getOwnPropertySymbols/assign, an
//    object spread, `for...in`) by its own type: React's internals are its DOM nodes' own properties;
// 4. use only the DOM members in DOM_MEMBERS on a DOM node or a DOM or React event, by a member read or a destructuring, never
//    cast a DOM value, and never `.call`/`.apply`/`.bind` a function it does not declare. A node or event the module holds
//    (a ref, an event target) would otherwise lead to the document, the window and React's internals (`el.ownerDocument`,
//    `e.target.getRootNode()`, `el.addEventListener.call(win, ...)`, `Object.entries(el as unknown as object)`).
// Each check judges a value by its static type: a value cast from a type the lint cannot see as the page's is not
// recognised. That is why a cast of a DOM value is refused, and why this is a first line, not the boundary
// (docs/design/renderer-lockdown.md).
// Types are not values: `HTMLElement`, `MouseEvent` and `Window` stay usable in type positions.
import ts from "typescript6";

/** The globals a module may name: ECMAScript's own values (the renderer lockdown freezes them), the timers, the clock and
 * AbortController (the files module cancels its reads). A new one is a reviewed change to this list. */
export const GLOBALS = new Set(["Array", "Boolean", "Date", "Error", "Infinity", "JSON", "Map", "Math", "NaN", "Number", "Object", "Promise", "RegExp", "Set", "String", "WeakMap", "WeakSet", "isFinite", "isNaN", "parseFloat", "parseInt", "clearTimeout", "setTimeout", "performance", "AbortController"]);
/** The page's own types: a value of one is the page's authority (its listeners, storage, relatives and ports). */
export const PAGE = new Set(["Window", "WindowProxy", "globalThis", "Document", "Storage", "Location", "History", "Navigator", "MessagePort", "MessageChannel", "MessageEvent", "BroadcastChannel", "Worker", "SharedWorker", "ServiceWorkerContainer", "IDBFactory", "CacheStorage"]);
/** The DOM members a module may use on a value the DOM library declares (a node, an event, an AbortController, the clock):
 * a reviewed list, the files module's needs (a ref's focus, a read's cancel, the clock). */
export const DOM_MEMBERS = new Set(["abort", "focus", "now", "signal"]);
const BOUND = new Set(["call", "apply", "bind"]);
const ENUMERATE = new Set(["keys", "values", "entries", "getOwnPropertyNames", "getOwnPropertySymbols", "assign"]);
const DOM_FILE = /[\\/]lib\.dom(\.[a-z]+)?\.d\.ts$/;

/** The page rule over one module's Program (`ex`: the exact rule's helpers). */
export function pageRule(checker, program, ex) {
  const { typeOf, reactDecl, declOf, ownDecl } = ex;
  const defaultLib = (d) => d.getSourceFile !== undefined && program.isSourceFileDefaultLibrary(d.getSourceFile());
  const domDecl = (d) => d.getSourceFile !== undefined && DOM_FILE.test(d.getSourceFile().fileName);
  const parts = (t) => (t.isUnionOrIntersection() ? t.types.flatMap(parts) : [t]);
  const symOf = (t) => t.getSymbol() ?? t.aliasSymbol;
  /** The page type a value has (a part of a union or an intersection), if any. */
  const pageType = (t) => parts(t).map(symOf).find((s) => s !== undefined && ((PAGE.has(s.name) && (s.name === "globalThis" || (s.declarations ?? []).some(defaultLib))) || (s.name === "AbstractView" && (s.declarations ?? []).some(reactDecl))))?.name;
  /** A DOM object: a value whose type the DOM library declares (a node, an event, a list), not a primitive. */
  const domObject = (t) => parts(t).some((x) => (x.flags & ts.TypeFlags.Object) !== 0 && ((symOf(x)?.declarations ?? []).some(domDecl)));
  /** A DOM value: a node, an event or a list the DOM library declares, or a React event (its target and view are the DOM's). */
  const domValue = (t) => parts(t).some((x) => { const s = symOf(x); const ds = s?.declarations ?? []; return (x.flags & ts.TypeFlags.Object) !== 0 && s !== undefined && (ds.some(domDecl) || (/Event$/.test(s.name) && ds.some(reactDecl))); });
  const literal = (a) => ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a) || ts.isNumericLiteral(a);
  /** The global a name resolves to (a value the default library declares, or `globalThis`), else undefined. */
  const globalOf = (id) => {
    const s = ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
    if (s === undefined) return undefined;
    const ds = s.declarations ?? [];
    return (ds.length === 0 ? id.text === "globalThis" : ds.every(defaultLib)) ? id.text : undefined;
  };
  const valueName = (n) => ts.isIdentifier(n) && !ts.isPartOfTypeNode(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && (ts.isExpressionNode(n) || (ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n));
  const VALUES = [ts.isPropertyAccessExpression, ts.isElementAccessExpression, ts.isCallExpression, ts.isNewExpression, ts.isAsExpression, ts.isTypeAssertionExpression, ts.isSatisfiesExpression, ts.isNonNullExpression];
  const enumerated = (n) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === "Object" && ENUMERATE.has(n.expression.name.text) && globalOf(n.expression.expression) !== undefined) return n.arguments.slice(n.expression.name.text === "assign" ? 1 : 0, n.expression.name.text === "assign" ? undefined : 1);
    if (ts.isSpreadAssignment(n)) return [n.expression];
    if (ts.isForInStatement(n)) return [n.expression];
    return [];
  };
  /** Undefined unless `n` names a global outside GLOBALS, holds a page value or enumerates a DOM object; else why. */
  function pageAt(n) {
    if (valueName(n)) {
      const g = globalOf(n);
      if (g !== undefined && !GLOBALS.has(g)) return `${g}, a global a module may not name`;
    }
    if ((VALUES.some((is) => is(n)) || valueName(n)) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
      const p = pageType(typeOf(n));
      if (p !== undefined) return `a value of the page's own type ${p} in a module`;
    }
    if (enumerated(n).some((a) => domObject(typeOf(a)))) return "a DOM object enumerated or copied in a module";
    // The DOM's members are a closed list: a held node or event (a ref, an event target) is no path to the document.
    const member = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isElementAccessExpression(n) && literal(n.argumentExpression) ? n.argumentExpression.text : undefined;
    if (member !== undefined && !DOM_MEMBERS.has(member) && domValue(typeOf(n.expression))) return `the DOM member ${member} used in a module`;
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && domValue(typeOf(n.parent))) return "a DOM value destructured in a module";
    if ((ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) && domValue(typeOf(n.expression))) return "a cast of a DOM value in a module";
    if (ts.isPropertyAccessExpression(n) && BOUND.has(n.name.text) && typeOf(n.expression).getCallSignatures().length > 0) {
      const target = ts.isPropertyAccessExpression(n.expression) ? n.expression.name : n.expression;
      if (!ownDecl(declOf(target))) return `${n.name.text} on a function the module does not declare`;
    }
    return undefined;
  }
  return { pageAt };
}
