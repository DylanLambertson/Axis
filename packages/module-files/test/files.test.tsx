// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The files module (OS-14a): its sentences, its states from the stateless bodies, and the pins that its source never shows
// an entry's name, never shows file text outside one <pre> text node, and never names the reveal parameter.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DaemonError, ModuleError, readManifest } from "@axis/shell-sdk";
import { manifest } from "../src/manifest.js";
import { TEXT, failureText, sizeText } from "../src/text.js";
import { TreeBody, actionOf, childPath, shownOf, type Entry, type Listing, type Shown } from "../src/tree.js";
import { PickBody } from "../src/pick.js";
import { activate } from "../src/index.js";
import { propValues, render, text, walk } from "./render.js";

// The runner starts each test file as its own process, so argv[1] is this compiled file (dist/test/); a module's files
// do not use import.meta (scripts/lint/module-rules.mjs).
const SRC = resolve(dirname(process.argv[1]!), "../../src") + "/";
const source = (f: string) => readFileSync(SRC + f, "utf8");
const HOSTILE = '<img src=x onerror="alert(1)"> ‮';
const noop = () => {};
const tree = (listing: Listing, shown: Shown = { kind: "none" }) => render(<TreeBody listing={listing} shown={shown} onOpen={noop} onMore={noop} onRetry={noop} />);
const entry = (e: Partial<Entry> & Pick<Entry, "kind">): Entry => ({ name: "n", displayName: "shown name", sensitive: false, ...e });
const ready = (entries: Entry[], extra: Partial<Extract<Listing, { kind: "ready" }>> = {}): Listing => ({ kind: "ready", entries, more: "idle", ...extra });

test("a failed call shows a closed sentence chosen by its code, never the error's own text", () => {
  assert.equal(failureText(new DaemonError("E_VERSION_UNSUPPORTED")), "Files are not available on this system.");
  assert.equal(failureText(new DaemonError("E_BACKPRESSURE")), TEXT.busy, "the core's in-flight cap is a busy state, not an error");
  assert.equal(failureText(new DaemonError("E_NOT_FOUND")), TEXT.gone);
  assert.equal(failureText(new DaemonError("E_UNAVAILABLE")), TEXT.notConnected);
  assert.equal(failureText(new DaemonError("unavailable")), TEXT.notConnected);
  for (const code of ["E_INTERNAL", "E_POLICY_DENIED", "invalid_reply", "E_TIMEOUT"] as const) assert.equal(failureText(new DaemonError(code)), TEXT.unreadable, code);
  assert.equal(failureText(new ModuleError("module_disabled")), TEXT.unreadable);
  const forged = Object.assign(new Error(HOSTILE), { code: "E_BACKPRESSURE" });
  assert.equal(failureText(forged), TEXT.unreadable, "only the SDK's error classes carry a code");
  for (const v of [undefined, null, HOSTILE, { code: "E_NOT_FOUND" }]) assert.equal(failureText(v), TEXT.unreadable);
  assert.ok(Object.isFrozen(TEXT));
});

test("sizes, child paths and what a read shows", () => {
  assert.deepEqual([0, 1023, 1024, 1536, 1024 * 1024, 5 * 1024 * 1024 + 1].map(sizeText), ["0 B", "1023 B", "1 KB", "2 KB", "1.0 MB", "5.0 MB"]);
  assert.equal(childPath("", "a"), "a");
  assert.equal(childPath("a/b", "c"), "a/b/c");
  assert.deepEqual(shownOf({ kind: "text", text: "x", size: 1, complete: true, suspicious: false }), { kind: "text", text: "x", suspicious: false });
  assert.deepEqual(shownOf({ kind: "text", text: "x", size: 1, complete: true, suspicious: true }), { kind: "text", text: "x", suspicious: true });
  assert.deepEqual(shownOf({ kind: "text", text: "x", size: 9_000_000, complete: false, suspicious: false }), { kind: "notShown", size: 9_000_000 }, "a cut text is not shown");
  assert.deepEqual(shownOf({ kind: "binary", size: 4096 }), { kind: "notShown", size: 4096 });
});

