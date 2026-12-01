// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's smallest capability (module-typed.mjs): a value that holds the daemon has one of TWO EXACT types,
// identified by symbol, never by structure: the SDK's `ModuleContext`, or `Pick<ModuleContext, "daemon">` (the default
// lib's Pick, with "daemon" alone). Such a value ("a holder") may stand only:
// 1. as a function parameter declared with one of the two (or a destructured props parameter whose holding properties are
//    exactly one of the two);
// 2. as an argument to the module's own function or constructor WITH A BODY whose parameter is declared with one of the two
//    (a signature without a body, an overload, an interface method or a function-typed variable could run an implementation
//    that declares it wider); or as a JSX attribute, or a `createElement` props property, of the module's own component whose
//    prop is one of the two;
// 3. as the receiver chain `x.daemon.request(<lit>, <lit>, ...)`, or `x.<member>.<method>(...)` with the member and the
//    method declared inside the SDK's ModuleContext and a result that does not hold the daemon;
// 4. in a React hook's dependency array, by name;
// 5. in inspection: `===`, `!==`, `==`, `!=`, `!`, `typeof`.
// Parentheses pass a value through. Anything else (an assignment, a return, a literal element, a field, state, a cast, a
// spread, a library call) is refused. A closure that captures a holder parameter is not a flow: every use inside it is held
// to the same five places.
// The second layer, fail closed: every declaration whose type STRUCTURALLY holds the daemon (module-typed-kinds.mjs: a
// variable, field, property, binding, return, type alias, interface, class, type parameter, overload) is refused unless it is
// one of the places above. Two values that hold it without being a holder are allowed: the module's own function or
// component named as a callee or as `createElement`'s component, and a route callback (an arrow or function passed directly to
// a ModuleContext method, `ctx.bind.route(id, () => createElement(View, { ctx }))`) returning that call.
import ts from "typescript6";

const K = ts.SyntaxKind;
const HOOKS = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect", "useMemo", "useCallback"]);
const INSPECT = new Set([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken]);

/** The parent kinds a holder's position is decided for (the rest refuse it); the completeness test reads this. */
export const DECIDED = Object.freeze(new Set([
  K.ParenthesizedExpression, K.PropertyAccessExpression, K.CallExpression, K.NewExpression, K.JsxExpression,
  K.ShorthandPropertyAssignment, K.PropertyAssignment, K.ArrayLiteralExpression, K.BinaryExpression, K.PrefixUnaryExpression,
  K.TypeOfExpression,
]));

const NAMES = new Map();
for (const n of Object.keys(ts.SyntaxKind)) if (!/^(First|Last)/.test(n) && !NAMES.has(ts.SyntaxKind[n])) NAMES.set(ts.SyntaxKind[n], n);
/** A kind's own name (ts.SyntaxKind maps some values to a First/Last marker as well). */
export const kindName = (k) => NAMES.get(k) ?? String(k);

const within = (n, outer) => { for (let x = n; x !== undefined; x = x.parent) if (x === outer) return true; return false; };
const lit = (a) => a !== undefined && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a));
const through = (n) => { let o = n; while (o.parent !== undefined && ts.isParenthesizedExpression(o.parent)) o = o.parent; return o; };

