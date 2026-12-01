// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's first line on the realm (module-typed.mjs). A module runs in the shell's page: rewriting a
// JavaScript intrinsic (`Promise.prototype.then = ...`) would reach every caller of it, the shell's own among them. Until the
// renderer freezes its intrinsics (docs/design/renderer-lockdown.md), a module's source may not:
// 1. write (`=`, a compound assignment, `++`/`--`, `delete`) to a place whose base is not the module's own (its leftmost name
//    declared outside the module's src: a global, a library's or the SDK's export);
// 2. read `prototype`, `__proto__` or `constructor`, or a `__defineGetter__`-family member (an alias to a prototype);
// 3. call Object.defineProperty/defineProperties/setPrototypeOf/assign/getOwnPropertyDescriptor(s) on a base that is not
//    its own, or getPrototypeOf at all;
// 4. index a base that is not its own with a computed key (`globalThis[k]`);
// 5. use a library constructor (a value that is not its own, whose type constructs and has a library's `prototype`) other than to call it, construct it,
//    read a member of it, test with it (typeof, instanceof), extend it, or hand it to a library function that is not one
//    of the reflective calls above (`.filter(Boolean)`).
import ts from "typescript6";

const PROTO = new Set(["prototype", "__proto__", "constructor", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);
const REFLECT = new Set(["defineProperty", "defineProperties", "setPrototypeOf", "assign", "getOwnPropertyDescriptor", "getOwnPropertyDescriptors", "getPrototypeOf"]);
const WRITE = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken, ts.SyntaxKind.AsteriskAsteriskEqualsToken, ts.SyntaxKind.SlashEqualsToken, ts.SyntaxKind.PercentEqualsToken, ts.SyntaxKind.LessThanLessThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken, ts.SyntaxKind.AmpersandEqualsToken, ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.CaretEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken]);

/** The realm rule over one module's Program (`ex`: the exact rule's helpers; `kinds`: the identification walk's). */
export function realmRule(checker, kinds, ex) {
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
    if (b.kind === ts.SyntaxKind.ThisKeyword) return true;
    return ts.isIdentifier(b) && ownDecl(declOf(b));
  };
  const keyName = (n) => (ts.isPropertyAccessExpression(n) ? n.name.text : ts.isElementAccessExpression(n) && (ts.isStringLiteral(n.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(n.argumentExpression)) ? n.argumentExpression.text : undefined);
  /** A library constructor: its type has a `prototype` and is declared in a library (not the module's own class). */
  const libConstructor = (n) => {
    const t = typeOf(n);
    const p = t.getProperty("prototype");
    const d = p?.declarations?.[0];
    return t.getConstructSignatures().length > 0 && p !== undefined && d !== undefined && kinds.inLib(d) && !own(n);
  };
  const reflective = (call) => {
    const c = strip(call.expression);
    return ts.isPropertyAccessExpression(c) && REFLECT.has(c.name.text) && (() => { const d = declOf(c.name); return d !== undefined && kinds.inLib(d); })();
  };
  /** Undefined unless `n` writes to, aliases or reflects on what the module does not own; else why. */
  function realmAt(n) {
    if (ts.isBinaryExpression(n) && WRITE.has(n.operatorToken.kind) && !ts.isIdentifier(strip(n.left)) && !ts.isObjectLiteralExpression(strip(n.left)) && !ts.isArrayLiteralExpression(strip(n.left)) && !own(n.left)) return "a write to a place the module does not own";
    if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(n.operator) && !ts.isIdentifier(strip(n.operand)) && !own(n.operand)) return "a write to a place the module does not own";
    if (ts.isDeleteExpression(n) && !own(n.expression)) return "a write to a place the module does not own";
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && PROTO.has(keyName(n) ?? "")) return `${keyName(n)} read in a module`;
    if (ts.isElementAccessExpression(n) && keyName(n) === undefined && !ts.isNumericLiteral(n.argumentExpression) && !own(n.expression)) return "a computed key on a value the module does not own";
    if (ts.isCallExpression(n) && reflective(n)) {
      const name = strip(n.expression).name.text;
      if (name === "getPrototypeOf" || n.arguments.length === 0 || !own(n.arguments[0])) return `${name} on a value the module does not own`;
    }
    if ((ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) && libConstructor(n)) {
      const o = (() => { let x = n; while (ts.isParenthesizedExpression(x.parent)) x = x.parent; return x; })();
      const p = o.parent;
      const allowed = ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === o) || (ts.isPropertyAccessExpression(p) && p.expression === o) || (ts.isElementAccessExpression(p) && p.expression === o) || ts.isTypeOfExpression(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && p.right === o) || ts.isExpressionWithTypeArguments(p) || (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) || (ts.isCallExpression(p) && p.arguments.includes(o) && !reflective(p) && (() => { const d = checker.getResolvedSignature(p)?.declaration; return d !== undefined && !ownDecl(d) && kinds.inLib(d); })());
      if (!allowed) return "a library constructor used as a value in a module";
    }
    return undefined;
  }
  return { realmAt };
}
