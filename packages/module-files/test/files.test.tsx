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
import { TreeBody, actionOf, announcementOf, childPath, shownOf, type Entry, type Listing, type Shown } from "../src/tree.js";
import { PICK_RETRIES, PICK_RETRY_MS, PICK_TOTAL_MS, PickBody, loadPick } from "../src/pick.js";
import type { TreeState } from "../src/treeState.js";
import { activate } from "../src/module-files.js";
import { propValues, render, text, walk } from "./render.js";

// The runner starts each test file as its own process, so argv[1] is this compiled file (dist/test/); a module's files
// do not use import.meta (scripts/lint/module-rules.mjs).
const SRC = resolve(dirname(process.argv[1]!), "../../src") + "/";
const source = (f: string) => readFileSync(SRC + f, "utf8");
const HOSTILE = '<img src=x onerror="alert(1)"> ‮';
const noop = () => {};
const state = (listing: Listing, shown: Shown = { kind: "none" }, extra: Partial<TreeState> = {}): TreeState => ({ path: "", trail: [], listing, shown, ...extra });
/** The whole tree page, its heading and status line included. */
const page = (s: TreeState, onRetry: () => void = noop) => render(<TreeBody state={s} onOpen={noop} onMore={noop} onRetry={onRetry} />);
/** The page below its heading and status line (what the folder and the file pane show). */
const tree = (listing: Listing, shown: Shown = { kind: "none" }, extra: Partial<TreeState> = {}) => {
  const [root] = page(state(listing, shown, extra));
  assert.ok(root !== undefined && typeof root !== "string");
  const r = root;
  assert.deepEqual([(r.children[0] as { tag: string }).tag, (r.children[1] as { props: { role?: string } }).props.role], ["h2", "status"]);
  return [{ ...r, children: r.children.slice(2) }];
};
const entry = (e: Partial<Entry> & Pick<Entry, "kind">): Entry => ({ name: "n", displayName: "shown name", sensitive: false, ...e });
const ready = (entries: Entry[], extra: Partial<Extract<Listing, { kind: "ready" }>> = {}): Listing => ({ kind: "ready", entries, more: "idle", ...extra });

test("a failed call shows a closed sentence chosen by its code, never the error's own text", () => {
  assert.equal(failureText(new DaemonError("E_VERSION_UNSUPPORTED")), "Files are not available on this system.");
  assert.equal(failureText(new DaemonError("E_BACKPRESSURE")), TEXT.busy, "the core's in-flight cap is a busy state, not an error");
  assert.equal(failureText(new DaemonError("E_NOT_FOUND")), TEXT.gone);
  assert.equal(failureText(new DaemonError("E_UNAVAILABLE")), TEXT.unavailableNow, "the daemon's answer (a files budget too): the neutral sentence");
  assert.equal(failureText(new DaemonError("unavailable")), TEXT.notConnected, "this side not connected");
  for (const code of ["E_INTERNAL", "invalid_reply", "E_TIMEOUT"] as const) assert.equal(failureText(new DaemonError(code)), TEXT.unreadable, code);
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
  const failed = page(state({ kind: "failed", text: failureText(new DaemonError("E_VERSION_UNSUPPORTED")) }), () => retried++);
  assert.equal(text(failed), "FilesFiles are not available on this system.Files are not available on this system.Try again");
  const retry = [...walk(failed)].filter((n) => n.tag === "button");
  assert.deepEqual(retry.map((b) => text(b.children)), [TEXT.retry], "a refused listing can be asked again");
  (retry[0]!.props.onClick as () => void)();
  assert.equal(retried, 1);
  assert.deepEqual([...walk(failed)].filter((n) => n.props.role === "status").map((n) => n.children), [["Files are not available on this system."]], "one status line says it");
  const busy = tree(ready([entry({ kind: "file" })], { nextCursor: "c", more: { failed: failureText(new DaemonError("E_BACKPRESSURE")) } }));
  assert.ok(text(busy).includes("shown name") && text(busy).endsWith(TEXT.busy), "the page stays; the next page says busy");
  const loading = tree(ready([], { nextCursor: "c", more: "loading" }));
  assert.equal([...walk(loading)].find((n) => n.tag === "button")!.props.disabled, true, "one next-page call at a time");
  assert.equal(text(tree(ready([]))), TEXT.empty);
});

