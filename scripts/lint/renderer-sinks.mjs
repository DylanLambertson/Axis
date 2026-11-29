// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// R2 of the renderer boundary (scripts/lint/renderer-rules.mjs): no HTML sink, no code from strings, and no URL or handler
// attribute that is not a plain literal.
//
//   HTML: dangerouslySetInnerHTML anywhere (a JSX attribute or an object key); a write to innerHTML, outerHTML or srcdoc
//      (dot or literal bracket, any assignment operator) or such a key in any object literal (Object.assign, props);
//      insertAdjacentHTML, createContextualFragment, parseFromString, setHTMLUnsafe, parseHTMLUnsafe, execCommand, and
//      document.write or writeln.
//   Code: eval and Function used as a value in any form (a call, `new`, a tagged template, `(0, eval)`, `window.eval`,
//      `Function.call`); a `.constructor(...)` call; setTimeout, setInterval or setImmediate given anything but a
//      function or a reference to one.
//   URLs and handlers: on an element React creates as HTML or SVG (`<a>`, `<svg:a>`, `<x.a>`) and in createElement or
//      jsx() props for a literal lower-case tag, a URL attribute (href, src, srcSet, action, formAction, srcDoc, poster,
//      data, ping, xlinkHref, xlink:href, background, codebase, cite, manifest) takes a plain string literal only, an on*
//      handler is never a string, and props are never spread; setAttribute and setAttributeNS never take a computed name,
//      a URL attribute or an on* name; a write to an element URL property (href, src, srcset, srcdoc, action,
//      formAction, poster, ping, background) takes a string literal only; no literal anywhere is a javascript: or
//      vbscript: URL, read the way the URL parser and JSX read it (HTML entities decoded in JSX, tab, line feed and
//      carriage return removed, leading controls and spaces trimmed, any case).
//
// Limits, stated exactly: a sink reached through a computed key on an object of unknown origin (`el[k] = html`), a
// component whose capitalised name is bound to a tag string (`const A = "a"; <A href={u}>`), and code built by other
// constructors reached without the `.constructor` name are not seen. A URL-property write is refused unless its receiver
// is plain data this file can see (a local object literal, or a parameter of a non-DOM declared type), so a write to
// `state.action` on an `any` or untyped value is a conservative false positive. Conservative false positives: `<a href={"./x"}>`
// (a literal inside an expression container) and JSX text that starts with "javascript:". At run time CSP
// (`script-src 'self'`, no unsafe-eval or unsafe-inline), Trusted Types (`require-trusted-types-for 'script'`), React's
// refusal of javascript: URLs and main's navigation denial cover what this misses: the rule is defence in depth.
import ts from "typescript6";
import { collector, globals, inType, isLocal, isValueUse, keyOf, literal, onElement, parse, scopesDeclaring, unwrap } from "./renderer-ast.mjs";

const URL_ATTRS = new Set(["href", "src", "srcset", "action", "formaction", "srcdoc", "poster", "data", "ping", "xlinkhref", "xlink:href", "background", "codebase", "cite", "manifest"]);
const URL_PROPS = new Set(["href", "src", "srcset", "srcdoc", "action", "formAction", "poster", "ping", "background"]);
const HTML_KEYS = new Set(["innerHTML", "outerHTML", "srcdoc", "dangerouslySetInnerHTML"]);
const HTML_CALLS = new Set(["insertAdjacentHTML", "createContextualFragment", "parseFromString", "setHTMLUnsafe", "parseHTMLUnsafe", "execCommand"]);
const TIMERS = new Set(["setTimeout", "setInterval", "setImmediate"]);
const CODE = ["eval", "Function"];

const isAssignment = (n) => ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
const nameOf = (n) => {
  const e = unwrap(n);
  return e === undefined ? undefined : ts.isIdentifier(e) ? e.text : keyOf(e)?.name;
};
const isHandlerName = (name) => /^on[a-z]/i.test(name) && name.length > 2;

const ENTITIES = { colon: ":", tab: "\t", newline: "\n", lpar: "(", rpar: ")", sol: "/", amp: "&", nbsp: " " };
/** HTML character references decoded, as JSX decodes them in attribute strings and text. */
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (m, ref) => {
    const r = ref.toLowerCase();
    if (r.startsWith("#x")) return String.fromCodePoint(Number.parseInt(r.slice(2), 16) || 0);
    if (r.startsWith("#")) return String.fromCodePoint(Number.parseInt(r.slice(1), 10) || 0);
    return ENTITIES[r] ?? m;
  });
}

/** Whether `s` is a javascript: or vbscript: URL as the URL parser reads it. */
export function isScriptUrl(s) {
  const t = s.replace(/[\t\n\r]/g, "").replace(/^[\u0000- ]+/, "").toLowerCase();
  return /^(javascript|vbscript):/.test(t);
}

