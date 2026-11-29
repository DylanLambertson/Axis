// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-7: intents (shell-modules.md section 8): the strict payload reader and dispatch by priority.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readIntentPayload, type IntentPayload } from "../src/index.js";
import { hostOf, ns, recorder } from "./harness.js";

const code = (intent: unknown, payload: unknown) => {
  const r = readIntentPayload(intent, payload);
  return r.ok ? "ok" : r.code;
};
const FILE = "a".repeat(64);
const PTY = `pty_${"a".repeat(32)}`;

test("payloads: closed keys, ids, absent versus undefined", () => {
  assert.equal(code("openFile", { workspaceId: "ws_1", path: "src/a.ts" }), "ok");
  assert.equal(code("openFile", { workspaceId: "ws_1", path: "src/a.ts", line: 1 }), "ok");
  assert.equal(code("openFile", { workspaceId: "ws_1", path: "src/a.ts", line: undefined }), "intent_invalid");
  assert.equal(code("openFile", { workspaceId: "ws_1", path: "src/a.ts", extra: 1 }), "intent_invalid");
  assert.equal(code("openFile", { path: "src/a.ts" }), "intent_invalid");
  assert.equal(code("openDiff", { workspaceId: "ws_1", fileId: FILE }), "ok");
  for (const fileId of ["short", "A".repeat(64), "a".repeat(63), "a".repeat(65)]) assert.equal(code("openDiff", { workspaceId: "ws_1", fileId }), "intent_invalid", fileId);
  assert.equal(code("openDiff", { workspaceId: "ws_1", path: "a" }), "intent_invalid", "another intent's key");
  assert.equal(code("openTerminal", { workspaceId: "ws_1", terminalId: PTY }), "ok");
  assert.equal(code("openTerminal", { workspaceId: "ws_1", terminalId: `pty_${"A".repeat(32)}` }), "intent_invalid");
  for (const ws of ["", "-x", "a/b", "x".repeat(65), 1, null]) assert.equal(code("openDiff", { workspaceId: ws }), "intent_invalid", String(ws));
  assert.equal(code("openUrl", { workspaceId: "ws_1" }), "intent_unknown");
  assert.equal(code("__proto__", {}), "intent_unknown");
  for (const p of [null, [], "x", Object.create({ workspaceId: "ws_1" })]) assert.equal(code("openDiff", p), "intent_invalid");
  assert.equal(code("openDiff", Object.assign(Object.create(null), { workspaceId: "ws_1" })), "ok");
});

test("lines: safe integers from 1 to 10,000,000", () => {
  for (const line of [1, 10_000_000]) assert.equal(code("openFile", { workspaceId: "w", path: "a", line }), "ok", String(line));
  for (const line of [0, -1, 10_000_001, 1.5, Number.NaN, Infinity, "3", 2 ** 53]) assert.equal(code("openFile", { workspaceId: "w", path: "a", line }), "intent_invalid", String(line));
});

test("paths: worktree-relative only, never decoded, at most 4096 UTF-8 bytes", () => {
  for (const ok of ["a", "a/b/c.ts", "%2e%2e/x", "dir with space/é.ts", "..a/b..", "é".repeat(2048)]) assert.equal(code("openFile", { workspaceId: "w", path: ok }), "ok", ok.slice(0, 20));
  for (const bad of ["", "/etc/passwd", "a/../b", "..", "./a", "a//b", "a/", "a\\b", "C:/x", "c:x", "\\\\server\\share", "a\u0000b", "a\u0085b", "a\u007fb", "a\u202eb", "a\u200bb", "a\u2028b", "é".repeat(2049), "a".repeat(4097)]) {
    assert.equal(code("openFile", { workspaceId: "w", path: bad }), "intent_invalid", JSON.stringify(bad.slice(0, 20)));
  }
});

test("accessor and Proxy payloads are refused without running them; the result is a frozen snapshot", () => {
  let runs = 0;
  assert.equal(code("openDiff", { get workspaceId() { runs++; return "w"; } }), "intent_invalid");
  assert.equal(code("openDiff", new Proxy({ workspaceId: "w" }, { ownKeys() { runs++; throw new Error("x"); } })), "intent_invalid");
  assert.equal(runs, 1, "only the trap the reader had to call");
  const input = { workspaceId: "w", path: "a" };
  const r = readIntentPayload("openFile", input);
  assert.ok(r.ok && Object.isFrozen(r.payload) && (r.payload as unknown) !== input);
});

function handlers(rows: { id: string; priority: number; enabled?: boolean }[]) {
  const r = recorder();
  const got: { id: string; payload: IntentPayload }[] = [];
  for (const row of rows) if (row.enabled === false) r.enabled.set(row.id, false);
  const host = hostOf(r, rows.map((row) => ({
    id: row.id,
    edit: (m: any) => (m.contributes.intents = [{ intent: "openFile", priority: row.priority }]),
    load: async () => ns((c) => c.bind.intent("openFile", (payload) => void got.push({ id: row.id, payload }))),
  })));
  return { host, got, r };
}

test("dispatch: the highest priority wins, a tie goes to the module listed first, a disabled handler is skipped", async () => {
  const a = handlers([{ id: "axis.low", priority: 10 }, { id: "axis.high", priority: 50 }, { id: "axis.tie", priority: 50 }]);
  assert.equal(await a.host.dispatch("openFile", { workspaceId: "w", path: "a" }), "handled");
  assert.deepEqual(a.got.map((g) => g.id), ["axis.high"]);
  const b = handlers([{ id: "axis.low", priority: 10 }, { id: "axis.high", priority: 50, enabled: false }]);
  assert.equal(await b.host.dispatch("openFile", { workspaceId: "w", path: "a" }), "handled");
  assert.deepEqual(b.got.map((g) => g.id), ["axis.low"]);
  const c = handlers([{ id: "axis.only", priority: 10, enabled: false }]);
  assert.equal(await c.host.dispatch("openFile", { workspaceId: "w", path: "a" }), "module_disabled");
  assert.equal(await c.host.dispatch("openDiff", { workspaceId: "w" }), "no_handler");
  assert.equal(await c.host.dispatch("openUrl", { url: "x" }), "intent_unknown");
  assert.equal(await c.host.dispatch("openFile", { workspaceId: "w", path: "../a" }), "intent_invalid");
  assert.equal(c.got.length, 0);
});

test("the handler gets the snapshot: a change to the caller's object after dispatch changes nothing", async () => {
  const { host, got } = handlers([{ id: "axis.files", priority: 10 }]);
  const payload = { workspaceId: "w", path: "a.ts" };
  const done = host.dispatch("openFile", payload);
  payload.path = "../../etc/passwd";
  assert.equal(await done, "handled");
  assert.equal(got[0]!.payload.intent === "openFile" && got[0]!.payload.path, "a.ts");
});

test("a declared intent the module never bound is bind_missing", async () => {
  const r = recorder();
  const host = hostOf(r, [{ id: "axis.files", load: async () => ns(() => {}) }]);
  assert.equal(await host.dispatch("openFile", { workspaceId: "w", path: "a" }), "bind_missing");
  assert.deepEqual(r.reports, [{ code: "bind_missing", index: 0 }]);
});