test("the start page: projects and workspaces by their cleaned names, each workspace opening the tree by its id", () => {
  const opened: string[] = [];
  const out = render(<PickBody state={{ kind: "ready", rows: [{ project: { id: "p1", name: HOSTILE }, workspaces: [{ id: "w1", branch: "main" }, { id: "w2", branch: null }] }, { project: { id: "p2", name: "empty" }, workspaces: [] }] }} onOpen={(id) => opened.push(id)} onRetry={noop} />);
  assert.ok(text(out).includes(HOSTILE) && text(out).includes("main") && text(out).includes(TEXT.workspace) && text(out).includes(TEXT.noWorkspaces));
  for (const b of [...walk(out)].filter((n) => n.tag === "button")) (b.props.onClick as () => void)();
  assert.deepEqual(opened, ["w1", "w2"]);
  assert.equal(text(render(<PickBody state={{ kind: "ready", rows: [] }} onOpen={noop} onRetry={noop} />)), TEXT.noProjects);
  const one = render(<PickBody state={{ kind: "ready", rows: [{ project: { id: "p1", name: "a" }, workspaces: { failed: TEXT.busy } }, { project: { id: "p2", name: "b" }, workspaces: [{ id: "w9", branch: "main" }] }] }} onOpen={noop} onRetry={noop} />);
  assert.ok(text(one).includes(TEXT.busy) && text(one).includes("main"), "one refused list fails its project only");
  assert.equal(text(render(<PickBody state={{ kind: "failed", text: TEXT.notConnected }} onOpen={noop} onRetry={noop} />)), TEXT.notConnected + TEXT.retry);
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
  assert.deepEqual(files.sort(), ["manifest.ts", "module-files.ts", "pick.tsx", "text.ts", "tree.tsx", "treeState.ts"]);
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
  assert.match(st, /this\.calls\.read\(\{ target: \{ workspaceId: this\.workspaceId \}, path: action\.path \}, this\.reading\.signal\)/);
  assert.match(t, /read: \(params, signal\) => ctx\.daemon\.request\("axis\.files\/1", "read", params, \{ signal \}\)/, "the view's read call passes the controller's params as they are");
  assert.doesNotMatch(st, /ModuleContext|\bctx\b|\.daemon\b/, "the controller holds no context and reads no daemon");
  assert.equal(st.match(/<pre\b/g), null, "the state holds no markup");
  assert.match(t, /controller\.go\(""\);\n    return \(\) => controller\.dispose\(\);\n  \}, \[ctx, workspaceId\]\);/, "the view disposes its controller when it closes");
  assert.doesNotMatch(t, /\{\s*(e|entry)\.name\s*\}/, "never a JSX child");
});

