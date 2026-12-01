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
  return { root, files: [...files].sort() };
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

/** What a file does at its top level that the handoff cannot allow; `entry` true for the entry itself (main.tsx). */
export function topLevelProblems(name, text, entry = false) {
  const kind = /\.tsx$/.test(name) ? ts.ScriptKind.TSX : /\.ts$/.test(name) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, kind);
  const out = [];
  topLevel(sf, (n) => {
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      const callee = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : ts.isElementAccessExpression(c) && ts.isStringLiteralLike(c.argumentExpression) ? c.argumentExpression.text : undefined;
      if (callee === "addEventListener") {
        // The entry adds its own listeners after the handoff (the theme's `change`); never a `message` one, and never by a computed type.
        const first = n.arguments[0];
        const literal = first !== undefined && ts.isStringLiteralLike(first) ? first.text : undefined;
        if (!entry || literal === undefined || literal === "message" || literal === "messageerror") out.push(`${name}: a top-level addEventListener(${literal ?? "?"})`);
      }
      if (c.kind === ts.SyntaxKind.ImportKeyword) out.push(`${name}: a top-level dynamic import`);
    }
    if ((ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) && /^on(message|messageerror)$/.test(n.text)) out.push(`${name}: ${n.text} at the top level`);
    if (ts.isStringLiteralLike(n) && /^on(message|messageerror)$/.test(n.text)) out.push(`${name}: "${n.text}" at the top level`);
  });
  return out;
}

/** Every problem of the entry's static graph: a module package's code, an unlisted third-party package, a top-level listener. */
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
    if (!/\.(m?js|tsx?)$/.test(f)) continue;
    out.push(...topLevelProblems(f, readFileSync(join(root, f), "utf8"), f === entryFile));
  }
  return out;
}

/** The entry's statements after its imports, and whether the first is exactly `const link = handoff();`. */
export function handoffFirst(text) {
  const sf = ts.createSourceFile("main.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const first = sf.statements.find((s) => !ts.isImportDeclaration(s));
  if (first === undefined || !ts.isVariableStatement(first) || first.declarationList.declarations.length !== 1) return false;
  const d = first.declarationList.declarations[0];
  const init = d.initializer;
  return ts.isIdentifier(d.name) && d.name.text === "link" && init !== undefined && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "handoff" && init.arguments.length === 0;
}

/** The bridge's window traffic: every listener it adds and every message it posts, by receiver; it may add listeners only on a
 * port, post on a port, and post one window message (the handoff, in `handoff`), with no `onmessage` anywhere. */
export function bridgeProblems(text) {
  const sf = ts.createSourceFile("bridge.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = [];
  let windowPosts = 0;
  const enclosing = (n) => {
    for (let p = n.parent; p !== undefined; p = p.parent) if (ts.isFunctionDeclaration(p) && p.name !== undefined) return p.name.text;
    return undefined;
  };
  const go = (n) => {
    if (ts.isPropertyAccessExpression(n) && /^on(message|messageerror)$/.test(n.name.text)) out.push(`bridge.ts: ${n.name.text}`);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const name = n.expression.name.text;
      const on = n.expression.expression;
      const receiver = ts.isIdentifier(on) ? on.text : on.getText(sf);
      if (name === "addEventListener" && receiver !== "port") out.push(`bridge.ts: a listener on ${receiver}`);
      if (name === "postMessage" && receiver !== "port") {
        if (receiver === "w" && enclosing(n) === "handoff") windowPosts++;
        else out.push(`bridge.ts: a message posted on ${receiver}`);
      }
    }
    ts.forEachChild(n, go);
  };
  go(sf);
  if (windowPosts !== 1) out.push(`bridge.ts: ${windowPosts} handoff posts, not one`);
  return out;
}
