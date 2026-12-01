// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The tree's order rules (treeState.ts), with every reply settled by hand: a later answer for an earlier folder, page or
// file is dropped; one next page at a time; a refused listing can be asked again; a closed view takes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DaemonError } from "@axis/shell-sdk";
import { TEXT } from "../src/text.js";
import { treeCalls } from "../src/tree.js";
import { AXIS_FILES_MAX_ENTRIES, TreeController, parentOf, type Entry, type TreeState } from "../src/treeState.js";

interface Call {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly signal: AbortSignal | undefined;
  resolve(v: unknown): void;
  reject(e: unknown): void;
}

function rig(maxEntries?: number) {
  const calls: Call[] = [];
  const states: TreeState[] = [];
  const ctx = {
    daemon: {
      request: (contract: string, method: string, params: object, options?: { readonly signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          assert.equal(contract, "axis.files/1");
          calls.push({ method, params: params as Record<string, unknown>, signal: options?.signal, resolve, reject });
        }),
    },
  };
  // The view's own calls over the fake context (tree.tsx treeCalls): the pairs, params and per-call signal as sent.
  const made = treeCalls(ctx);
  const tree = maxEntries === undefined ? new TreeController(made, "ws-1", (s) => states.push(s)) : new TreeController(made, "ws-1", (s) => states.push(s), maxEntries);
  return { tree, calls, states, last: () => states[states.length - 1]! };
}
const flush = () => new Promise((r) => setImmediate(r));
const file = (name: string, extra: Partial<Entry> = {}): Entry => ({ name, displayName: name, kind: "file", sensitive: false, ...extra });
const dir = (name: string): Entry => ({ name, displayName: name, kind: "dir", sensitive: false });
const names = (s: TreeState) => (s.listing.kind === "ready" ? s.listing.entries.map((e) => e.name) : s.listing.kind);
const text = (t: string) => ({ kind: "text", text: t, size: t.length, complete: true, suspicious: false });

test("a folder's first page, with the target and path only", async () => {
  const { tree, calls, last } = rig();
  tree.go("");
  assert.deepEqual(calls.map((c) => [c.method, c.params]), [["list", { target: { workspaceId: "ws-1" }, path: "" }]]);
  assert.deepEqual(last().listing, { kind: "loading" });
  calls[0]!.resolve({ entries: [dir("src")], nextCursor: "c1" });
  await flush();
  assert.deepEqual(last().listing, { kind: "ready", entries: [dir("src")], nextCursor: "c1", more: "idle" });
});

test("a page that answers after the folder changed is dropped", async () => {
  const { tree, calls, last } = rig();
  tree.go("");
  tree.go("src");
  calls[1]!.resolve({ entries: [file("b.ts")] });
  calls[0]!.resolve({ entries: [file("ROOT-STALE")] });
  await flush();
  assert.equal(last().path, "src");
  assert.deepEqual(names(last()), ["b.ts"]);
  // A refusal for a folder left before it answered is dropped too.
  tree.go("lib");
  tree.go("doc");
  calls[2]!.reject(new DaemonError("E_INTERNAL"));
  await flush();
  assert.equal(last().path, "doc");
  assert.deepEqual(last().listing, { kind: "loading" }, "the refusal for lib is not shown on doc");
});

test("the next page: one at a time, joined to the folder, dropped when the folder changed first", async () => {
  const { tree, calls, last } = rig();
  tree.go("many");
  calls[0]!.resolve({ entries: [file("a")], nextCursor: "c1" });
  await flush();
  tree.more();
  tree.more();
  assert.equal(calls.length, 2, "a second next-page call waits for the first");
  assert.deepEqual(calls[1]!.params, { target: { workspaceId: "ws-1" }, path: "many", cursor: "c1" });
  calls[1]!.resolve({ entries: [file("b")] });
  await flush();
  const l = last().listing;
  assert.ok(l.kind === "ready" && l.entries.map((e) => e.name).join() === "a,b" && l.nextCursor === undefined && l.more === "idle");
  tree.more();
  assert.equal(calls.length, 2, "no next page past the last");
  // A page for a folder left before it answered is not joined to the new one.
  tree.go("many");
  calls[2]!.resolve({ entries: [file("a")], nextCursor: "c1" });
  await flush();
  tree.more();
  tree.go("other");
  // The new folder's page lands first, so a stale page would find a ready listing to join.
  calls[4]!.resolve({ entries: [file("x")] });
  await flush();
  calls[3]!.resolve({ entries: [file("STALE-PAGE")] });
  await flush();
  assert.deepEqual(names(last()), ["x"]);
});