test("the start page's data: a workspace with no id is not listed; one refused list fails only its row; a refused page or a closed one", async () => {
  const replies: Record<string, unknown> = {
    "axis.projects/1 list": [{ id: "p1", name: "one" }, { id: "p2", name: "two" }, { id: "p3", name: "three" }],
    "p1": [{ branch: "main" }, { id: "w1", branch: "fix" }],
    "p2": new DaemonError("E_BACKPRESSURE"),
    "p3": [{ id: "w3", branch: null }],
  };
  const sent: unknown[] = [];
  const ctx = {
    daemon: {
      request: async (contract: string, method: string, params: object) => {
        sent.push([contract, method, params]);
        const key = contract === "axis.projects/1" ? `${contract} ${method}` : (params as { projectId: string }).projectId;
        const r = replies[key];
        if (r instanceof Error) throw r;
        return r;
      },
    },
  };
  const noWait = async () => undefined;
  assert.deepEqual(await loadPick(ctx, () => true, noWait), {
    kind: "ready",
    rows: [
      { project: { id: "p1", name: "one" }, workspaces: [{ id: "w1", branch: "fix" }] },
      { project: { id: "p2", name: "two" }, workspaces: { failed: TEXT.busy } },
      { project: { id: "p3", name: "three" }, workspaces: [{ id: "w3", branch: null }] },
    ],
  });
  const p2 = ["axis.worktrees/1", "list", { projectId: "p2" }];
  assert.deepEqual(sent.slice(1), [["axis.worktrees/1", "list", { projectId: "p1" }], ...new Array(1 + PICK_RETRIES).fill(p2), ["axis.worktrees/1", "list", { projectId: "p3" }]], "a Busy row is asked again PICK_RETRIES times before it says Busy");
  replies["axis.projects/1 list"] = new DaemonError("E_UNAVAILABLE");
  assert.deepEqual(await loadPick(ctx, () => true, noWait), { kind: "failed", text: TEXT.unavailableNow });
  replies["axis.projects/1 list"] = new DaemonError("unavailable");
  assert.deepEqual(await loadPick(ctx, () => true, noWait), { kind: "failed", text: TEXT.notConnected });
  replies["axis.projects/1 list"] = [{ id: "p1", name: "one" }];
  assert.equal(await loadPick(ctx, () => false), undefined, "a page that closed takes nothing");
  replies["axis.projects/1 list"] = [];
  assert.deepEqual(await loadPick(ctx), { kind: "ready", rows: [] });
  assert.equal(await loadPick(ctx, () => false), undefined, "nor an empty answer");
});

test("the start page offers Try again when refused, whole or per row; each Open button is named with its workspace", () => {
  let retried = 0;
  const failed = render(<PickBody state={{ kind: "failed", text: TEXT.busy }} onOpen={noop} onRetry={() => retried++} />);
  const buttons = [...walk(failed)].filter((n) => n.tag === "button");
  assert.deepEqual(buttons.map((b) => text(b.children)), [TEXT.retry]);
  (buttons[0]!.props.onClick as () => void)();
  const row = render(<PickBody state={{ kind: "ready", rows: [{ project: { id: "p1", name: "a" }, workspaces: { failed: TEXT.notConnected } }] }} onOpen={noop} onRetry={() => retried++} />);
  const rowButtons = [...walk(row)].filter((n) => n.tag === "button");
  assert.deepEqual(rowButtons.map((b) => text(b.children)), [TEXT.retry]);
  (rowButtons[0]!.props.onClick as () => void)();
  assert.equal(retried, 2);
  const ready = render(<PickBody state={{ kind: "ready", rows: [{ project: { id: "p1", name: HOSTILE }, workspaces: [{ id: "w1", branch: "fix/a" }, { id: "w2", branch: "fix/b" }] }] }} onOpen={noop} onRetry={noop} />);
  const nodes = [...walk(ready)];
  const ids = new Map(nodes.filter((n) => typeof n.props.id === "string").map((n) => [n.props.id as string, n]));
  const opens = nodes.filter((n) => n.tag === "button");
  const names = opens.map((b) => (b.props["aria-labelledby"] as string).split(" ").map((id) => text(ids.get(id)!.children)).join(" "));
  assert.deepEqual(names, ["Open fix/a", "Open fix/b"], "unique accessible names, from the cleaned text by id");
  const section = nodes.find((n) => n.tag === "section")!;
  assert.equal(text(ids.get(section.props["aria-labelledby"] as string)!.children), HOSTILE);
  assert.ok(!propValues(ready).some((v) => v.includes("onerror") || v.includes("fix/")), "no daemon string in an attribute: ids are the page's own");
});

