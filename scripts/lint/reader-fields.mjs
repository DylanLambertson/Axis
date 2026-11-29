// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// R3 of the renderer boundary (scripts/lint/renderer-rules.mjs): what daemon data the shell-core daemon layer hands on.
// Every field of every object a reader builds (inside a function whose name starts with `read`, nested objects and
// conditional spreads included) is classified by how its value is produced:
//
//   text     through text(), absolutePath() or cleanDisplayText(): free text. These fields are exactly READER_TEXT_FIELDS
//            (user data: names, branches, paths, times, and the approval summary).
//   closed   through a closed reader: id(), bool(), count(), oneOf(), match(), array(), record(), or a read*() of the
//            layer; nullable() of a closed reader or of a check below; a literal.
//   checked  a conditional whose other branch refuses (`cond ? v : invalid()`, `cond ? { f: v } : undefined`), or a
//            value read by the condition of an earlier refusal in the same reader (`if (!token(x)) return undefined;`,
//            `if (...) invalid();`); these fields are exactly READER_CHECKED_FIELDS, so a new one needs a review. The
//            rule sees that the value was read by a refusing condition, not what the check was: the pinned list and
//            its review are what keep a trivial check (`if (!x) return undefined`) from passing unnoticed.
//   raw      anything else: a member access, a cast, String(), a template. A raw field is a violation.
//
// A reader may hand on only what it built: a spread must be an object literal (or `cond && { ... }`, or a conditional of
// object literals), a reader's own return must be an object literal, a closed or read*() call, a `.map` over a closed
// array, a refusal, or a variable holding one of these (or a conditional of them), and a reader never writes a member
// (`o.message = p.message`). That no reply reaches the shell except through a read*() reader is pinned by the daemon-call
// rule (scripts/lint/daemon-call-rule.mjs, `requireReaders`). A shorthand field (`{ state }`) is classified by its
// variable's initializer. That replies are strict (closed keys) and
// errors reach the shell as closed codes is pinned elsewhere, by packages/shell-core/test/daemon/axisDaemonReplies.test.ts
// and axisErrorBoundary.test.ts; this rule pins only which values the readers pass on and how.
//
// Limits: the classification is syntactic. A closed reader's body is trusted by name (its own tests pin it); a value
// placed in a variable and then changed before use is classified by its initializer.
import ts from "typescript6";
import { collector, parse, unwrap } from "./renderer-ast.mjs";

export const READER_TEXT_FIELDS = Object.freeze(["baseRef", "branch", "createdAt", "displayName", "endedAt", "name", "path", "startedAt", "targetSummary", "text"]);
export const READER_CHECKED_FIELDS = Object.freeze(["agentId", "baseSha", "epoch", "exitCode", "expiresAt", "head", "headSeq", "reason", "resumed", "runId", "seq", "stalled", "state", "sub", "subscriptionId", "window", "workspaceId"]);

const TEXT = new Set(["text", "absolutePath", "cleanDisplayText"]);
const CLOSED = new Set(["id", "bool", "count", "oneOf", "match", "array", "record", "nullable", "wireDataCopy", "codeOf"]);

const calleeName = (call) => (ts.isIdentifier(call.expression) ? call.expression.text : undefined);
/** A refusal: `invalid()` (which throws) or `undefined` (the readers that answer undefined for a bad shape). */
const isInvalid = (n) => {
  const e = unwrap(n);
  if (e === undefined) return false;
  if (ts.isCallExpression(e) && calleeName(e) === "invalid") return true;
  return (ts.isIdentifier(e) && e.text === "undefined") || ts.isVoidExpression(e);
};
/** Whether a statement refuses: `invalid();`, `return invalid()`, `return undefined`, or a block holding one. */
const refuses = (st) => {
  if (ts.isBlock(st)) return st.statements.some(refuses);
  if (ts.isExpressionStatement(st)) return isInvalid(st.expression);
  if (ts.isReturnStatement(st)) return st.expression !== undefined && isInvalid(st.expression);
  return false;
};
/** Marks every value `cond` reads (identifiers and member reads by their text) as checked in `set`. */
const markChecked = (cond, set) => {
  const visit = (m) => {
    if (ts.isPropertyAccessExpression(m) || ts.isIdentifier(m)) set.add(m.getText());
    ts.forEachChild(m, visit);
  };
  visit(cond);
};

/** Whether `node` contains a call to one of `names`, not looking into nested object literals (their fields count alone). */
function calls(node, names) {
  let hit = false;
  const visit = (n) => {
    if (hit) return;
    if (ts.isCallExpression(n) && names.has(calleeName(n) ?? "")) hit = true;
    else if (!ts.isObjectLiteralExpression(n)) ts.forEachChild(n, visit);
  };
  visit(node);
  return hit;
}

