// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the files module (OS-14a PR 2): its sentences, what opening an entry does, what each state shows, and the
// source pins (no reveal parameter, one <pre> text node, an entry's name only sent back), over the compiled module and its
// sources; the module import rule (`react` exactly); the package.json rule (react only as a module's pinned peer) and the
// one-React lock check; the staging hook leaving the module packages out; the start page's data and retry; the folder cap;
// the page's location, file name and status line.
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
  i: `${D}/module-files.js`,
  pk: `${D}/pick.js`,
  ir: `${root}/test/packages/imports-rules.mjs`,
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
  pk: MOD,
  ir: ["test/packages/module-boundary.test.mjs"],
  mr: ["test/packages/module-boundary.test.mjs"],
  pj: ["test/packages/package-json.test.mjs", "test/packages/imports.test.mjs"],
  st: ["test/packages/stage-real.test.mjs"],
};
const M = [
  // The sentences.
  ["t", "T1 the in-flight cap is an error, not busy", '    if (code === "E_BACKPRESSURE")\n        return TEXT.busy;\n', ""],
  ["t", "T2 no axis.files in the welcome is an error", '    if (code === "E_VERSION_UNSUPPORTED")\n        return TEXT.notAvailable;\n', ""],
  ["t", "T3 any object's code is trusted", "error instanceof DaemonError || error instanceof ModuleError ? error.code : undefined", "error?.code"],
  ["t", "T4 not connected is an error", '    if (code === "unavailable")\n', '    if (code === "not-unavailable")\n'],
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
  ["w", "W11 a cut file's size not said", 'children: `${TEXT.notShown} (${sizeText(shown.size)})` })', "children: TEXT.notShown })"],
  ["w", "W12 the next page button stays enabled while loading", 'disabled: listing.more === "loading"', "disabled: false"],
  ["w", "W14 no retry for a refused listing", 'onClick: onRetry, children: TEXT.retry', 'children: TEXT.retry'],
  ["w", "W15 the suspicious note not said", "shown.suspicious && ", "false && "],
  ["i", "W13 the tree opened with no workspace", "workspaceId === undefined ? null : createElement(TreeView, { ctx, workspaceId })", "createElement(TreeView, { ctx, workspaceId })"],
  // The order rules.
  ["c", "O1 a stale first page shown", "(page) => this.gen === mine && this.set({ ...this.current, listing: this.ready(page.entries, page) })", "(page) => this.set({ ...this.current, listing: this.ready(page.entries, page) })"],
  ["c", "O2 a stale refusal shown", '(error) => this.gen === mine && this.set({ ...this.current, listing: { kind: "failed"', '(error) => this.set({ ...this.current, listing: { kind: "failed"'],
  ["c", "O3 a stale next page joined", '            if (this.gen === mine && now.kind === "ready")\n                this.set({ ...this.current, listing: this.ready(', '            if (now.kind === "ready")\n                this.set({ ...this.current, listing: this.ready('],
  ["c", "O4 two next pages at once", ' || l.more === "loading")', ")"],
  ["c", "O5 an earlier read shown over a later one", "const latest = () => this.lastRead === seq;", "const latest = () => true;"],
  ["c", "O6 a new folder keeps the read in flight", "        const mine = ++this.gen;\n        this.lastRead++;\n", "        const mine = ++this.gen;\n"],
  ["c", "O7 a closed view still takes answers (generations only)", "        this.gen++;\n        this.lastRead++;\n    }", "    }", "dispose() also sets the disposed flag that set() checks first (O13 kills its removal); the generation bumps are a second layer"],
  ["c", "O8 retry asks nothing", "        this.go(this.current.path, this.current.trail);", ""],
  ["c", "O9 a sensitive file keeps the read in flight", "const seq = ++this.lastRead;", "const seq = this.lastRead;"],
  // Source pins.
  ["cs", "S1 the reveal parameter sent (source)", "path: action.path }, this.reading.signal)", "path: action.path, reveal: true }, this.reading.signal)"],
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
  ["st", "G1 module packages staged", "    if (isModulePackageDir(e.name)) continue;\n", ""],
  ["st", "G2 more than module packages left out", "/^module-[a-z][a-z0-9-]{0,30}$/.test(name)", "/^(module-[a-z][a-z0-9-]{0,30}|ui)$/.test(name)"],
  // OS-3.2b PR B: the calls no longer wanted are cancelled; the daemon's unavailable answer is the neutral sentence.
  ["c", "C30 a new folder keeps the old listing", "        this.folder.abort();\n        this.reading.abort();\n        this.folder = new AbortController();\n", "        this.reading.abort();\n        this.folder = new AbortController();\n"],
  ["c", "C31 a new folder keeps the read", "        this.folder.abort();\n        this.reading.abort();\n        this.folder = new AbortController();\n", "        this.folder.abort();\n        this.folder = new AbortController();\n"],
  ["c", "C32 a page without the folder's signal", "cursor: l.nextCursor }, this.folder.signal)", "cursor: l.nextCursor }, new AbortController().signal)"],
  ["w", "W30 the view's list call drops its signal", '"axis.files/1", "list", params, { signal })', '"axis.files/1", "list", params)'],
  ["w", "W31 the view's read call drops its signal", '"axis.files/1", "read", params, { signal })', '"axis.files/1", "read", params)'],
  ["c", "C33 a new file keeps the earlier read", "        this.reading.abort();\n        this.reading = new AbortController();\n", "        this.reading = new AbortController();\n"],
  ["c", "C34 dispose cancels nothing", "        this.disposed = true;\n        this.folder.abort();\n        this.reading.abort();\n", "        this.disposed = true;\n"],
  ["pk", "P30 no retry on Busy", '|| tries >= PICK_RETRIES || !live() ||', '|| true || !live() ||'],
  ["pk", "P31 a retry on any error", 'if (!(error instanceof DaemonError) || error.code !== "E_BACKPRESSURE" || tries', 'if (!(error instanceof DaemonError) || tries'],
  ["pk", "P32 a closed page keeps asking", '|| tries >= PICK_RETRIES || !live() || now()', '|| tries >= PICK_RETRIES || now()'],
  ["pk", "P35 no total cap on asking again", " || now() + PICK_RETRY_MS > deadline)", ")"],
  ["t", "T32 the Busy sentence changed", 'busy: "Busy right now. Try again in a moment.",', 'busy: "Busy: another list or file is still loading. Try again in a moment.",'],
  ["pk", "P33 no wait between retries", "            await wait(PICK_RETRY_MS);\n", ""],
  ["pk", "P34 a page closed during the wait asks again", "            if (!live())\n                throw error; // closed while it waited: ask nothing more\n", ""],
  ["t", "T30 the daemon's unavailable as not connected", '    if (code === "E_UNAVAILABLE")\n        return TEXT.unavailableNow;\n', ""],
  ["t", "T31 this side's unavailable as the neutral sentence", '    if (code === "unavailable")\n        return TEXT.notConnected;\n', ""],
];
M.push(
  ["st", "G3 any module-* directory left out, malformed included", "/^module-[a-z][a-z0-9-]{0,30}$/.test(name)", 'name.startsWith("module-")'],
  // The start page.
  ["pk", "P1 a workspace with no id listed", '(typeof w.id === "string" ? [{ id: w.id, branch: w.branch }] : [])', "[{ id: w.id, branch: w.branch }]"],
  ["pk", "P2 one refused list fails the whole page", "            rows.push({ project, workspaces: { failed: failureText(error) } });", "            throw error;"],
  ["pk", "P3 a closed page still takes the answer", 'return live() ? { kind: "ready", rows } : undefined;', 'return { kind: "ready", rows };'],
  ["pk", "P4 no Try again on the start page", 'onClick: onRetry, children: TEXT.retry', "children: TEXT.retry"],
  ["pk", "P5 Open buttons not named by their workspace", '"aria-labelledby": `axis-files-p${p}w${i}-open axis-files-p${p}w${i}`, ', ""],
  // The tree: master's survivors and the new rules.
  ["c", "O10 a stale next-page refusal shown", '            if (this.gen === mine && now.kind === "ready")\n                this.set({ ...this.current, listing: { ...now, more: { failed', '            if (now.kind === "ready")\n                this.set({ ...this.current, listing: { ...now, more: { failed'],
  ["c", "O11 no cap on a folder's entries", "if (entries.length >= this.maxEntries &&", "if (false &&"],
  ["c", "O12 the cap keeps every entry", "entries: entries.slice(0, this.maxEntries), capped: true", "entries, capped: true"],
  ["c", "O13 a disposed controller comes back", "        this.disposed = true;\n", ""],
  ["c", "O14 the trail takes the raw name", "[...this.current.trail, entry.displayName]", "[...this.current.trail, entry.name]"],
  ["w", "W16 a link's raw name shown", '_jsx("span", { className: "axis-files__name", children: entry.displayName })', '_jsx("span", { className: "axis-files__name", children: entry.name ?? entry.displayName })'],
  ["w", "W17 the heading does not say where", '[TEXT.root, ...state.trail].join(" / ")', "TEXT.root"],
  ["w", "W18 the shown file not named", '_jsx("h3", { className: "axis-files__file", children: state.file })', "null"],
  ["w", "W19 a refused next page not said while a read loads", 'if (listing.kind === "ready" && typeof listing.more === "object")', "if (false)"],
  ["ws", "W20 the view never disposes its controller (source)", "    return () => controller.dispose();\n", "    return () => {};\n"],
  ["t", "T5 a local refusal worded as a service failure", 'if (code === "E_INVALID_ARGUMENT" || code === "E_POLICY_DENIED")', "if (false)"],
  // No package imports or depends on a module.
  ["ir", "I1 a package may import a module", '  if (/^@axis\\/module-/.test(spec)) return', "  if (false) return"],
  ["pj", "J7 a package may depend on a module", 'if (name.startsWith("@axis/module-")) {', "if (false) {"],
);
runMutants({ root, files: F, tests: T, mutants: M });