test("a link's, a special file's or an unnamed entry's name is never shown, only its display name", () => {
  const out = tree(ready([entry({ kind: "symlink", name: "LINK-NAME", displayName: "link", escapes: true }), entry({ kind: "other", name: "FIFO-NAME", displayName: "fifo" })]));
  assert.ok(text(out).includes("link") && text(out).includes("fifo"));
  assert.ok(!text(out).includes("LINK-NAME") && !text(out).includes("FIFO-NAME"));
  assert.ok(!propValues(out).some((v) => v.includes("-NAME")));
});

test("where the page is: the folder's trail and the shown file's display name, as text; a capped folder says so with no next page", () => {
  const out = page(state(ready([]), { kind: "text", text: "x", suspicious: false }, { path: "SRC/LIB", trail: ["src", HOSTILE], file: "a.ts" }));
  const nodes = [...walk(out)];
  assert.deepEqual(nodes.find((n) => n.tag === "h2")!.children, [`Files / src / ${HOSTILE}`], "one text node of cleaned names");
  assert.equal(nodes.find((n) => n.tag === "h2")!.props.tabIndex, -1, "the heading takes focus on a folder change");
  assert.deepEqual(nodes.find((n) => n.tag === "h3")!.children, ["a.ts"]);
  assert.ok(!text(out).includes("SRC/LIB"), "the path of names is never shown");
  assert.equal(page(state(ready([]), { kind: "none" }, { file: "a.ts" })).length, 1);
  assert.equal([...walk(page(state(ready([]), { kind: "none" }, { file: "a.ts" })))].filter((n) => n.tag === "h3").length, 0, "no file named when none is shown");
  const capped = tree(ready([entry({ kind: "file" })], { capped: true }));
  assert.ok(text(capped).includes(TEXT.capped));
  assert.equal([...walk(capped)].filter((n) => n.tag === "button" && text(n.children) === TEXT.more).length, 0);
});

test("the status line says one closed sentence for the page's state", () => {
  const r = ready([]);
  assert.equal(announcementOf({ kind: "loading" }, { kind: "none" }), TEXT.loading);
  assert.equal(announcementOf({ kind: "failed", text: TEXT.busy }, { kind: "none" }), TEXT.busy);
  assert.equal(announcementOf(r, { kind: "none" }), TEXT.folderShown);
  assert.equal(announcementOf(ready([], { more: { failed: TEXT.busy } }), { kind: "none" }), TEXT.busy);
  assert.equal(announcementOf(r, { kind: "loading" }), TEXT.loading);
  assert.equal(announcementOf(ready([], { more: { failed: TEXT.busy } }), { kind: "loading" }), TEXT.busy, "a settled refusal outranks a pending read");
  assert.equal(announcementOf(ready([], { more: { failed: TEXT.busy } }), { kind: "text", text: "x", suspicious: false }), TEXT.fileShown, "a settled file outranks it");
  assert.equal(announcementOf(r, { kind: "text", text: HOSTILE, suspicious: false }), TEXT.fileShown, "never the file's text");
  assert.equal(announcementOf(r, { kind: "sensitive" }), TEXT.sensitive);
  assert.equal(announcementOf(r, { kind: "notShown", size: 2048 }), "Not shown here (2 KB)");
  assert.equal(announcementOf(r, { kind: "failed", text: TEXT.gone }), TEXT.gone);
  assert.equal(failureText(new DaemonError("E_INVALID_ARGUMENT")), TEXT.notOpenable, "refused here: worded as what is true");
});