test("opening: a folder is entered and a named file read by its name's path; sensitive is closed with no read; links are never followed", () => {
  assert.deepEqual(actionOf(entry({ kind: "dir", name: "src" }), ""), { kind: "enter", path: "src" });
  assert.deepEqual(actionOf(entry({ kind: "dir", name: "lib", displayName: "LIB-SHOWN" }), "src"), { kind: "enter", path: "src/lib" }, "the name, never the display name");
  assert.deepEqual(actionOf(entry({ kind: "file", name: "a.ts", displayName: "x" }), "src/lib"), { kind: "read", path: "src/lib/a.ts" });
  assert.deepEqual(actionOf(entry({ kind: "file", name: ".env", sensitive: true }), ""), { kind: "sensitive" });
  for (const e of [entry({ kind: "symlink", escapes: false }), entry({ kind: "symlink", escapes: true }), entry({ kind: "other" }), entry({ kind: "file", name: null }), entry({ kind: "dir", name: null })]) {
    assert.deepEqual(actionOf(e, ""), { kind: "none" }, `${e.kind} ${e.name}`);
  }
});

test("file text is ONE text node in a <pre>, however hostile, and nowhere else", () => {
  const body = HOSTILE + "\n</pre><script>x</script>";
  const out = tree(ready([]), { kind: "text", text: body, suspicious: false });
  const pres = [...walk(out)].filter((n) => n.tag === "pre");
  assert.equal(pres.length, 1);
  assert.deepEqual(pres[0]!.children, [body], "exactly one string child");
  assert.deepEqual(Object.keys(pres[0]!.props), ["className"]);
  assert.ok(!propValues(out).some((v) => v.includes("onerror")), "no attribute carries it");
  assert.equal([...walk(out)].filter((n) => n.tag !== "pre" && n.children.some((c) => c === body)).length, 0);
  assert.ok(!text(out).includes(TEXT.suspicious));
  const marked = tree(ready([]), { kind: "text", text: "a\u202eb", suspicious: true });
  assert.ok(text(marked).includes(TEXT.suspicious), "hidden or direction-changing characters are said, as a closed note");
  assert.deepEqual([...walk(marked)].filter((n) => n.tag === "pre").map((p) => p.children), [["a\u202eb"]], "the text itself is still one text node");
});

test("an entry shows its display name only; its name is never shown or put in an attribute", () => {
  const out = tree(ready([entry({ kind: "file", name: "REAL-NAME", displayName: HOSTILE }), entry({ kind: "dir", name: "DIR-NAME", displayName: "docs" })]));
  assert.ok(text(out).includes(HOSTILE) && text(out).includes("docs"));
  assert.ok(!text(out).includes("REAL-NAME") && !text(out).includes("DIR-NAME"));
  assert.ok(!propValues(out).some((v) => v.includes("REAL-NAME") || v.includes("DIR-NAME") || v.includes("onerror")));
  assert.equal([...walk(out)].filter((n) => n.tag === "button").length, 2, "a file and a folder open");
});

test("a symlink is shown as a link and never opened; a special file and an unnamed entry are text too", () => {
  const out = tree(ready([entry({ kind: "symlink", displayName: "out", escapes: true }), entry({ kind: "symlink", displayName: "in", escapes: false }), entry({ kind: "other", displayName: "fifo" }), entry({ kind: "file", name: null, displayName: "bad�" })]));
  assert.equal([...walk(out)].filter((n) => n.tag === "button").length, 0, "nothing to open");
  for (const s of [TEXT.outside, TEXT.inside, TEXT.other, TEXT.unnamed]) assert.ok(text(out).includes(s), s);
});

test("a sensitive file is the closed sentence with no control at all; binary and cut text show 'Not shown here' and the size", () => {
  const sensitive = tree(ready([]), { kind: "sensitive" });
  assert.equal(text(sensitive), "This folder is empty.Sensitive file: not shown.");
  assert.equal([...walk(sensitive)].filter((n) => ["button", "a", "input"].includes(n.tag)).length, 0, "no reveal control");
  assert.equal(text(tree(ready([]), { kind: "notShown", size: 2048 })), "This folder is empty.Not shown here (2 KB)");
});

test("failures and the busy state are closed sentences in a status line; paging keeps the entries", () => {
  let retried = 0;
  const failed = render(<TreeBody listing={{ kind: "failed", text: failureText(new DaemonError("E_VERSION_UNSUPPORTED")) }} shown={{ kind: "none" }} onOpen={noop} onMore={noop} onRetry={() => retried++} />);
  assert.equal(text(failed), "Files are not available on this system.Try again");
  const retry = [...walk(failed)].filter((n) => n.tag === "button");
  assert.deepEqual(retry.map((b) => text(b.children)), [TEXT.retry], "a refused listing can be asked again");
  (retry[0]!.props.onClick as () => void)();
  assert.equal(retried, 1);
  assert.deepEqual([...walk(failed)].filter((n) => n.props.role === "status").map((n) => n.children), [["Files are not available on this system."]]);
  const busy = tree(ready([entry({ kind: "file" })], { nextCursor: "c", more: { failed: failureText(new DaemonError("E_BACKPRESSURE")) } }));
  assert.ok(text(busy).includes("shown name") && text(busy).endsWith(TEXT.busy), "the page stays; the next page says busy");
  const loading = tree(ready([], { nextCursor: "c", more: "loading" }));
  assert.equal([...walk(loading)].find((n) => n.tag === "button")!.props.disabled, true, "one next-page call at a time");
  assert.equal(text(tree(ready([]))), TEXT.empty);
});