test("a refused next page keeps the folder and says its closed sentence; the busy cap is busy", async () => {
  const { tree, calls, last } = rig();
  tree.go("");
  calls[0]!.resolve({ entries: [file("a")], nextCursor: "c1" });
  await flush();
  tree.more();
  calls[1]!.reject(new DaemonError("E_BACKPRESSURE"));
  await flush();
  const l = last().listing;
  assert.ok(l.kind === "ready" && l.entries.length === 1 && typeof l.more === "object" && l.more.failed === TEXT.busy);
  tree.more();
  assert.equal(calls.length, 3, "and can be asked again");
});

test("only the latest file asked for is shown; a sensitive file or a new folder ends a read in flight", async () => {
  const { tree, calls, last } = rig();
  tree.go("");
  calls[0]!.resolve({ entries: [] });
  await flush();
  tree.open(file("a.ts"));
  tree.open(file("b.ts"));
  assert.deepEqual(calls.slice(1).map((c) => c.params), [{ target: { workspaceId: "ws-1" }, path: "a.ts" }, { target: { workspaceId: "ws-1" }, path: "b.ts" }]);
  calls[2]!.resolve(text("B"));
  calls[1]!.resolve(text("A-STALE"));
  await flush();
  assert.deepEqual(last().shown, { kind: "text", text: "B", suspicious: false });
  tree.open(file("c.ts"));
  tree.open(file(".env", { sensitive: true }));
  assert.equal(calls.length, 4, "no read for the sensitive file");
  calls[3]!.resolve(text("C-STALE"));
  await flush();
  assert.deepEqual(last().shown, { kind: "sensitive" });
  tree.open(file("d.ts"));
  tree.go("src");
  calls[4]!.reject(new DaemonError("E_BACKPRESSURE"));
  await flush();
  assert.deepEqual(last().shown, { kind: "none" }, "a read for the folder left is dropped");
});

test("links, special files and unnamed entries send nothing; a folder is entered by its name", async () => {
  const { tree, calls, last } = rig();
  tree.go("");
  for (const e of [{ ...file("l"), kind: "symlink" as const, escapes: true }, { ...file("o"), kind: "other" as const }, { ...file("n"), name: null }]) tree.open(e);
  assert.equal(calls.length, 1);
  tree.open({ ...dir("SRC-NAME"), displayName: "shown" });
  assert.equal(last().path, "SRC-NAME");
  assert.deepEqual(calls[1]!.params, { target: { workspaceId: "ws-1" }, path: "SRC-NAME" });
  assert.equal(parentOf("a/b/c"), "a/b");
  assert.equal(parentOf("a"), "");
  assert.equal(parentOf(""), undefined);
});

test("a refused listing can be asked again; a closed view takes no answer", async () => {
  const { tree, calls, last, states } = rig();
  tree.go("src");
  calls[0]!.reject(new DaemonError("E_BACKPRESSURE"));
  await flush();
  assert.deepEqual(last().listing, { kind: "failed", text: TEXT.busy });
  tree.retry();
  assert.deepEqual(calls[1]!.params, { target: { workspaceId: "ws-1" }, path: "src" });
  tree.open(file("a"));
  tree.dispose();
  const seen = states.length;
  calls[1]!.resolve({ entries: [] });
  calls[2]!.resolve(text("late"));
  await flush();
  assert.equal(states.length, seen, "nothing after dispose");
});

test("a refused next page for a folder left before it answered is dropped", async () => {
  const { tree, calls, last } = rig();
  tree.go("a");
  calls[0]!.resolve({ entries: [file("a1")], nextCursor: "c1" });
  await flush();
  tree.more();
  tree.go("b");
  calls[2]!.resolve({ entries: [file("b1")], nextCursor: "c2" });
  await flush();
  calls[1]!.reject(new DaemonError("E_BACKPRESSURE"));
  await flush();
  const l = last().listing;
  assert.ok(l.kind === "ready" && l.more === "idle", "b's listing does not take a's refusal");
});