test("the start page asks a Busy call again, PICK_RETRY_MS apart, so a long list loads every row; a closed page stops asking", async () => {
  let busyLeft = 2;
  const waits: number[] = [];
  const ctx = {
    daemon: {
      request: async (contract: string, _method: string, params: object) => {
        if (contract === "axis.projects/1") return Array.from({ length: 50 }, (_, i) => ({ id: `p${i}`, name: `n${i}` }));
        if ((params as { projectId: string }).projectId === "p20" && busyLeft-- > 0) throw new DaemonError("E_BACKPRESSURE");
        return [{ id: `w-${(params as { projectId: string }).projectId}`, branch: "main" }];
      },
    },
  };
  let asked = 0;
  const counted = { daemon: { request: (c: string, m: string, p: object) => (asked++, ctx.daemon.request(c, m, p)) } };
  const got = await loadPick(counted, () => true, async (ms) => void waits.push(ms));
  assert.equal(got?.kind, "ready");
  assert.equal(got?.kind === "ready" ? got.rows.filter((r) => Array.isArray(r.workspaces)).length : 0, 50, "every row loaded");
  assert.deepEqual(waits, [PICK_RETRY_MS, PICK_RETRY_MS]);
  assert.equal(asked, 1 + 50 + 2, "the two Busy answers were asked again, nothing else");
  let open = true;
  busyLeft = 5;
  asked = 0;
  const closing = loadPick(counted, () => open, async () => void (open = false));
  assert.equal(await closing, undefined, "a page closed while waiting takes nothing");
  assert.equal(asked, 1 + 21, "and asks nothing after it closed");
  const waitsBefore = waits.length;
  open = true;
  const closesFirst = { daemon: { request: async (c: string, m: string, p: object) => {
    if ((p as { projectId?: string }).projectId === "p3") {
      open = false;
      throw new DaemonError("E_BACKPRESSURE");
    }
    return ctx.daemon.request(c, m, p);
  } } };
  assert.equal(await loadPick(closesFirst, () => open, async (ms) => void waits.push(ms)), undefined);
  assert.equal(waits.length, waitsBefore, "a page that closed before its Busy answer does not even wait");
  const refused = { daemon: { request: async () => ((asked++), Promise.reject(new DaemonError("E_NOT_FOUND"))) } };
  asked = 0;
  assert.deepEqual(await loadPick(refused, () => true, async () => undefined), { kind: "failed", text: TEXT.gone });
  assert.equal(asked, 1, "a refusal that is not Busy is never asked again");
  assert.equal(failureText(new DaemonError("E_CANCELLED")), TEXT.unreadable, "a cancelled call is never shown, and maps to the closed fallback");
});

test("the start page against an always-Busy daemon: exactly 1 + PICK_RETRIES asks a call, and all asking again stops at PICK_TOTAL_MS", async () => {
  assert.equal(TEXT.busy, "Busy right now. Try again in a moment.", "the Busy sentence, true for every cause");
  assert.equal(failureText(new DaemonError("E_BACKPRESSURE")), "Busy right now. Try again in a moment.");
  let asked = 0;
  const busy = { daemon: { request: async () => ((asked++), Promise.reject(new DaemonError("E_BACKPRESSURE"))) } };
  assert.deepEqual(await loadPick(busy, () => true, async () => undefined, () => 0), { kind: "failed", text: TEXT.busy });
  assert.equal(asked, 1 + PICK_RETRIES, "bounded: never an endless retry");
  const clock = { t: 0 };
  let rowAsks = 0;
  const slow = { daemon: { request: async (c: string) => {
    if (c === "axis.projects/1") return Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, name: `n${i}` }));
    rowAsks++;
    throw new DaemonError("E_BACKPRESSURE");
  } } };
  const got = await loadPick(slow, () => true, async (ms) => void (clock.t += ms), () => clock.t);
  assert.equal(PICK_TOTAL_MS, 10_000);
  assert.ok(clock.t <= PICK_TOTAL_MS, `waited ${clock.t} ms in all`);
  assert.equal(got?.kind === "ready" ? got.rows.filter((r) => !Array.isArray(r.workspaces)).length : -1, 5, "past the cap each row is Busy at once, with its Try again");
  assert.equal(rowAsks, 5 + Math.floor(PICK_TOTAL_MS / PICK_RETRY_MS), "each row asked once, plus every wait the 10 s cap allows (33), then Busy at once");
});

