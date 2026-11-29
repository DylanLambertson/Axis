// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the files module (OS-14a PR 2): its sentences, what opening an entry does, what each state shows, and the
// source pins (no reveal parameter, one <pre> text node, an entry's name only sent back), over the compiled module and its
// sources; the module import rule (`react` exactly); the package.json rule (react only as a module's pinned peer) and the
// one-React lock check; and the staging hook leaving the module packages out.
//
//   npm run build && node scripts/mutation/os-14a-files.mjs "$PWD"
//
// Each mutant edits ONE file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs). Not part of
// the gate. The order rules (the folder generation, the latest read, one next page) are in treeState.ts, tested with replies
// settled by hand (test/tree-order.test.ts); the Electron smoke (smoke/files.test.mjs) drives the views on the fake tree.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/module-files/dist/src`;
const S = `${root}/packages/module-files/src`;
const F = {
  t: `${D}/text.js`,
  w: `${D}/tree.js`,
  c: `${D}/treeState.js`,
  ws: `${S}/tree.tsx`,
  cs: `${S}/treeState.ts`,
  i: `${D}/index.js`,
  mr: `${root}/scripts/lint/module-rules.mjs`,
  pj: `${root}/test/packages/package-json-rules.mjs`,
  st: `${root}/scripts/code-oss/stage-packages.mjs`,
};
const MOD = [`${root}/packages/module-files/dist/test/files.test.js`, `${root}/packages/module-files/dist/test/tree-order.test.js`];
const T = {
  t: MOD,
  w: MOD,
  c: MOD,
  ws: MOD,
  cs: MOD,
  i: MOD,
  mr: ["test/packages/module-boundary.test.mjs"],
  pj: ["test/packages/package-json.test.mjs", "test/packages/imports.test.mjs"],
  st: ["test/packages/stage-real.test.mjs"],
};
const M = [
  // The sentences.
  ["t", "T1 the in-flight cap is an error, not busy", '    if (code === "E_BACKPRESSURE")\n        return TEXT.busy;\n', ""],
  ["t", "T2 no axis.files in the welcome is an error", '    if (code === "E_VERSION_UNSUPPORTED")\n        return TEXT.notAvailable;\n', ""],
  ["t", "T3 any object's code is trusted", "error instanceof DaemonError || error instanceof ModuleError ? error.code : undefined", "error?.code"],
  ["t", "T4 not connected is an error", 'if (code === "E_UNAVAILABLE" || code === "unavailable")', 'if (code === "E_UNAVAILABLE")'],
  // Opening an entry and what a read shows.
  ["c", "W1 a cut text is shown", 'read.kind === "text" && read.complete ?', 'read.kind === "text" ?'],
  ["c", "W2 a symlink is followed", ' || entry.kind === "symlink" || entry.kind === "other")\n        return { kind: "none" };', ' || entry.kind === "other")\n        return { kind: "none" };'],
  ["c", "W3 a sensitive file is read", 'return entry.sensitive ? { kind: "sensitive" } : { kind: "read", path: childPath(parent, entry.name) };', 'return { kind: "read", path: childPath(parent, entry.name) };'],
  ["c", "W4 the display name is sent back", 'return { kind: "enter", path: childPath(parent, entry.name) };', 'return { kind: "enter", path: childPath(parent, entry.displayName) };'],
  ["c", "W5 an unnamed entry is opened", '    if (entry.name === null || entry.kind === "symlink"', '    if (entry.kind === "symlink"'],
  ["w", "W6 the name is shown", 'onClick: () => onOpen(entry), children: entry.displayName }', 'onClick: () => onOpen(entry), children: entry.name }'],
  ["w", "W7 a symlink is a button", 'const note = entry.kind === "symlink" ? (entry.escapes === true ? TEXT.outside : TEXT.inside) : entry.kind', 'const note = entry.kind'],
  ["w", "W8 the file text as markup", '_jsx("pre", { className: "axis-files__text", children: shown.text })', '_jsx("pre", { className: "axis-files__text", dangerouslySetInnerHTML: { __html: shown.text } })'],
  ["w", "W9 the text outside the <pre>", '_jsx("pre", { className: "axis-files__text", children: shown.text })', '_jsx("div", { className: "axis-files__text", children: shown.text })'],
  ["w", "W10 a reveal control on the sensitive state", 'return _jsx("p", { className: "axis-files__state axis-files__state--sensitive", children: TEXT.sensitive });', 'return _jsxs("p", { className: "axis-files__state axis-files__state--sensitive", children: [TEXT.sensitive, _jsx("button", { type: "button", children: "Show" })] });'],
  ["w", "W11 a cut file's size not said", "`${TEXT.notShown} (${sizeText(shown.size)})`", "TEXT.notShown"],
  ["w", "W12 the next page button stays enabled while loading", 'disabled: listing.more === "loading"', "disabled: false"],
  ["w", "W14 no retry for a refused listing", 'onClick: onRetry, children: TEXT.retry', 'children: TEXT.retry'],
  ["w", "W15 the suspicious note not said", "shown.suspicious && ", "false && "],
  ["i", "W13 the tree opened with no workspace", "workspaceId === undefined ? null : createElement(TreeView, { ctx, workspaceId })", "createElement(TreeView, { ctx, workspaceId })"],
  // The order rules.
  ["c", "O1 a stale first page shown", "(page) => this.gen === mine && this.set({ ...this.current, listing: ready(page.entries, page) })", "(page) => this.set({ ...this.current, listing: ready(page.entries, page) })"],
  ["c", "O2 a stale refusal shown", '(error) => this.gen === mine && this.set({ ...this.current, listing: { kind: "failed"', '(error) => this.set({ ...this.current, listing: { kind: "failed"'],
  ["c", "O3 a stale next page joined", '            if (this.gen === mine && now.kind === "ready")\n                this.set({ ...this.current, listing: ready(', '            if (now.kind === "ready")\n                this.set({ ...this.current, listing: ready('],
  ["c", "O4 two next pages at once", ' || l.more === "loading")', ")"],
  ["c", "O5 an earlier read shown over a later one", "const latest = () => this.lastRead === seq;", "const latest = () => true;"],
  ["c", "O6 a new folder keeps the read in flight", "        const mine = ++this.gen;\n        this.lastRead++;\n", "        const mine = ++this.gen;\n"],
  ["c", "O7 a closed view still takes answers", "        this.gen++;\n        this.lastRead++;\n    }", "    }"],
  ["c", "O8 retry asks nothing", "        this.go(this.current.path);", ""],
  ["c", "O9 a sensitive file keeps the read in flight", "const seq = ++this.lastRead;", "const seq = this.lastRead;"],
  // Source pins.
  ["cs", "S1 the reveal parameter sent (source)", "path: action.path })", "path: action.path, reveal: true })"],
  ["ws", "S2 the name shown (source)", 'onClick={() => onOpen(entry)}>\n      {entry.displayName}', 'onClick={() => onOpen(entry)}>\n      {entry.name}'],
  ["ws", "S3 a second <pre> (source)", '<p className="axis-files__state">{TEXT.loading}</p>;\n    case "sensitive"', '<pre className="axis-files__state">{TEXT.loading}</pre>;\n    case "sensitive"'],
  // The module import rule: react exactly.
  ["mr", "R1 react-dom allowed in a module", '"@axis/ui-editor", "react"]);', '"@axis/ui-editor", "react", "react-dom"]);'],
  ["mr", "R2 any react subpath allowed in a module", "MODULE_IMPORTS.includes(spec) || (!inSrc", "MODULE_IMPORTS.includes(spec) || spec.startsWith(\"react\") || (!inSrc"],
  // The package.json rule and the lock.
  ["pj", "J1 react-dom as a module's peer", 'if (name !== "react") problems.push', 'if (name !== "react" && name !== "react-dom") problems.push'],
  ["pj", "J2 any peer for a module", 'if (name !== "react") problems.push', "if (false) problems.push"],
  ["pj", "J3 a range for react", "else if (version !== reactPin)", "else if (!String(version).includes(reactPin))"],
  ["pj", "J4 react as a dependency", 'for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {', 'for (const field of []) {'],
  ["pj", "J5 every package a module", "const isModule = modules.has(pkg);", "const isModule = true;"],
  ["pj", "J6 a nested react not counted", "/(^|\\/)node_modules\\/react$/", "/^node_modules\\/react$/"],
  // Staging.
  ["st", "G1 module packages staged", "    if (/^module-[a-z][a-z0-9-]{0,30}$/.test(e.name)) continue;\n", ""],
  ["st", "G2 more than module packages left out", "    if (/^module-[a-z][a-z0-9-]{0,30}$/.test(e.name)) continue;", "    if (/^(module-[a-z][a-z0-9-]{0,30}|ui)$/.test(e.name)) continue;"],
];
runMutants({ root, files: F, tests: T, mutants: M });
