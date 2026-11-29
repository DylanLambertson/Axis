// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// PV-E0 F2 (review SF1), moved here by OS-20 so the Code OSS overlay and the own shell share one rule: what the renderer may
// send to the daemon, checked on the TypeScript syntax tree of every renderer-side file (.ts and .tsx). The daemon client's `request` member may only be CALLED, directly, with two string literals forming a pair from
// the allow-list; any other use of it (a reference, an alias, a destructuring, a bracket access, a computed argument) is a
// violation. The connected client's `.call` with an `axis.*` literal is held to the same list, and the audit contract may only be
// read (`status`) through `.call` in the reconnect core, whose one non-literal pass-through is pinned by its arguments.
// Outside the core, a `.call` whose contract is built from an `axis.` literal (a template or a `+` concatenation) is
// refused too. A file that does not parse fails the scan.
// Limits: a bracket access with a computed key (`x[k](...)`) cannot be resolved without types, and a `.call` whose first
// argument is an identifier is not judged outside the core (it is indistinguishable from Function.prototype.call). In
// the Code OSS overlay the connected client is reachable only from the core, pinned by the connectAxisDaemon import test
// in test/code-oss/renderer-daemon-client.test.mjs. The own shell has no connected client yet; its equivalent pin (only
// the one port module imports the connected client) lands with the connect path, OS-3.2b, as OS-20 part 2. With
// `requireReaders`, a reader is trusted by where it is declared, not by what it does with its argument: R3 pins what a
// reader returns, but a reader that also hands its raw argument to another call (`sink.push(r)`) is not seen; nor is
// the core's `onValue` using its value for more than readReply (the core is one reviewed file).
import { posix } from "node:path";
import ts from "typescript6";
import { parse } from "./renderer-ast.mjs";

export const ALLOWED = Object.freeze([
  "axis.agents list",
  "axis.approvals pending",
  "axis.approvals resolve",
  "axis.attention summary",
  "axis.audit status",
  "axis.cli-runs list",
  "axis.files list",
  "axis.files read",
  "axis.files stat",
  "axis.projects list",
  "axis.runs list",
  "axis.worktrees list",
  "axis.worktrees status",
]);

const literal = (n) => n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : undefined;
/** A template (`axis.${k}`) or a `+` concatenation whose first part is a literal starting with `axis.`. */
function builtAxisName(n) {
  if (ts.isTemplateExpression(n)) return n.head.text.startsWith("axis.");
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literal(n.left);
    return left !== undefined ? left.startsWith("axis.") : builtAxisName(n.left);
  }
  if (ts.isParenthesizedExpression(n)) return builtAxisName(n.expression);
  return false;
}
const isRequestKey = (n) => n !== undefined && (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.text === "request";

/** The node a value sits in once `await`, parentheses and type wrappers are skipped. */
function consumer(n) {
  let c = n;
  while (c.parent !== undefined && (ts.isAwaitExpression(c.parent) || ts.isParenthesizedExpression(c.parent) || ts.isAsExpression(c.parent) || ts.isNonNullExpression(c.parent))) c = c.parent;
  return { child: c, parent: c.parent };
}

/**
 * Whether a `.request(...)` call's reply is the FIRST argument of a reader R3 scans: `readX(await c.request(...))`, where
 * `readX` is a function declaration or a `const` function of this file, or a named import, not renamed, from a module of
 * the shell-core daemon layer. A `let`, a parameter, a renamed import or any other callee named read* is not one.
 */
function intoReader(call, sf, file) {
  const { child, parent } = consumer(call);
  if (parent === undefined || !ts.isCallExpression(parent) || parent.arguments[0] !== child || !ts.isIdentifier(parent.expression)) return false;
  const name = parent.expression.text;
  if (!/^read[A-Z]/.test(name)) return false;
  let ok = false;
  const visit = (n) => {
    if (ok) return;
    if (ts.isFunctionDeclaration(n) && n.name?.text === name && n.parent === sf) ok = true;
    else if (ts.isVariableStatement(n) && n.parent === sf && (n.declarationList.flags & ts.NodeFlags.Const) !== 0 && n.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name && d.initializer !== undefined && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)))) ok = true;
    else if (ts.isImportDeclaration(n) && !n.importClause?.isTypeOnly && n.importClause?.namedBindings !== undefined && ts.isNamedImports(n.importClause.namedBindings)) {
      const spec = literal(n.moduleSpecifier) ?? "";
      const target = spec.startsWith(".") ? posix.join(posix.dirname(file), spec) : "";
      if (target.startsWith(DAEMON_LAYER) && n.importClause.namedBindings.elements.some((e) => e.name.text === name && e.propertyName === undefined && !e.isTypeOnly)) ok = true;
    }
    if (!ok) ts.forEachChild(n, visit);
  };
  visit(sf);
  return ok;
}
const DAEMON_LAYER = "packages/shell-core/src/daemon/";

/**
 * Whether the core's `.call(...)` result reaches readReply: `v = c.call(...)` (or `const v = ...`), then in the same function
 * `whenSettled(v, onValue, ...)` with an `onValue` (inline, or a const of that function) whose body calls `readReply` on its
 * first parameter.
 */
