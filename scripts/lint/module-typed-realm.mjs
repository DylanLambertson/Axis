// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's first line on the realm (module-typed.mjs). A module runs in the shell's page: rewriting a
// JavaScript intrinsic (`Promise.prototype.then = ...`) or a shared DOM object (`window.addEventListener = ...`) would reach
// every caller of it, the shell's own among them. Until the renderer freezes its intrinsics (docs/design/renderer-lockdown.md),
// a module's source may not:
// 1. write (`=`, a compound assignment, `++`/`--`, `delete`, a destructuring assignment's or a `for...in/of` head's target):
//    a. to a name the module does not declare (a global: `Promise = ...`, `onclick = ...`);
//    b. to a place whose base is not the module's own (its leftmost name declared outside the module's src, or a call);
//    c. to a member a library declares as a method or with a callable type (`el.addEventListener = ...`, `el.onclick = ...`),
//       on any base, by the base's type before or after a cast;
//    The lint does not follow a value through the module's own names and functions: an own name typed as an own type with
//    no library method can still be written to. Ownership by name is open-world: this is a first line, not a boundary
//    (docs/design/renderer-lockdown.md, the residual);
// 2. read `prototype`, `__proto__` or `constructor`, or a `__defineGetter__`-family member, by a member or a destructuring;
// 3. call Object.defineProperty/defineProperties/setPrototypeOf/getPrototypeOf/getOwnPropertyDescriptor(s) at all, or
//    Object.assign other than onto an object literal, or take any of them other than as the callee of a call;
// 4. index any value with a key that is not a string or number literal (`o[k]`, `bag[["__pro", "to__"].join("")]`), name a
//    property with a computed key that is not a number literal (`{ [k]: v }`, `const { ["__proto__"]: p } = o`), or set
//    `__proto__` in an object literal;
// 5. use a shared value other than to call it, construct it, read a member of it, or test it (typeof, instanceof, in, ===).
//    A shared value is a global of the default library (`window`, `document`, `JSON`, `Promise`, `globalThis`) or a chain
//    of member reads from one that is an object (`document.body`, `window.JSON`), or a constructor the module does not
//    declare (a library's or the SDK's class). Each may also be extended (a class
//    heritage), and Boolean, String and Number handed to a library function (`.filter(Boolean)`). So `const J = JSON`,
//    `keep(window)`, `JSON as unknown as T` and `Object.values(globalThis)` are refused: a shared value never gets an own
//    name, and rules 1b-1d then hold for every own name.
import ts from "typescript6";