/** The kind of a value expression inside a reader: text, closed, checked or raw. */
function kindOf(expr, ctx) {
  const e = unwrap(expr);
  if (e === undefined) return "raw";
  if (calls(e, TEXT)) return "text";
  if (ts.isStringLiteral(e) || ts.isNumericLiteral(e) || e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return "closed";
  if (ts.isConditionalExpression(e) && (isInvalid(e.whenFalse) || isInvalid(e.whenTrue))) return "checked";
  if (ts.isCallExpression(e)) {
    const name = calleeName(e);
    if (name === "nullable") {
      const reader = unwrap(e.arguments[1]);
      if (reader !== undefined && ts.isIdentifier(reader) && (CLOSED.has(reader.text) || /^read[A-Z]/.test(reader.text))) return "closed";
      if (reader !== undefined && ts.isArrowFunction(reader) && !ts.isBlock(reader.body)) return kindOf(reader.body, ctx);
      return "raw";
    }
    if (name !== undefined && (CLOSED.has(name) || /^read[A-Z]/.test(name))) return "closed";
    // A `.map(readX)` or `.map(item => ...)` over a closed array: the elements' fields are classified where they are built.
    if (ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "map" && calls(e.expression.expression, CLOSED)) return "closed";
    return "raw";
  }
  if (ts.isIdentifier(e)) {
    const init = ctx.vars.get(e.text);
    if (init !== undefined) return kindOf(init, ctx);
    return ctx.checked.has(e.text) ? "checked" : "raw";
  }
  if (ts.isPropertyAccessExpression(e) && ctx.checked.has(e.getText())) return "checked";
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) return "closed"; // a boolean
  return "raw";
}

/** An object a reader built: an object literal, `cond && { ... }`, or a conditional whose branches are such or a refusal. */
function builtObject(expr) {
  const e = unwrap(expr);
  if (e === undefined) return false;
  if (ts.isObjectLiteralExpression(e)) return true;
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return builtObject(e.right);
  if (ts.isConditionalExpression(e)) return (builtObject(e.whenTrue) || isInvalid(e.whenTrue)) && (builtObject(e.whenFalse) || isInvalid(e.whenFalse));
  return false;
}

/** Whether a reader's return value is one it built (see the header). */
function returnsBuilt(expr, ctx, depth) {
  const e = unwrap(expr);
  if (e === undefined || depth > 8) return false;
  if (isInvalid(e) || builtObject(e)) return true;
  if (ts.isConditionalExpression(e)) return returnsBuilt(e.whenTrue, ctx, depth + 1) && returnsBuilt(e.whenFalse, ctx, depth + 1);
  if (ts.isCallExpression(e)) {
    const name = calleeName(e);
    if (name !== undefined && (CLOSED.has(name) || /^read[A-Z]/.test(name))) return true;
    return ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "map" && calls(e.expression.expression, CLOSED);
  }
  if (ts.isIdentifier(e)) {
    const init = ctx.vars.get(e.text);
    return init !== undefined && returnsBuilt(init, ctx, depth + 1);
  }
  return false;
}

/** The reader functions of a file: function declarations and `const x = (...) =>` whose name starts with `read`. */
function readers(sf) {
  const out = [];
  const visit = (n) => {
    if (ts.isFunctionDeclaration(n) && n.name !== undefined && /^read[A-Z]/.test(n.name.text) && n.body !== undefined) out.push(n);
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && /^read[A-Z]/.test(n.name.text) && n.initializer !== undefined && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) out.push(n.initializer);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * R3 for one file: `{ violations, text, checked }`, the raw fields as violations and the sorted field names of each
 * pinned kind.
 */
export function scanReaderFields(file, source) {
  const { sf, errors } = parse(file, source);
  const { out, flag } = collector(file, sf);
  out.push(...errors);
  const text = new Set();
  const checked = new Set();
  for (const fn of readers(sf)) {
    const ctx = { vars: new Map(), checked: new Set() };
    const visit = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) ctx.vars.set(n.name.text, n.initializer);
      // `if (<checks>) return undefined;` (or invalid()) marks each value the condition reads as checked for the rest of the
      // reader; so does the condition of `cond ? { ... } : undefined` for the object it guards.
      if (ts.isIfStatement(n) && refuses(n.thenStatement)) markChecked(n.expression, ctx.checked);
      if (ts.isConditionalExpression(n) && (isInvalid(n.whenFalse) || isInvalid(n.whenTrue))) markChecked(n.condition, ctx.checked);
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && (ts.isPropertyAccessExpression(unwrap(n.left)) || ts.isElementAccessExpression(unwrap(n.left)))) flag(n, "a reader writes a member");
      if (ts.isObjectLiteralExpression(n)) {
        for (const p of n.properties) {
          if (ts.isSpreadAssignment(p)) {
            if (!builtObject(p.expression)) flag(p, "a reader spreads a value it did not build");
            continue; // the object literal it spreads is visited as its own literal
          }
          const name = p.name !== undefined && ts.isIdentifier(p.name) ? p.name.text : p.name !== undefined && ts.isStringLiteral(p.name) ? p.name.text : undefined;
          if (name === undefined) {
            flag(p, "a reader field with a computed name");
            continue;
          }
          if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) {
            flag(p, `reader field ${name} is a method or accessor`);
            continue;
          }
          const value = ts.isPropertyAssignment(p) ? p.initializer : p.name;
          if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(unwrap(p.initializer))) continue; // its fields count alone
          const kind = kindOf(value, ctx);
          if (kind === "text") text.add(name);
          else if (kind === "checked") checked.add(name);
          else if (kind === "raw") flag(p, `reader field ${name} passes a raw value on`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(fn.body);
    // The reader's own returns (an arrow's expression body is its return).
    const own = [];
    if (!ts.isBlock(fn.body)) own.push(fn.body);
    else {
      const collect = (n) => {
        if (ts.isFunctionLike(n) && n !== fn) return; // a nested function's returns are its own
        if (ts.isReturnStatement(n) && n.expression !== undefined) own.push(n.expression);
        ts.forEachChild(n, collect);
      };
      collect(fn.body);
    }
    for (const r of own) if (!returnsBuilt(r, ctx, 0)) flag(r, "a reader returns a value it did not build");
  }
  return { violations: [...new Set(out)], text: [...text].sort(), checked: [...checked].sort() };
}
