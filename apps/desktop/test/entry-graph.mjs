// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer entry's static graph, as the product bundle builds it (esbuild's metafile, scripts/bundle.mjs options), and the
// checks entry-handoff.test.mjs runs on it. The private port handoff (data/bridge.ts) is the entry's first statement, but an
// ES module's static imports are evaluated before it: a window `message` listener added at the top level of any of them would
// be in place when the handoff's message is dispatched, and would see the preload's port. So every file the entry's own output
// and its statically imported chunks hold must add no listener and set no `onmessage` at its top level, start no dynamic
// import there, and be no module package's code (a module's manifest, which is data only, is the one exception). Third-party
// code is not walked: the packages allowed in the graph are a closed, reviewed list (THIRD_PARTY).
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import ts from "typescript6";
import { rendererBuildOptions } from "../scripts/bundle.mjs";

/** The third-party packages the entry's static graph may hold (their code is not walked; a new one is a reviewed change). */
export const THIRD_PARTY = Object.freeze(["react", "react-dom", "scheduler"]);
/** A module package's file: only its manifest may be in the entry's static graph. */
const MODULE_FILE = /(^|\/)packages\/module-[^/]+\/(.+)$/;
const MANIFEST = /^(dist\/)?src\/manifest\.(js|ts)$/;

/** The repository-relative files in the entry's static graph (the entry's output and the chunks it imports statically). */
export async function staticGraph(appDir, entry, outdir) {
  const r = await build({ ...rendererBuildOptions(outdir, entry), write: false, logLevel: "silent" });
  const outputs = r.metafile.outputs;
  const root = resolve(appDir, "..", "..");
  const start = Object.keys(outputs).find((o) => outputs[o].entryPoint !== undefined);
  const seen = new Set();
  const files = new Set();
  const walk = (o) => {
    if (seen.has(o)) return;
    seen.add(o);
    for (const input of Object.keys(outputs[o].inputs)) files.add(relative(root, resolve(appDir, input)).split(sep).join("/"));
    for (const i of outputs[o].imports) if (i.kind === "import-statement" && outputs[i.path] !== undefined) walk(i.path);
  };
  walk(start);
  // The order check reads an unminified build of the same graph: esbuild emits ESM module code in evaluation order, after the
  // CommonJS packages' lazy wrappers (defined, not run, until their first `__toESM(require_...())`).
  const plain = await build({ ...rendererBuildOptions(outdir, entry), write: false, minify: false, logLevel: "silent" });
  const text = plain.outputFiles.find((f) => f.path.endsWith(`${sep}renderer.js`) || f.path.endsWith("/renderer.js"))?.text ?? "";
  return { root, files: [...files].sort(), text };
}

/** Where the handoff's link is made in an unminified build, against the first CommonJS package run and the first other first-party
 * module's code: the handoff must come before both. */
export function handoffOrder(text) {
  const link = text.search(/var link\w* = typeof window === "undefined" \? void 0 : handoff\(\);/);
  const firstRequire = text.search(/__toESM\(require_/);
  const modules = [...text.matchAll(/^\/\/ (\S+)$/gm)].filter((m) => !m[1].includes("node_modules/") && !m[1].endsWith("renderer/data/handoff.ts")).map((m) => m.index);
  return { link, firstRequire, firstModule: Math.min(...modules) };
}

/** The top-level statements' nodes, not descending into a function or class body (code that runs only when called). */
function topLevel(sf, visit) {
  const go = (n) => {
    if (ts.isFunctionLike(n) || ts.isClassLike(n)) return;
    visit(n);
    ts.forEachChild(n, go);
  };
  for (const s of sf.statements) go(s);
}

/** Every node of a file, at any depth. */
function everywhere(sf, visit) {
  const go = (n) => {
    visit(n);
    ts.forEachChild(n, go);
  };
  go(sf);
}

const MESSAGE = /^(message|messageerror)$/;
const ONMESSAGE = /^on(message|messageerror)$/;
/** The page's own members a page script must never replace (the handoff, the bridge's timers and nonces rely on them). */
const PATCHED = new Set(["postMessage", "MessageChannel", "getRandomValues", "queueMicrotask", "setTimeout", "addEventListener", "dispatchEvent", "stopImmediatePropagation"]);
const nameOf = (e) => (ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) ? e.argumentExpression.text : undefined);

/** A listener's type argument, when `n` registers one: `x.addEventListener(t, ...)`, its `.call`/`.apply`, or `Reflect.apply`. */
function listenerType(n) {
  if (!ts.isCallExpression(n)) return undefined;
  const c = n.expression;
  if (nameOf(c) === "addEventListener") return { type: n.arguments[0] };
  if ((ts.isPropertyAccessExpression(c) && ["call", "apply"].includes(c.name.text) && nameOf(c.expression) === "addEventListener") || (nameOf(c) === "apply" && ts.isPropertyAccessExpression(c) && nameOf(c.expression) === "Reflect" && n.arguments[0] !== undefined && nameOf(n.arguments[0]) === "addEventListener")) {
    const args = c.name?.text === "call" ? n.arguments.slice(1) : undefined;
    return { type: args?.[0] };
  }
  return undefined;
}

/**
 * What a file does that the handoff cannot allow; `entry` true for the entry itself. At ANY depth (a function the entry calls
 * at once, an IIFE, a class static block, a microtask or a timer all run before or around the handoff's dispatch): a `message`
 * listener, or one whose type is not a literal; `onmessage` by any name; a write to one of the page's own members the handoff
 * relies on. At the top level: a dynamic import (a chunk evaluated during the handoff).
 */