/** R2 for one file. */
export function scanSinks(file, text) {
  const { sf, errors } = parse(file, text);
  const { out, flag } = collector(file, sf);
  out.push(...errors);
  const scopes = new Map(CODE.map((c) => [c, scopesDeclaring(sf, c)]));
  const g = globals(sf);
  /** Whether a URL-property write's receiver is plain data: a variable this file initialises with an object literal, or a
   * parameter typed with an object type literal or a named type that is not a DOM one. Anything else (an element, `any`,
   * an untyped value) is treated as an element: conservative. */
  const plainData = (recv) => {
    const e = unwrap(recv);
    if (e === undefined || !ts.isIdentifier(e)) return false;
    let found = false;
    const visit = (d) => {
      if (found) return;
      if (ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && d.name.text === e.text && d.initializer !== undefined && ts.isObjectLiteralExpression(unwrap(d.initializer))) found = true;
      if (ts.isParameter(d) && ts.isIdentifier(d.name) && d.name.text === e.text && d.type !== undefined && (ts.isTypeLiteralNode(d.type) || (ts.isTypeReferenceNode(d.type) && !/(Element|HTML|SVG|Node|Window|Document|Location|Anchor|Image|Frame|Form|Media)/.test(d.type.typeName.getText(sf))))) found = true;
      ts.forEachChild(d, visit);
    };
    visit(sf);
    return found;
  };
  /** URL, handler and spread checks for props given as an object literal to createElement or jsx(). */
  const checkProps = (obj, tag) => {
    for (const p of obj.properties) {
      if (ts.isSpreadAssignment(p)) flag(p, `props spread on <${tag}>`);
      const name = p.name === undefined ? undefined : ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : undefined;
      if (name === undefined && p.name !== undefined && ts.isComputedPropertyName(p.name)) flag(p, `a computed prop on <${tag}>`);
      if (name === undefined || !ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) continue;
      const value = ts.isPropertyAssignment(p) ? unwrap(p.initializer) : p.name;
      if (URL_ATTRS.has(name.toLowerCase()) && literal(value) === undefined) flag(p, `${name} on <${tag}> is not a plain string literal`);
      if (isHandlerName(name) && literal(value) !== undefined) flag(p, `${name} on <${tag}> is a string`);
    }
  };
  const visit = (n) => {
    if (ts.isJsxAttribute(n)) {
      const name = n.name.getText(sf);
      if (name === "dangerouslySetInnerHTML") flag(n, "dangerouslySetInnerHTML");
      else if (onElement(n)) {
        const init = n.initializer;
        if (URL_ATTRS.has(name.toLowerCase()) && (init === undefined || !ts.isStringLiteral(init))) flag(n, `${name} is not a plain string literal`);
        if (isHandlerName(name) && init !== undefined && ts.isStringLiteral(init)) flag(n, `${name} is a string`);
      }
      if (n.initializer !== undefined && ts.isStringLiteral(n.initializer) && isScriptUrl(decodeEntities(n.initializer.text))) flag(n, "a javascript: URL");
    }
    if (ts.isJsxSpreadAttribute(n) && onElement({ parent: n.parent })) flag(n, `props spread on <${n.parent.parent.tagName.getText(sf)}>`);
    if (ts.isJsxText(n) && isScriptUrl(decodeEntities(n.text))) flag(n, "a javascript: URL");
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && !ts.isJsxAttribute(n.parent) && isScriptUrl(n.text)) flag(n, "a javascript: URL");
    if (ts.isTemplateExpression(n) && isScriptUrl(n.head.text)) flag(n, "a javascript: URL");

    if (isAssignment(n)) {
      const left = unwrap(n.left);
      const k = keyOf(left)?.name;
      if (k !== undefined && HTML_KEYS.has(k)) flag(n, `writes ${k}`);
      if (k !== undefined && URL_PROPS.has(k) && literal(unwrap(n.right)) === undefined && nameOf(left.expression) !== "location" && !plainData(left.expression)) flag(n, `writes ${k} from a value that is not a string literal`);
    }
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n) || ts.isMethodDeclaration(n)) && ts.isObjectLiteralExpression(n.parent)) {
      const name = n.name !== undefined && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) ? n.name.text : undefined;
      if (name !== undefined && HTML_KEYS.has(name)) flag(n, `an object key ${name}`);
    }
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression);
      const name = nameOf(callee);
      if (name !== undefined && HTML_CALLS.has(name)) flag(n, `${name}()`);
      if ((name === "write" || name === "writeln") && nameOf(keyOf(callee) !== undefined ? callee.expression : undefined) === "document") flag(n, `document.${name}()`);
      if (name === "constructor" && keyOf(callee) !== undefined) flag(n, "a .constructor() call");
      if (name !== undefined && TIMERS.has(name)) {
        const first = n.arguments[0] === undefined || ts.isParenthesizedExpression(n.arguments[0]) ? unwrap(n.arguments[0]) : n.arguments[0];
        if (first !== undefined && !ts.isArrowFunction(first) && !ts.isFunctionExpression(first) && !ts.isIdentifier(first) && !ts.isPropertyAccessExpression(first)) flag(n, `${name} with code as a string`);
      }
      if (name === "setAttribute" || name === "setAttributeNS") {
        const attr = literal(unwrap(n.arguments[name === "setAttributeNS" ? 1 : 0]));
        if (attr === undefined) flag(n, `${name} with a computed name`);
        else if (URL_ATTRS.has(attr.toLowerCase()) || isHandlerName(attr)) flag(n, `${name}("${attr}")`);
      }
      if (name === "createElement" || name === "jsx" || name === "jsxs" || name === "jsxDEV") {
        const tag = literal(unwrap(n.arguments[0]));
        const props = unwrap(n.arguments[1]);
        if (tag !== undefined && /^[a-z]/.test(tag) && props !== undefined) {
          if (ts.isObjectLiteralExpression(props)) checkProps(props, tag);
          else if (!(props.kind === ts.SyntaxKind.NullKeyword) && !(ts.isIdentifier(props) && props.text === "undefined")) flag(n, `props for <${tag}> that are not an object literal`);
        }
      }
    }
    for (const c of CODE) {
      if (ts.isIdentifier(n) && n.text === c && isValueUse(n) && !inType(n) && !isLocal(sf, n, scopes.get(c))) flag(n, `${c} used as a value`);
    }
    const key = keyOf(n);
    if (key?.name !== undefined && CODE.includes(key.name) && g.reads(n.expression)) flag(n, `${key.name} read from the global object`);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...new Set(out)];
}
