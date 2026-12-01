// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's React elements (module-typed.mjs). A JSX element keeps its props: `<View ctx={ctx} />` is allowed
// (module-typed-exact.mjs, place 2), but its type, JSX.Element, says nothing of them, so the element must not become a value
// the module can read. A JSX element whose attributes (or a child element's) carry a value that holds the daemon ("a carrying
// element") may stand only:
// - as a JSX child of an intrinsic element, a fragment or a React component (never of the module's own component, which would
//   receive it as `children`), through `?:` branches, `&&`, `||`, `??` and parentheses;
// - as the returned value (an arrow's body or a `return`) of a route callback, or of a component the module only renders:
//   a function every reference to which is a JSX tag, createElement's component, or an import or export of it (a function
//   the module calls itself would hand the element back to it).
// And on any React element value in a module (JSX.Element, ReactElement, ReactPortal), a member read or a destructuring
// (`.props`) is refused, as are React's isValidElement, cloneElement and Children.
import ts from "typescript6";

const ELEMENT_TYPES = new Set(["Element", "ReactElement", "ReactPortal"]);
const ELEMENT_APIS = new Set(["isValidElement", "cloneElement", "Children"]);

/** The React element rule over one module's Program (`ex`: the exact rule's helpers). */
export function reactRule(checker, kinds, ex, files) {
  const { typeOf, isHolder, reactDecl, declOf, ownDecl, ownCreate, routeCallback, constFn } = ex;
  const holds = (n) => { const t = typeOf(n); return isHolder(t) || kinds.holds(t); };
  const isElement = (n) => ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n);
  const opening = (n) => (ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : undefined);
  const memo = new Map();
  /** Whether the element's attributes, or a child element's, carry a holder. */
  const carries = (n) => {
    if (memo.has(n)) return memo.get(n);
    memo.set(n, false);
    const o = opening(n);
    let r = o !== undefined && o.attributes.properties.some((a) => (ts.isJsxSpreadAttribute(a) ? holds(a.expression) : a.initializer !== undefined && holds(ts.isJsxExpression(a.initializer) ? a.initializer.expression ?? a.initializer : a.initializer)));
    const kids = (k) => { let f = false; const go = (c) => { if (f) return; if (isElement(c) && carries(c)) f = true; else if (!isElement(c)) ts.forEachChild(c, go); }; ts.forEachChild(k, go); return f; };
    if (!r && (ts.isJsxElement(n) || ts.isJsxFragment(n))) r = n.children.some((c) => (isElement(c) ? carries(c) : kids(c)));
    memo.set(n, r);
    return r;
  };
  // Every reference to every symbol in the module's files, once: a component is used as a tag, never called.
  let refs;
  const refsOf = (sym) => {
    if (refs === undefined) {
      refs = new Map();
      const visit = (n) => {
        if (ts.isIdentifier(n)) {
          const at = checker.getSymbolAtLocation(n);
          const s = at !== undefined && (at.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(at) : at;
          if (s !== undefined) refs.set(s, [...(refs.get(s) ?? []), n]);
        }
        ts.forEachChild(n, visit);
      };
      files.forEach(visit);
    }
    return refs.get(sym) ?? [];
  };
  const asTag = (id) => {
    const p = id.parent;
    if ((ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p) || ts.isJsxClosingElement(p)) && p.tagName === id) return true;
    if (ts.isCallExpression(p) && ownCreate(p) && p.arguments[0] === id) return true;
    return ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || (ts.isFunctionDeclaration(p) && p.name === id) || (ts.isVariableDeclaration(p) && p.name === id);
  };
  /** A function the module only renders: declared by name (a function or a const function), every reference a tag. */
  const renderedOnly = (fn) => {
    const decl = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(fn.parent) && constFn(fn.parent) ? fn.parent : undefined;
    if (decl === undefined || decl.name === undefined || !ownDecl(decl)) return false;
    const sym = checker.getSymbolAtLocation(decl.name);
    return sym !== undefined && refsOf(sym).every(asTag);
  };
  /** Climbs through the value-preserving parents (parentheses, a `?:` branch, `&&`, `||`, `??`). */
  const climb = (n) => {
    let o = n;
    for (;;) {
      const p = o.parent;
      if (ts.isParenthesizedExpression(p) || (ts.isConditionalExpression(p) && p.condition !== o) || (ts.isBinaryExpression(p) && p.right === o && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind))) o = p;
      else return o;
    }
  };
  /** Undefined when the carrying element `n` stands in a place allowed above; else why not. */
  function elementAt(n) {
    const o = climb(n);
    let p = o.parent;
    if (ts.isJsxExpression(p)) p = p.parent;
    if (ts.isJsxElement(p) || ts.isJsxFragment(p)) {
      const tag = ts.isJsxElement(p) ? p.openingElement.tagName : undefined;
      const own = tag !== undefined && ownDecl(declOf(tag));
      return own ? "a JSX element carrying the context as a child of the module's own component" : undefined;
    }
    if (ts.isArrowFunction(p) && p.body === o) return routeCallback(p) || renderedOnly(p) ? undefined : "a JSX element carrying the context returned by a function the module calls";
    if (ts.isReturnStatement(p)) {
      let f = p.parent;
      while (f !== undefined && !ts.isFunctionLike(f)) f = f.parent;
      return f !== undefined && (routeCallback(f) || renderedOnly(f)) ? undefined : "a JSX element carrying the context returned by a function the module calls";
    }
    return "a JSX element carrying the context outside a returned value or a JSX child";
  }
  /** A React element type (React's own declarations): JSX.Element, ReactElement, ReactPortal. */
  // React's global.d.ts also declares an empty global `Element` (merged with the DOM's): JSX.Element is the one in a JSX namespace.
  const inJsx = (d) => ts.isModuleBlock(d.parent) && d.parent.parent.name.text === "JSX";
  const elementType = (t) => (t.isUnion() ? t.types : [t]).some((x) => { const s = x.aliasSymbol ?? x.getSymbol(); return s !== undefined && ELEMENT_TYPES.has(s.name) && (s.declarations ?? []).some((d) => reactDecl(d) && (s.name !== "Element" || inJsx(d))); });
  /** Undefined unless `n` reads into a React element or names React's element APIs. */
  function readAt(n) {
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && elementType(typeOf(n.expression))) return "a member of a React element read in a module";
    if (ts.isVariableDeclaration(n) && !ts.isIdentifier(n.name) && n.initializer !== undefined && elementType(typeOf(n.initializer))) return "a React element destructured in a module";
    if (ts.isIdentifier(n) && ELEMENT_APIS.has(n.text)) {
      const d = declOf(n);
      if (d !== undefined && reactDecl(d)) return `React's ${n.text} used in a module`;
    }
    return undefined;
  }
  return { isElement, carries, elementAt, readAt };
}
