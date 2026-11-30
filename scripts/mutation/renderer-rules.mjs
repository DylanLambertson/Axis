// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the renderer boundary rules (OS-20 part 1): each mutant weakens one part of one rule in
// scripts/lint/*.mjs and must be killed by the boundary tests.
//
//   node scripts/mutation/renderer-rules.mjs "$PWD"
//
// The rules are plain .mjs, so the mutants edit the sources themselves; the runner restores each file (scripts/mutation/run.mjs).
// Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const L = `${root}/scripts/lint`;
const F = { a: `${L}/renderer-ast.mjs`, r: `${L}/renderer-rules.mjs`, s: `${L}/renderer-sinks.mjs`, f: `${L}/reader-fields.mjs`, d: `${L}/daemon-call-rule.mjs`, t: `${root}/test/packages/renderer-boundary-tree.mjs` };
const BOTH = ["test/packages/renderer-boundary.test.mjs", "test/packages/renderer-boundary-evasions.test.mjs", "test/packages/renderer-boundary-carriers.test.mjs"];
const T = Object.fromEntries(Object.keys(F).map((k) => [k, BOTH]));
const M = [
  // The walk and the parse.
  ["t", "W1 a root with no source passes", 'if (out.length === before) throw new Error(`renderer boundary: ${root} has no source`);', ""],
  ["t", "W2 an unread file kind is skipped", "else throw new Error(`renderer boundary: ${rel} is a kind of file the pins do not read`);", "else continue;"],
  ["t", "W3 no minimum file count", "if (out.length < min) throw", "if (false) throw"],
  ["a", "P1 parse errors ignored", "const errors = (sf.parseDiagnostics ?? []).map(", "const errors = [].map("],
  // Shared helpers.
  ["a", "A1 no unwrapping of casts", "while (e !== undefined && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e)", "while (e !== undefined && (ts.isParenthesizedExpression(e) || false"],
  ["a", "A2 globalThis.window not a global", "return GLOBAL_NAMES.has(key.name) && check(e.expression, reads);", "return false;"],
  ["a", "A4 local bindings exempt the whole file", "return scopes.some((s) => s.pos <= use.pos && use.end <= s.end);", "return scopes.length > 0;"],
  ["a", "A5 namespaced and member tags not elements", "return ts.isJsxNamespacedName(tag) || ts.isPropertyAccessExpression(tag);", "return false;"],
  // R1.
  ["r", "R1a the preload global by name", 'if (key.name === "axis") flag(n, "the preload\'s axis global");', 'if (key.name === "axis") void 0;'],
  ["r", "R1b computed keys on the global", 'else if (key.computed) flag(n, "a computed key on the global object");', ""],
  ["r", "R1c bare axis", 'if (free(n, "axis")) flag(n, "the preload\'s axis global, bare");', ""],
  ["r", "R1d reflection on the global", "n.arguments.some((a) => pageObject(a))) flag(n, `${owner}.${k.name} on the global object`);", "false) flag(n, ``);"],
  ["r", "R1e global aliased or destructured", 'flag(n, ts.isIdentifier(n.name) ? "the global object aliased" : "the global object destructured");', ""],
  ["r", "R1f port keys by member", "if (key?.name !== undefined && PORT_KEYS.has(key.name)) flag(n, key.name);", ""],
  ["r", "R1g bare port names", "for (const name of PORT_KEYS) if (free(n, name)) flag(n, `${name}, bare`);", ""],
  ["r", "R1h message listener", "else if (MESSAGE_EVENTS.has(ev)) flag(n, `a \"${ev}\" listener`);", ""],
  ["r", "R1i computed event name", 'if (ev === undefined) flag(n, "addEventListener with a computed event name");', "if (ev === undefined) void 0;"],
  ["r", "R1j listener through call/apply/bind", "if (key?.name !== undefined && BIND.has(key.name) && isListener(n.expression)) flag(n, `addEventListener through ${key.name}`);", ""],
  ["r", "R1k listener taken as a value", 'if (!called && !(ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p))) flag(n, "addEventListener taken as a value");', ""],
  ["r", "R1l port constructors", "if (ts.isNewExpression(n) && PORT_CONSTRUCTORS.has(nameOf(n.expression) ?? \"\")) flag(n, `new ${nameOf(n.expression)}`);", ""],
  ["r", "R1m serviceWorker", 'if (key?.name === "serviceWorker") flag(n, "navigator.serviceWorker");', ""],
  ["r", "R1n electron export", '(ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && literal(n.moduleSpecifier) === "electron"', 'ts.isImportDeclaration(n) && literal(n.moduleSpecifier) === "electron"'],
  ["r", "R1o require", 'if (ts.isCallExpression(n) && nameOf(n.expression) === "require") flag(n, "require()");', ""],
  ["r", "R1p protocol runtime import", '&& !typeOnly(n)) flag(n, "a runtime import of @axis/protocol");', '&& false) flag(n, "");'],
  ["r", "R1q a mixed type-only import read as type-only", "b.elements.every((e) => e.isTypeOnly);", "b.elements.some((e) => e.isTypeOnly);"],
  // R4.
  ["r", "R4a network by member", "if (key?.name !== undefined && NETWORK.has(key.name) && g.reads(n.expression)) flag(n, key.name);", ""],
  ["r", "R4b bare network names", "for (const name of NETWORK) if (free(n, name)) flag(n, name);", ""],
  ["r", "R4c sendBeacon", 'if (key?.name === "sendBeacon") flag(n, "sendBeacon");', ""],
  ["r", "R4d open", 'free(unwrap(n.expression), "open"))) flag(n, "open()");', 'false)) flag(n, "open()");'],
  ["r", "R4e navigation writes", 'if (isLocation(left) || (lk?.name === "href" && isLocation(left.expression))) flag(n, "a navigation (a write to location)");', ""],
  ["r", "R4f location.assign/replace", "if ((k?.name === \"assign\" || k?.name === \"replace\") && nameOf(callee.expression) === \"location\") flag(n, `location.${k.name}()`);", ""],
  ["r", "R4g URL-scheme imports", 'if (spec !== undefined && /^[a-z][a-z0-9+.-]*:/i.test(spec)) flag(n, "an import with a URL scheme");', ""],
  ["r", "R4h dynamic import of anything", "if (spec === undefined || !/^(\\.\\.?\\/|@axis\\/)/.test(spec))", "if (spec === undefined)"],
  ["r", "R4i frame elements", "FRAMES.has(n.tagName.getText(sf).replace(/^.*[.:]/, \"\").toLowerCase())) flag(n,", "false) flag(n,"],
  ["r", "R4j createElement of a frame", "else if (tag !== undefined && FRAMES.has(tag.toLowerCase()))", "else if (false)"],
  // R2.
  ["s", "R2a dangerouslySetInnerHTML attribute", 'if (name === "dangerouslySetInnerHTML") flag(n, "dangerouslySetInnerHTML");', 'if (false) flag(n, "");'],
  ["s", "R2b URL attributes any value", "if (URL_ATTRS.has(name.toLowerCase()) && (init === undefined || !ts.isStringLiteral(init)))", "if (URL_ATTRS.has(name.toLowerCase()) && init === undefined)"],
  ["s", "R2c handler strings", "if (isHandlerName(name) && init !== undefined && ts.isStringLiteral(init)) flag(n, `${name} is a string`);", ""],
  ["s", "R2d spread on elements", "if (ts.isJsxSpreadAttribute(n) && onElement({ parent: n.parent }))", "if (false)"],
  ["s", "R2e entities not decoded", "isScriptUrl(decodeEntities(n.initializer.text))", "isScriptUrl(n.initializer.text)"],
  ["s", "R2f tab not removed", 'const t = s.replace(/[\\t\\n\\r]/g, "")', "const t = s"],
  ["s", "R2g HTML writes", "if (k !== undefined && HTML_KEYS.has(k)) flag(n, `writes ${k}`);", ""],
  ["s", "R2h URL property writes", "if (k !== undefined && URL_PROPS.has(k) && literal(unwrap(n.right)) === undefined", "if (false"],
  ["s", "R2i HTML object keys", "if (name !== undefined && HTML_KEYS.has(name)) flag(n, `an object key ${name}`);", ""],
  ["s", "R2j HTML calls", "if (name !== undefined && HTML_CALLS.has(name)) flag(n, `${name}()`);", ""],
  ["s", "R2k document.write", "if ((name === \"write\" || name === \"writeln\") &&", "if (false &&"],
  ["s", "R2l constructor calls", 'if (name === "constructor" && keyOf(callee) !== undefined) flag(n, "a .constructor() call");', ""],
  ["s", "R2m string timers", "flag(n, `${name} with code as a string`);", "void 0;"],
  ["s", "R2n setAttribute", "else if (URL_ATTRS.has(attr.toLowerCase()) || isHandlerName(attr)) flag(n, `${name}(\"${attr}\")`);", ""],
  ["s", "R2o createElement props", "if (ts.isObjectLiteralExpression(props)) checkProps(props, tag);", "if (ts.isObjectLiteralExpression(props)) void 0;"],
  ["s", "R2p eval and Function as values", "if (ts.isIdentifier(n) && n.text === c && isValueUse(n) && !inType(n) && !isLocal(sf, n, scopes.get(c))) flag(n, `${c} used as a value`);", ""],
  ["s", "R2q eval from the global", "if (key?.name !== undefined && CODE.includes(key.name) && g.reads(n.expression)) flag(n, `${key.name} read from the global object`);", ""],
  // R3.
  ["f", "R3a raw fields allowed", 'else if (kind === "raw") flag(p, `reader field ${name} passes a raw value on`);', ""],
  ["f", "R3b text through cleanDisplayText only", 'const TEXT = new Set(["text", "absolutePath", "cleanDisplayText"]);', 'const TEXT = new Set(["absolutePath"]);'],
  ["f", "R3c nested objects counted as text", "else if (!ts.isObjectLiteralExpression(n)) ts.forEachChild(n, visit);", "else ts.forEachChild(n, visit);"],
  ["f", "R3d any call is closed", 'if (name !== undefined && (CLOSED.has(name) || /^read[A-Z]/.test(name))) return "closed";', 'return "closed";'],
  ["f", "R3e checks not seen", "if (ts.isIfStatement(n) && refuses(n.thenStatement)) markChecked(n.expression, ctx.checked);", ""],
  // The global object as a value, ambient names, sloppy this, readers.
  ["a", "A6 ambient declarations bind", "    if (isAmbient(n)) return; // a type for a page global binds nothing\n", ""],
  ["a", "A7 globals not scope-aware", "    return isLocal(sf, id, cache.get(id.text));", "    return false;"],
  ["a", "A8 win shadowed like the rest", '    if (id.text === "win") return false;\n', ""],
  ["a", "A9 defaultView/contentWindow not the global", 'if (key.name === "defaultView" || key.name === "contentWindow" || (reads && key.name === "view")) return true;', 'if (reads && key.name === "view") return true;'],
  ["a", "A10 view not read as the global", '|| (reads && key.name === "view")) return true;', ") return true;"],
  ["r", "R1r the global as a value", 'flag(n, "the global object used as a value");', ""],
  ["r", "R1t sloppy this", 'if (n.kind === ts.SyntaxKind.ThisKeyword && sloppyThis(n)) flag(n, "this outside a method or class");', ""],
  ["r", "R1u this in methods refused too", "if (ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isConstructorDeclaration(p) || ts.isClassStaticBlockDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isClassLike(p)) return false;", ""],
  ["r", "R1v ambient page names", "PROTECTED.has(n.name.text) && isAmbient(n)) flag(n, `an ambient declaration of ${n.name.text}`);", "false) flag(n, ``);"],
  ["r", "R1w ambient Window.axis", 'isAmbient(n.parent)) flag(n, "a type for the preload\'s axis global");', 'false) flag(n, "");'],
  ["r", "R1x destructuring from page objects", 'flag(n, `${k}, destructured from a page object`);', "void 0;"],
  ["r", "R1y reflection on location", "const pageObject = (e) => g.is(e) || PAGE_OBJECTS.has(nameOf(e) ?? \"\");", "const pageObject = (e) => g.is(e);"],
  ["r", "R4k http-equiv", 'flag(n, "an http-equiv attribute");', ""],
  ["r", "R4l meta", '"base", "link", "meta"]);', '"base", "link"]);'],
  ["r", "R4m Audio", '"importScripts", "Audio"]);', '"importScripts"]);'],
  ["s", "R2r plain data exempts every receiver", "    if (e === undefined || !ts.isIdentifier(e)) return false;\n    let found = false;", "    if (e === undefined || !ts.isIdentifier(e)) return true;\n    let found = false;"],
  ["s", "R2s a cast hides a string timer", "const first = n.arguments[0] === undefined || ts.isParenthesizedExpression(n.arguments[0]) ? unwrap(n.arguments[0]) : n.arguments[0];", "const first = unwrap(n.arguments[0]);"],
  ["f", "R3f any spread", 'if (!builtObject(p.expression)) flag(p, "a reader spreads a value it did not build");', ""],
  ["f", "R3g any return", 'for (const r of own) if (!returnsBuilt(r, ctx, 0)) flag(r, "a reader returns a value it did not build");', ""],
  ["f", "R3h member writes", 'flag(n, "a reader writes a member");', ""],
  ["d", "D7 replies need no reader", "if (requireReaders && !intoReader(p, sf, file)) violations.push", "if (false) violations.push"],
  ["d", "D8 core replies need no readReply", "&& !intoReadReply(n.parent)) violations.push", "&& false) violations.push"],
  // Type-only imports, readers R3 scans, the entry's window hand-off.
  ["a", "A11 type-only imports bind", "&& n.name?.text === name && !typeOnlyImport(n)) scopes.push(sf);", "&& n.name?.text === name) scopes.push(sf);"],
  ["a", "A12 import type { type X } not type-only", "if (ts.isImportSpecifier(n) && (n.isTypeOnly || n.parent?.parent?.isTypeOnly)) return true;", "if (ts.isImportSpecifier(n) && n.parent?.parent?.isTypeOnly) return true;"],
  ["r", "R1z window holders: any callee", "ts.isIdentifier(call.expression) && (WINDOW_HOLDERS[file] ?? []).includes(call.expression.text);", "(file in WINDOW_HOLDERS);"],
  ["r", "R1aa computed Window members", '|| (ts.isComputedPropertyName(n.name) && [undefined, "axis"].includes(literal(unwrap(n.name.expression)))))', ")"],
  ["d", "D10 reply as any argument", "parent.arguments[0] !== child", "!parent.arguments.includes(child)"],
  ["d", "D11 any read* callee", "  if (!/^read[A-Z]/.test(name)) return false;\n  let ok = false;", "  if (!/^read[A-Z]/.test(name)) return false;\n  let ok = true;"],
  ["d", "D12 renamed imports trusted", "e.name.text === name && e.propertyName === undefined && !e.isTypeOnly", "e.name.text === name && !e.isTypeOnly"],
  ["d", "D13 imports from anywhere trusted", "if (target.startsWith(DAEMON_LAYER) && n.importClause", "if (n.importClause"],
  ["d", "D14 nested functions trusted", "if (ts.isFunctionDeclaration(n) && n.name?.text === name && n.parent === sf) ok = true;", "if (ts.isFunctionDeclaration(n) && n.name?.text === name) ok = true;"],
  // Daemon calls.
  ["d", "D1 aliases allowed", "else violations.push(`${at(n)}: .request used without being called directly`);", ""],
  ["d", "D2 brackets allowed", "violations.push(`${at(n)}: ['request'] bracket access`);", ""],
  ["d", "D3 destructuring allowed", "violations.push(`${at(n)}: request destructured`);", ""],
  ["d", "D4 any pair allowed", "if (!allowed.includes(pair)) return", "if (false) return"],
  ["d", "D5 built axis names allowed", "else if (file !== core && first !== undefined && builtAxisName(first))", "else if (false)"],
  ["d", "D6 audit anywhere", '(via !== ".call" || file !== core)', "false"],
];
runMutants({ root, files: F, tests: T, mutants: M });