/** The rule over one module's Program: the identification of the two exact types and the deciders the scan calls. */
export function exactRule(checker, program, kinds, ctxDecl, dirs) {
  const { srcDir, reactDir } = dirs;
  const ctxType = checker.getDeclaredTypeOfSymbol(checker.getSymbolAtLocation(ctxDecl.name));
  const daemonType = checker.getTypeOfSymbol(ctxType.getProperty("daemon"));
  const typeOf = (n) => checker.getTypeAtLocation(n);
  const isPick = (t) => {
    const s = t.aliasSymbol;
    const args = t.aliasTypeArguments ?? [];
    const d = s?.declarations?.[0];
    return s?.name === "Pick" && d !== undefined && program.isSourceFileDefaultLibrary(d.getSourceFile()) && args.length === 2 && args[0] === ctxType && (args[1].flags & ts.TypeFlags.StringLiteral) !== 0 && args[1].value === "daemon";
  };
  const isExact = (t) => t === ctxType || isPick(t);
  const nullish = (t) => (t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0;
  const parts = (t) => (t.isUnion() ? t.types : [t]);
  /** Exactly one of the two, optionally with undefined or null (an optional parameter). */
  const exactish = (t) => { const p = parts(t).filter((x) => !nullish(x)); return p.length === 1 && isExact(p[0]); };
  const isHolder = (t) => parts(t).some(isExact);
  const isDaemon = (t) => parts(t).some((x) => x === daemonType);
  // A synthetic declaration (an intrinsic JSX element's signature) has no source file: it is nobody's own.
  const fileOf = (d) => (d === undefined ? undefined : d.getSourceFile?.());
  const ownDecl = (d) => fileOf(d)?.fileName.startsWith(srcDir) === true;
  const inCtx = (d) => d !== undefined && within(d, ctxDecl);
  // React's own declarations, by folder (TypeScript marks every file under node_modules as an external library, however it
  // is imported, so the folder says all).
  const reactDecl = (d) => fileOf(d)?.fileName.startsWith(reactDir) === true;
  const declOf = (e) => {
    const at = checker.getSymbolAtLocation(e);
    const s = at !== undefined && (at.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(at) : at;
    return s?.valueDeclaration ?? s?.declarations?.[0];
  };
  const withBody = (d) => d !== undefined && (ts.isFunctionLike(d) && "body" in d && d.body !== undefined);
  /** `const f = (...) => ...` (or a function expression): the binding can never be given another value, so it is the function. */
  const constFn = (d) => d !== undefined && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && (ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) !== 0 && d.initializer !== undefined && (ts.isArrowFunction(ts.skipParentheses(d.initializer)) || ts.isFunctionExpression(ts.skipParentheses(d.initializer)));
  /** A function or class the module declares, with a body (a component, a helper, a constructor), or a `const` function. */
  const ownImpl = (d) => ownDecl(d) && (withBody(d) || ts.isClassDeclaration(d) || constFn(d));
  /** `createElement(<own component>, props)` from react. */
  const ownCreate = (call) => ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === "createElement" && reactDecl(checker.getResolvedSignature(call)?.declaration) && call.arguments.length >= 1 && ownImpl(declOf(call.arguments[0]));
  /** A function passed directly as the component of `x.bind.route(id, fn)` or `x.bind.section(id, fn)` (the SDK's): a route
   * callback. A function handed to any other method (an intent, a command) is not: its result would leave the module. */
  const routeCallback = (fn) => {
    if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false;
    const o = through(fn);
    const call = o.parent;
    if (!ts.isCallExpression(call) || call.arguments[1] !== o || !ts.isPropertyAccessExpression(call.expression)) return false;
    const m = call.expression;
    return (m.name.text === "route" || m.name.text === "section") && ts.isPropertyAccessExpression(m.expression) && m.expression.name.text === "bind" && inCtx(declOf(m.expression.name)) && inCtx(declOf(m.name));
  };
  /** Where an own `createElement` may stand: the body or a returned value of a route callback (through `?:` branches). */
  const inRouteResult = (n) => {
    let o = n;
    for (;;) {
      const p = o.parent;
      if (ts.isParenthesizedExpression(p) || (ts.isConditionalExpression(p) && p.condition !== o)) o = p;
      else break;
    }
    const p = o.parent;
    if (ts.isArrowFunction(p) && p.body === o) return routeCallback(p);
    if (ts.isReturnStatement(p)) { for (let f = p.parent; f !== undefined; f = f.parent) if (ts.isFunctionLike(f)) return routeCallback(f); }
    return false;
  };
  const requestReceiver = (o) => {
    const up = o.parent;
    return ts.isPropertyAccessExpression(up) && up.expression === o && up.name.text === "request" && ts.isCallExpression(up.parent) && up.parent.expression === up && lit(up.parent.arguments[0]) && lit(up.parent.arguments[1]);
  };
  const hookDeps = (arr) => ts.isArrayLiteralExpression(arr) && ts.isCallExpression(arr.parent) && arr.parent.arguments.includes(arr) && ts.isIdentifier(arr.parent.expression) && HOOKS.has(arr.parent.expression.text) && reactDecl(checker.getResolvedSignature(arr.parent)?.declaration);

  /** Undefined when the holder `n` (one of the two types) stands in one of the five places; else why not. */
  function holderAt(n) {
    const o = through(n);
    const p = o.parent;
    const refuse = `a value that holds the daemon in a place the rule does not allow (${kindName(p.kind)})`;
    if (ts.isPropertyAccessExpression(p) && p.expression === o) {
      // `x.<member>.<method>(...)`, both declared in the SDK's ModuleContext (`x.daemon.request(...)` among them: the daemon
      // value is decided itself, requestReceiver). A holder's only other members are Object's, whose methods are not the SDK's.
      const method = p.parent;
      const ok = ts.isPropertyAccessExpression(method) && method.expression === p && inCtx(declOf(method.name)) && ts.isCallExpression(method.parent) && method.parent.expression === method && !kinds.holds(typeOf(method.parent));
      return ok ? undefined : "a member of a holder read other than as x.daemon.request or an SDK method call";
    }
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(o)) {
      const d = checker.getResolvedSignature(p)?.declaration;
      const i = p.arguments.indexOf(o);
      const param = ownImpl(d) && d.parameters !== undefined ? d.parameters[i] : undefined;
      return param !== undefined && exactish(typeOf(param.name)) ? undefined : "an argument that is not a ModuleContext or Pick<ModuleContext, \"daemon\"> parameter of the module's own function";
    }
    if (ts.isJsxExpression(p) && ts.isJsxAttribute(p.parent)) {
      const tag = p.parent.parent.parent;
      const ct = checker.getContextualType(o);
      return ownImpl(checker.getResolvedSignature(tag)?.declaration) && ct !== undefined && exactish(ct) ? undefined : "a JSX attribute that is not a ModuleContext prop of the module's own component";
    }
    if (ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p)) {
      const obj = p.parent;
      const call = obj.parent;
      const name = p.name.text;
      const ct = ownCreate(call) ? checker.getContextualType(obj) : undefined; // its props: a child that is an object does not type-check
      const props = ct === undefined ? undefined : checker.getNonNullableType(ct);
      const prop = props === undefined ? undefined : checker.getPropertyOfType(props, name);
      return prop !== undefined && exactish(checker.getTypeOfSymbol(prop)) ? undefined : "a property that is not a ModuleContext prop of the module's own component";
    }
    if (ts.isArrayLiteralExpression(p)) return hookDeps(p) && ts.isIdentifier(o) ? undefined : "an array element (only a React hook's dependency, by name)";
    if (ts.isBinaryExpression(p) && INSPECT.has(p.operatorToken.kind)) return undefined;
    if (ts.isPrefixUnaryExpression(p) && p.operator === K.ExclamationToken) return undefined;
    if (ts.isTypeOfExpression(p)) return undefined;
    return refuse;
  }

  /** A value that holds the daemon without being a holder: allowed only as named in the header. */
  function otherAt(n) {
    const o = through(n);
    const p = o.parent;
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === o && ownImpl(declOf(o))) return undefined;
    if (ownCreate(p) && p.arguments[0] === o) return undefined;
    if (ownCreate(n) && inRouteResult(n)) return undefined;
    if ((ts.isConditionalExpression(n) || ts.isParenthesizedExpression(n)) && inRouteResult(n)) return undefined; // its branches are decided themselves
    if (hookDeps(n)) return undefined; // a hook's dependency array as a whole: its holders are decided by name
    if (ts.isObjectLiteralExpression(n) && ownCreate(o.parent) && inRouteResult(o.parent)) return undefined;
    if (routeCallback(n)) return undefined;
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(o.parent) && o.parent.initializer === o && constFn(o.parent)) return undefined;
    return "a value whose type holds the daemon other than as ModuleContext or Pick<ModuleContext, \"daemon\">";
  }

  /** The second layer: a declaration whose type holds the daemon, outside the places allowed. */
  function declaration(n) {
    if (ts.isParameter(n)) {
      if (ts.isIdentifier(n.name)) return exactish(typeOf(n.name)) || !kinds.holds(typeOf(n.name)) ? undefined : "a parameter whose type holds the daemon other than as ModuleContext or Pick<ModuleContext, \"daemon\">";
      if (!kinds.holds(typeOf(n.name))) return undefined;
      const fn = n.parent;
      if (!ts.isObjectBindingPattern(n.name) || !withBody(fn)) return "a destructured parameter that holds the daemon other than as props";
      for (const e of n.name.elements) if (kinds.holds(typeOf(e.name)) && !(ts.isIdentifier(e.name) && exactish(typeOf(e.name)))) return "a props parameter whose holding property is not exactly ModuleContext or Pick<ModuleContext, \"daemon\">";
      return undefined;
    }
    if (ts.isBindingElement(n)) {
      // A parameter's own pattern was checked with the parameter; a binding anywhere else may not hold the daemon.
      return ts.isParameter(n.parent.parent) || !kinds.holds(typeOf(n.name)) ? undefined : "a destructured binding that holds the daemon";
    }
    // A member of an interface the module declares (a type literal is a type position: the scan never walks into it, and a
    // props parameter's type is decided with the parameter).
    if (ts.isPropertySignature(n)) return kinds.holds(typeOf(n)) ? "a property type that holds the daemon" : undefined;
    if (constFn(n)) return undefined; // the function itself: its parameters and its return are checked as a function's
    if (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)) {
      return kinds.holds(typeOf(n.name)) ? "a variable, field or accessor whose type holds the daemon" : undefined;
    }
    if (ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isClassDeclaration(n) || ts.isClassExpression(n) || ts.isTypeParameterDeclaration(n)) {
      const t = checker.getDeclaredTypeOfSymbol(checker.getSymbolAtLocation(n.name ?? n) ?? checker.getTypeAtLocation(n).symbol);
      return t !== undefined && kinds.holds(t) ? "a type, interface, class or type parameter in the module that holds the daemon" : undefined;
    }
    if (ts.isFunctionLike(n) && !ts.isFunctionTypeNode(n) && !ts.isConstructorTypeNode(n) && !ts.isCallSignatureDeclaration(n) && !ts.isConstructSignatureDeclaration(n) && !ts.isIndexSignatureDeclaration(n)) {
      if (!withBody(n) && n.parameters.some((q) => kinds.holds(typeOf(q.name)))) return "an overload or bodiless signature that takes the daemon";
      const sig = checker.getSignatureFromDeclaration(n);
      if (sig !== undefined && kinds.holds(checker.getReturnTypeOfSignature(sig)) && !routeCallback(n)) return "a function that returns a value holding the daemon";
    }
    return undefined;
  }

  return { isHolder, isDaemon, holderAt, otherAt, declaration, requestReceiver, typeOf, reactDecl, declOf, ownDecl, ownCreate, routeCallback, constFn };
}