test("a folder keeps at most the cap of entries, then no next page", async () => {
  assert.equal(AXIS_FILES_MAX_ENTRIES, 5000);
  const { tree, calls, last } = rig(5);
  tree.go("");
  calls[0]!.resolve({ entries: ["a", "b", "c"].map((n) => file(n)), nextCursor: "c1" });
  await flush();
  tree.more();
  calls[1]!.resolve({ entries: ["d", "e", "f"].map((n) => file(n)), nextCursor: "c2" });
  await flush();
  const l = last().listing;
  assert.deepEqual(l.kind === "ready" && [l.entries.map((e) => e.name).join(""), l.capped, l.nextCursor], ["abcde", true, undefined]);
  tree.more();
  assert.equal(calls.length, 2, "no next page past the cap");
  // Exactly at the cap with no further page: not capped.
  const exact = rig(3);
  exact.tree.go("");
  exact.calls[0]!.resolve({ entries: ["a", "b", "c"].map((n) => file(n)) });
  await flush();
  const e = exact.last().listing;
  assert.ok(e.kind === "ready" && e.capped === undefined && e.entries.length === 3);
  // At the cap with a next page: capped, no cursor.
  const more = rig(3);
  more.tree.go("");
  more.calls[0]!.resolve({ entries: ["a", "b", "c"].map((n) => file(n)), nextCursor: "c1" });
  await flush();
  const m = more.last().listing;
  assert.ok(m.kind === "ready" && m.capped === true && m.nextCursor === undefined);
});

test("a disposed controller stays dead: nothing sent, nothing taken", async () => {
  const { tree, calls, states } = rig();
  tree.go("");
  tree.dispose();
  const seen = states.length;
  tree.go("src");
  tree.retry();
  tree.up();
  tree.open(file("a"));
  tree.open(dir("d"));
  tree.more();
  assert.equal(calls.length, 1, "no call after dispose");
  calls[0]!.resolve({ entries: [], nextCursor: "c" });
  await flush();
  assert.equal(states.length, seen);
});

test("the trail of folder display names follows go, open and up; the file shown is named by its display name", async () => {
  const { tree, calls, last } = rig();
  tree.go("");
  tree.open({ ...dir("SRC"), displayName: "src" });
  tree.open({ ...dir("LIB"), displayName: "lib" });
  assert.deepEqual([last().path, last().trail], ["SRC/LIB", ["src", "lib"]]);
  tree.open({ ...file("A"), displayName: "a.ts" });
  assert.equal(last().file, "a.ts");
  tree.open({ ...file(".env"), displayName: ".env", sensitive: true });
  assert.equal(last().file, ".env");
  tree.up();
  assert.deepEqual([last().path, last().trail, last().file], ["SRC", ["src"], undefined], "a new folder names no file");
  tree.retry();
  assert.deepEqual([last().path, last().trail], ["SRC", ["src"]]);
  tree.up();
  tree.up();
  assert.deepEqual([last().path, last().trail], ["", []]);
  assert.equal(calls.filter((c) => c.method === "list").length, 6, "the root stays: up at the root sends nothing");
});

test("a call no longer wanted is cancelled: a new folder ends its list, page and read; a new file or a sensitive one ends the read; dispose ends all", async () => {
  const { tree, calls } = rig();
  const aborted = () => calls.map((c) => c.signal?.aborted);
  tree.go("");
  calls[0]!.resolve({ entries: [dir("a"), file("f1"), file("f2"), file("key", { sensitive: true })], nextCursor: "c1" });
  await flush();
  tree.more();
  tree.open(file("f1"));
  assert.deepEqual(calls.map((c) => c.method), ["list", "list", "read"]);
  assert.ok(calls.every((c) => c.signal instanceof AbortSignal), "every call carries its signal");
  assert.equal(calls[0]!.signal, calls[1]!.signal, "a folder's page shares its listing's signal");
  tree.open(file("f2"));
  assert.deepEqual(aborted(), [false, false, true, false], "the earlier read is cancelled, the folder's calls are not");
  tree.open(file("key", { sensitive: true }));
  assert.deepEqual(aborted(), [false, false, true, true], "a sensitive file ends the read in flight");
  tree.open(file("f1"));
  tree.go("a");
  assert.deepEqual(aborted(), [true, true, true, true, true, false], "a new folder cancels the old folder's calls and the read");
  tree.open(file("f2"));
  tree.dispose();
  assert.ok(aborted().every((a) => a === true), "dispose cancels everything in flight");
  calls[5]!.reject(new DaemonError("E_CANCELLED"));
  calls[6]!.reject(new DaemonError("E_CANCELLED"));
  await flush();
});