function intoReadReply(call) {
  const { child, parent } = consumer(call);
  let name;
  if (parent !== undefined && ts.isBinaryExpression(parent) && parent.right === child && ts.isIdentifier(parent.left)) name = parent.left.text;
  if (parent !== undefined && ts.isVariableDeclaration(parent) && parent.initializer === child && ts.isIdentifier(parent.name)) name = parent.name.text;
  if (name === undefined) return false;
  let scope = call.parent;
  while (scope !== undefined && !ts.isFunctionLike(scope)) scope = scope.parent;
  if (scope === undefined) return false;
  const fns = new Map();
  let ok = false;
  const readsParam = (fn) => {
    if (fn === undefined || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || fn.parameters.length === 0 || !ts.isIdentifier(fn.parameters[0].name)) return false;
    const param = fn.parameters[0].name.text;
    let hit = false;
    const look = (m) => {
      if (ts.isCallExpression(m) && ts.isIdentifier(m.expression) && m.expression.text === "readReply" && m.arguments[0] !== undefined && ts.isIdentifier(m.arguments[0]) && m.arguments[0].text === param) hit = true;
      ts.forEachChild(m, look);
    };
    look(fn.body);
    return hit;
  };
  const visit = (m) => {
    if (ts.isVariableDeclaration(m) && ts.isIdentifier(m.name) && m.initializer !== undefined) fns.set(m.name.text, m.initializer);
    if (ts.isCallExpression(m) && ts.isIdentifier(m.expression) && m.expression.text === "whenSettled" && m.arguments[0] !== undefined && ts.isIdentifier(m.arguments[0]) && m.arguments[0].text === name) {
      const onValue = m.arguments[1];
      ok ||= readsParam(onValue !== undefined && ts.isIdentifier(onValue) ? fns.get(onValue.text) : onValue);
    }
    ts.forEachChild(m, visit);
  };
  visit(scope);
  return ok;
}

/**
 * Violations and the literal pairs found in one file. `file` is the path relative to the scanned root, `core` the root-relative
 * path of the reconnect core: the one file whose `.call` may pass a contract through and read `axis.audit`. With
 * `requireReaders` (the own shell), every `.request` reply must go straight into a read*() reader and every core `.call`
 * result into readReply (above), so no daemon reply reaches the shell except through a reader.
 */
export function scanDaemonCalls(file, text, core, { requireReaders = false, allowed = ALLOWED } = {}) {
  if (typeof core !== "string" || core === "") throw new Error("scanDaemonCalls needs the core's path");
  if (!Array.isArray(allowed) || !Object.isFrozen(allowed) || !allowed.every((p) => typeof p === "string" && /^axis\.[a-z-]+ [a-zA-Z]+$/.test(p))) throw new Error("scanDaemonCalls needs a frozen list of exact \"contract method\" pairs");
  const { sf, errors } = parse(file, text);
  const violations = [...errors];
  const pairs = [];
  const passThroughs = [];
  const at = (n) => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
  const checkCall = (call, via) => {
    const contract = literal(call.arguments[0]);
    const method = literal(call.arguments[1]);
    if (contract === undefined || method === undefined) return violations.push(`${at(call)}: ${via} with a non-literal contract or method`);
    const pair = `${contract} ${method}`;
    if (!allowed.includes(pair)) return violations.push(`${at(call)}: ${via} ${pair} is not on the allow-list`);
    if (contract === "axis.audit" && (via !== ".call" || file !== core)) return violations.push(`${at(call)}: axis.audit outside the core's .call`);
    pairs.push(pair);
  };
  const visit = (n) => {
    if (ts.isPropertyAccessExpression(n) && n.name.text === "request") {
      const p = n.parent;
      if (ts.isCallExpression(p) && p.expression === n) {
        checkCall(p, ".request");
        if (requireReaders && !intoReader(p, sf, file)) violations.push(`${at(p)}: a .request reply that does not go straight into a read* reader`);
      }
      else violations.push(`${at(n)}: .request used without being called directly`);
    } else if (ts.isElementAccessExpression(n) && isRequestKey(n.argumentExpression)) {
      violations.push(`${at(n)}: ['request'] bracket access`);
    } else if (ts.isBindingElement(n) && isRequestKey(n.propertyName ?? n.name)) {
      violations.push(`${at(n)}: request destructured`);
    } else if (ts.isPropertyAccessExpression(n) && n.name.text === "call" && ts.isCallExpression(n.parent) && n.parent.expression === n) {
      const first = n.parent.arguments[0];
      const contract = literal(first);
      if (contract !== undefined && contract.startsWith("axis.")) checkCall(n.parent, ".call");
      if (requireReaders && file === core && first !== undefined && ((contract !== undefined && contract.startsWith("axis.")) || ts.isIdentifier(first)) && !intoReadReply(n.parent)) violations.push(`${at(n.parent)}: a .call reply that does not reach readReply`);
      else if (file !== core && first !== undefined && builtAxisName(first)) violations.push(`${at(n.parent)}: .call with a contract built from an axis. literal`);
      else if (file === core && first !== undefined && ts.isIdentifier(first)) passThroughs.push(n.parent.arguments.slice(0, 3).map((a) => a.getText(sf)).join(", "));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { violations, pairs, passThroughs };
}