export function topLevelProblems(name, text, entry = false) {
  const kind = /\.tsx$/.test(name) ? ts.ScriptKind.TSX : /\.ts$/.test(name) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, kind);
  const out = [];
  everywhere(sf, (n) => {
    const l = listenerType(n);
    if (l !== undefined) {
      const literal = l.type !== undefined && ts.isStringLiteralLike(l.type) ? l.type.text : undefined;
      if (literal === undefined || MESSAGE.test(literal)) out.push(`${name}: addEventListener(${literal ?? "?"})`);
    }
    if ((ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteralLike(n)) && ONMESSAGE.test(n.text)) out.push(`${name}: ${n.text}`);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && PATCHED.has(nameOf(n.left) ?? "")) out.push(`${name}: ${nameOf(n.left)} replaced`);
    if (ts.isCallExpression(n) && /^define(Property|Properties)$/.test(nameOf(n.expression) ?? "") && n.arguments.some((a) => ts.isStringLiteralLike(a) && (PATCHED.has(a.text) || ONMESSAGE.test(a.text)))) out.push(`${name}: a page member redefined`);
  });
  topLevel(sf, (n) => {
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) out.push(`${name}: a top-level dynamic import`);
  });
  void entry;
  return out;
}

/** The port modules (data/handoff.ts, data/bridge.ts), checked on their own terms by `portModuleProblems`. */
export const PORT_FILES = Object.freeze(["apps/desktop/renderer/data/handoff.ts", "apps/desktop/renderer/data/bridge.ts"]);

/** Every problem of the entry's static graph: a module package's code, an unlisted third-party package, a listener or a patch. */
export function graphProblems(root, files, entryFile) {
  const out = [];
  for (const f of files) {
    const nm = /(^|\/)node_modules\/((@[^/]+\/)?[^/]+)\//.exec(f);
    if (nm !== null) {
      if (!THIRD_PARTY.includes(nm[2])) out.push(`${f}: a third-party package not in the reviewed list`);
      continue;
    }
    const m = MODULE_FILE.exec(f);
    if (m !== null && !MANIFEST.test(m[2])) out.push(`${f}: a module package's code in the entry's static graph`);
    if (!/\.(m?js|tsx?)$/.test(f) || PORT_FILES.includes(f)) continue;
    out.push(...topLevelProblems(f, readFileSync(join(root, f), "utf8"), f === entryFile));
  }
  return out;
}

/** The entry imports the handoff module first, and the handoff module imports nothing and makes the link as it is evaluated. */
export function handoffFirst(entry, handoff) {
  const e = ts.createSourceFile("main.tsx", entry, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const first = e.statements[0];
  if (first === undefined || !ts.isImportDeclaration(first) || !ts.isStringLiteral(first.moduleSpecifier) || first.moduleSpecifier.text !== "./data/handoff.js") return false;
  const h = ts.createSourceFile("handoff.ts", handoff, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (h.statements.some((s) => ts.isImportDeclaration(s) || ts.isImportEqualsDeclaration(s) || (ts.isExportDeclaration(s) && s.moduleSpecifier !== undefined))) return false;
  return h.statements.some((s) => ts.isVariableStatement(s) && s.getText(h) === 'export const link: Link | undefined = typeof window === "undefined" ? undefined : handoff();');
}

/**
 * A port module's window and port traffic, by receiver and by the function it is in. `expect` lists, per call name
 * (`addEventListener`, `postMessage`), the exact [receiver, enclosing function] pairs allowed (each once); anything else is a
 * problem, and so are: `onmessage` by any name, `Reflect`, `.call`/`.apply`/`.bind`, an element access by a string key, and a
 * name bound to `window`, a port or a channel other than in `aliases` (by its text).
 */
export function portModuleProblems(name, text, expect, aliases) {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = [];
  const seen = { addEventListener: [], postMessage: [] };
  const enclosing = (n) => {
    for (let p = n.parent; p !== undefined; p = p.parent) if (ts.isFunctionDeclaration(p) && p.name !== undefined) return p.name.text;
    return "";
  };
  everywhere(sf, (n) => {
    if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && ONMESSAGE.test(n.text)) out.push(`${name}: ${n.text}`);
    if (ts.isIdentifier(n) && n.text === "Reflect") out.push(`${name}: Reflect`);
    if (ts.isPropertyAccessExpression(n) && ["call", "apply", "bind"].includes(n.name.text)) out.push(`${name}: .${n.name.text}`);
    if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) out.push(`${name}: ["${n.argumentExpression.text}"]`);
    if ((ts.isVariableDeclaration(n) && n.initializer !== undefined) || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken)) {
      const value = ts.isVariableDeclaration(n) ? n.initializer : n.right;
      const v = value.getText(sf);
      if (/^(window|globalThis|self|w|port|channel|channel\.port[12])$/.test(v) && !aliases.includes(n.getText(sf))) out.push(`${name}: an alias: ${n.getText(sf)}`);
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && Object.hasOwn(seen, n.expression.name.text)) {
      seen[n.expression.name.text].push(`${n.expression.expression.getText(sf)}@${enclosing(n)}`);
    }
  });
  for (const k of Object.keys(seen)) {
    const got = seen[k].sort();
    const want = [...expect[k]].sort();
    if (JSON.stringify(got) !== JSON.stringify(want)) out.push(`${name}: ${k} ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
  }
  return out;
}

/** The two port modules' exact traffic: the handoff's one listener (on port1) and one window post; the daemon port's two. */
export const PORT_TRAFFIC = Object.freeze({
  "handoff.ts": { expect: { addEventListener: ["port@handoff"], postMessage: ["w@handoff"] }, aliases: ["w = window", "port = channel.port1"] },
  "bridge.ts": { expect: { addEventListener: ["port@wrapPort", "port@wrapPort"], postMessage: ["port@wrapPort"] }, aliases: [] },
});