test("the start page: projects and workspaces by their cleaned names, each workspace opening the tree by its id", () => {
  const opened: string[] = [];
  const out = render(<PickBody state={{ kind: "ready", rows: [{ project: { id: "p1", name: HOSTILE }, workspaces: [{ id: "w1", branch: "main" }, { id: "w2", branch: null }] }, { project: { id: "p2", name: "empty" }, workspaces: [] }] }} onOpen={(id) => opened.push(id)} />);
  assert.ok(text(out).includes(HOSTILE) && text(out).includes("main") && text(out).includes(TEXT.workspace) && text(out).includes(TEXT.noWorkspaces));
  for (const b of [...walk(out)].filter((n) => n.tag === "button")) (b.props.onClick as () => void)();
  assert.deepEqual(opened, ["w1", "w2"]);
  assert.equal(text(render(<PickBody state={{ kind: "ready", rows: [] }} onOpen={noop} />)), TEXT.noProjects);
  const one = render(<PickBody state={{ kind: "ready", rows: [{ project: { id: "p1", name: "a" }, workspaces: { failed: TEXT.busy } }, { project: { id: "p2", name: "b" }, workspaces: [{ id: "w9", branch: "main" }] }] }} onOpen={noop} />);
  assert.ok(text(one).includes(TEXT.busy) && text(one).includes("main"), "one refused list fails its project only");
  assert.equal(text(render(<PickBody state={{ kind: "failed", text: TEXT.notConnected }} onOpen={noop} />)), TEXT.notConnected);
});

test("the manifest reads, its id matches the package, and activate binds exactly its two routes", () => {
  const r = readManifest(manifest);
  assert.ok(r.ok);
  assert.equal(manifest.id, "axis.files");
  assert.deepEqual(manifest.requires.contracts, { "axis.files/1": ["list", "read"], "axis.projects/1": ["list"], "axis.worktrees/1": ["list"] });
  const bound = new Map<string, unknown>();
  activate({ bind: { route: (id: string, c: unknown) => bound.set(id, c) } } as never);
  assert.deepEqual([...bound.keys()], ["pick", "tree"]);
  assert.equal((bound.get("tree") as (p: object) => unknown)({}), null, "the tree needs a workspace");
});

test("source pins: no reveal anywhere, no raw HTML, one <pre> holding the text, and an entry's name only sent back", () => {
  const files = readdirSync(SRC).filter((f) => /\.tsx?$/.test(f));
  assert.deepEqual(files.sort(), ["index.ts", "manifest.ts", "pick.tsx", "text.ts", "tree.tsx", "treeState.ts"]);
  for (const f of files) {
    const s = source(f).replace(/^\/\/.*$/gm, "");
    assert.doesNotMatch(s, /reveal/i, `${f}: the reveal parameter is never named`);
    assert.doesNotMatch(s, /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.|createElement\(\s*["']/, f);
  }
  const t = source("tree.tsx").replace(/^\s*\/\/.*$/gm, "");
  const st = source("treeState.ts").replace(/^\s*\/\/.*$/gm, "");
  assert.equal(t.match(/<pre\b/g)?.length, 1);
  assert.match(t, /<pre className="axis-files__text">\{shown\.text\}<\/pre>/);
  // Every use of an entry's name is a null check or a child path sent back to the service.
  const uses = (t + "\n" + st).match(/.{0,18}\b(e|entry)\.name\b.{0,9}/g) ?? [];
  assert.equal(uses.length, 4, uses.join(" | "));
  for (const u of uses) assert.match(u, /(e|entry)\.name === null|childPath\(parent, entry\.name\)/, u);
  // The read sends the action's path and nothing else: the reveal parameter never appears (above), and no spread of a value.
  assert.match(st, /ctx\.daemon\.request\("axis\.files\/1", "read", \{ target: \{ workspaceId: this\.workspaceId \}, path: action\.path \}\)/);
  assert.equal(st.match(/<pre\b/g), null, "the state holds no markup");
  assert.doesNotMatch(t, /\{\s*(e|entry)\.name\s*\}/, "never a JSX child");
});