const PROTO = new Set(["prototype", "__proto__", "constructor", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);
const REFLECT = new Set(["defineProperty", "defineProperties", "setPrototypeOf", "assign", "getOwnPropertyDescriptor", "getOwnPropertyDescriptors", "getPrototypeOf"]);
const CONVERT = new Set(["Boolean", "String", "Number"]);
const K = ts.SyntaxKind;
const WRITE = new Set([K.EqualsToken, K.PlusEqualsToken, K.MinusEqualsToken, K.AsteriskEqualsToken, K.AsteriskAsteriskEqualsToken, K.SlashEqualsToken, K.PercentEqualsToken, K.LessThanLessThanEqualsToken, K.GreaterThanGreaterThanEqualsToken, K.GreaterThanGreaterThanGreaterThanEqualsToken, K.AmpersandEqualsToken, K.BarEqualsToken, K.CaretEqualsToken, K.AmpersandAmpersandEqualsToken, K.BarBarEqualsToken, K.QuestionQuestionEqualsToken]);
const TEST = new Set([K.InstanceOfKeyword, K.InKeyword, K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken]);
const WROTE = "a write to a place the module does not own";

/** The realm rule over one module's Program (`ex`: the exact rule's helpers; `kinds`: the identification walk's). */
export function realmRule(checker, program, kinds, ex) {
  const { typeOf, declOf, ownDecl } = ex;
  const strip = (e) => { let o = e; while (ts.isParenthesizedExpression(o) || ts.isAsExpression(o) || ts.isTypeAssertionExpression(o) || ts.isNonNullExpression(o) || ts.isSatisfiesExpression(o)) o = o.expression; return o; };
  /** The leftmost expression of an access or call chain. */
  const baseOf = (e) => {
    let o = strip(e);
    while (ts.isPropertyAccessExpression(o) || ts.isElementAccessExpression(o) || ts.isCallExpression(o)) o = strip(o.expression);
    return o;
  };
  /** The chain's base is the module's own: `this`, or a name declared in the module's src. */
  const own = (e) => {
    const b = baseOf(e);
    if (b.kind === K.ThisKeyword) return true;
    return ts.isIdentifier(b) && ownDecl(declOf(b));
  };
  const keyName = (n) => (ts.isPropertyAccessExpression(n) ? n.name.text : ts.isElementAccessExpression(n) && (ts.isStringLiteral(n.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(n.argumentExpression)) ? n.argumentExpression.text : undefined);
  const defaultLib = (d) => d.getSourceFile !== undefined && program.isSourceFileDefaultLibrary(d.getSourceFile());
  const objectLike = (t) => (t.isUnionOrIntersection() ? t.types.some(objectLike) : (t.flags & (ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive)) !== 0);
  /** A global of the default library (`globalThis` has no declaration of its own). */
  const globalName = (id) => {
    const s = checker.getSymbolAtLocation(id);
    if (s === undefined) return false;
    const d = declOf(id);
    return d === undefined ? id.text === "globalThis" : defaultLib(d);
  };
  /** A constructor the module does not declare (a library's, the SDK's, a global's): its type constructs, its base is not own. */
  const foreignConstructor = (n) => typeOf(n).getConstructSignatures().length > 0 && !own(n);
  /** A shared value: a default-library global that is an object, an object read from one by members, or a foreign constructor. */
  const shared = (n) => {
    if (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) return false;
    let b = n;
    while (ts.isPropertyAccessExpression(b)) b = b.expression;
    if (ts.isIdentifier(b) && globalName(b) && objectLike(typeOf(n))) return true;
    return foreignConstructor(n);
  };
  /** A member a library declares as a method or with a callable type. */
  const callableLib = (p) => (p.declarations ?? []).some((d) => !ownDecl(d) && (ts.isMethodSignature(d) || ts.isMethodDeclaration(d) || ((ts.isPropertySignature(d) || ts.isPropertyDeclaration(d) || ts.isGetAccessorDeclaration(d)) && d.type !== undefined && (() => { const t = checker.getTypeFromTypeNode(d.type); return (t.isUnion() ? t.types : [t]).some((x) => x.getCallSignatures().length > 0); })())));
  const objectReflect = (c) => ts.isPropertyAccessExpression(c) && REFLECT.has(c.name.text) && (() => { const d = declOf(c.name); return d !== undefined && kinds.inLib(d); })();
  /** Every place a write expression stores to: its target, or each target of a destructuring pattern. */
  const targets = (t, out = []) => {
    const e = strip(t);
    if (ts.isArrayLiteralExpression(e)) e.elements.forEach((x) => targets(ts.isSpreadElement(x) ? x.expression : x, out));
    else if (ts.isObjectLiteralExpression(e)) for (const p of e.properties) targets(ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : ts.isSpreadAssignment(p) ? p.expression : p, out);
    else if (ts.isBinaryExpression(e) && e.operatorToken.kind === K.EqualsToken) targets(e.left, out);
    else if (!ts.isOmittedExpression(e)) out.push(e);
    return out;
  };
  const literalKey = (a) => ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a) || ts.isNumericLiteral(a);
  /** Undefined when the module may store to `e`; else why not. */
  function storeAt(e) {
    if (ts.isIdentifier(e)) return ownDecl(declOf(e)) ? undefined : WROTE;
    if (!ts.isPropertyAccessExpression(e) && !ts.isElementAccessExpression(e)) return undefined;
    if (!own(e)) return WROTE;
    const bases = [typeOf(e.expression), typeOf(strip(e.expression))].map((t) => checker.getApparentType(t));
    const key = keyName(e);
    if (key !== undefined) return bases.some((b) => { const p = checker.getPropertyOfType(b, key); return p !== undefined && callableLib(p); }) ? "a write to a library's method in a module" : undefined;
    return undefined;
  }
  /** Undefined unless `n` writes to, aliases or reflects on what the module does not own; else why. */
  function realmAt(n) {
    const store = ts.isBinaryExpression(n) && WRITE.has(n.operatorToken.kind) ? (n.operatorToken.kind === K.EqualsToken ? targets(n.left) : [strip(n.left)])
      : (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken) ? [strip(n.operand)]
      : ts.isDeleteExpression(n) ? [strip(n.expression)]
      : (ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer) ? targets(n.initializer) : [];
    for (const e of store) { const why = storeAt(e); if (why !== undefined) return why; }
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && PROTO.has(keyName(n) ?? "")) return `${keyName(n)} read in a module`;
    if (ts.isBindingElement(n)) { const k = n.propertyName ?? n.name; if ((ts.isIdentifier(k) || ts.isStringLiteral(k)) && PROTO.has(k.text)) return `${k.text} read in a module`; }
    if (ts.isElementAccessExpression(n) && !literalKey(n.argumentExpression)) return "a computed key in a module";
    if (ts.isComputedPropertyName(n) && !ts.isNumericLiteral(n.expression)) return "a computed key in a module";
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && ts.isObjectLiteralExpression(n.parent) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) && n.name.text === "__proto__") return "__proto__ set in a module";
    if (ts.isPropertyAccessExpression(n) && objectReflect(n)) {
      const p = n.parent;
      if (!ts.isCallExpression(p) || p.expression !== n) return `${n.name.text} used in a module other than as a call`;
      if (n.name.text !== "assign" || p.arguments.length === 0 || !ts.isObjectLiteralExpression(strip(p.arguments[0]))) return `${n.name.text} in a module`;
    }
    if ((ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) && ts.isExpressionNode(n) && !ts.isPartOfTypeNode(n) && shared(n)) {
      let o = n;
      while (ts.isParenthesizedExpression(o.parent)) o = o.parent;
      const p = o.parent;
      const allowed = ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === o) || ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === o) || (ts.isTaggedTemplateExpression(p) && p.tag === o) || ts.isTypeOfExpression(p) || (ts.isBinaryExpression(p) && TEST.has(p.operatorToken.kind)) || ts.isExpressionWithTypeArguments(p) || (ts.isCallExpression(p) && p.arguments.includes(o) && ts.isIdentifier(n) && CONVERT.has(n.text) && (() => { const d = checker.getResolvedSignature(p)?.declaration; return d !== undefined && !ownDecl(d) && kinds.inLib(d); })());
      if (!allowed) return "a shared value used as a value in a module";
    }
    return undefined;
  }
  return { realmAt };
}
