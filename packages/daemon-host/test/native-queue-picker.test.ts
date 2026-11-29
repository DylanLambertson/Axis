// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3b: the folder picker as an UNBOUNDED choice on the shared native queue (own-shell-project-actions.md §4). Mutants: Q1 the
// 60 s bound on the picker, or no cap on its hold (a hung picker wedges every confirmation); Q2 a confirmation drawn alongside an open picker;
// Q3 the slot freed at a window's lifetime end while the picker is still up; Q4 `done` answered twice; Q5 a bounded choice
// losing its 60 s bound.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NativeQueue, PICKER_HOLD_MAX_MS, type NativeTimers } from "../src/main/native-queue.js";

function manualTimers() {
  const due: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const timers: NativeTimers = { set: (fn, ms) => (due.push({ fn, ms, cleared: false }), due.length - 1), clear: (h) => void (due[h as number]!.cleared = true) };
  const fire = (): void => {
    for (const d of due) if (!d.cleared) (d.cleared = true), d.fn();
  };
  return { timers, due, fire };
}

function rig() {
  const t = manualTimers();
  const drawn: string[] = [];
  const confirms: Array<{ resolve: (v: boolean) => void }> = [];
  const replies: unknown[] = [];
  const q = new NativeQueue({
    dialog: { confirm: () => (drawn.push("confirm"), new Promise((resolve) => confirms.push({ resolve }))) },
    codeWindowOf: (windowId) => (windowId === "w2" ? 2 : 1),
    now: () => 0,
    timers: t.timers,
  });
  let closePicker: (index: number) => void = () => undefined;
  const done: unknown[] = [];
  const picker = () => q.pushChoice({ codeWindowId: 1, unbounded: true, show: () => (drawn.push("picker"), new Promise((res) => (closePicker = res))), done: (r) => void done.push(r) });
  const confirm = (id: string, windowId = "w1") => q.push({ challengeId: id.padStart(43, "c"), proof: "p".repeat(43), windowId, summary: "Delete" }, (m) => void replies.push(m));
  return { q, t, drawn, confirms, replies, done, picker, confirm, close: (i: number) => closePicker(i) };
}
const turn = (): Promise<void> => new Promise((res) => setImmediate(res));

test("an open picker holds the slot with no time bound: no confirmation is drawn until the user closes it (Q1, Q2)", async () => {
  const r = rig();
  r.picker();
  r.confirm("a");
  await turn();
  assert.deepEqual(r.drawn, ["picker"]);
  // The picker's only timer is its 10-minute cap (never the 60 s bound); the waiting confirmation has its own 60 s expiry.
  assert.deepEqual(r.t.due.map((d) => d.ms), [PICKER_HOLD_MAX_MS, 60_000], "Q1");
  assert.equal(PICKER_HOLD_MAX_MS, 600_000);
  await turn();
  assert.deepEqual(r.drawn, ["picker"], "Q2: nothing drawn alongside it");
  r.close(1);
  await turn();
  assert.deepEqual(r.done, [{ index: 1 }]);
  assert.deepEqual(r.drawn, ["picker", "confirm"], "the confirmation opens once the picker is closed");
});

test("a lifetime end answers the picker at once but keeps the slot until it returns; its result is never answered again (Q3, Q4)", async () => {
  const r = rig();
  r.picker();
  r.confirm("b", "w2"); // another window's confirmation waits behind the picker
  await turn();
  r.q.windowClosed(1);
  r.q.windowClosed(1); // the lifetime end, then the close: still answered once
  assert.deepEqual(r.done, [{ refused: "no_window" }], "answered now, once");
  await turn();
  assert.deepEqual(r.drawn, ["picker"], "Q3: the slot is still held (main cannot close the picker)");
  r.close(1);
  await turn();
  assert.deepEqual(r.done, [{ refused: "no_window" }], "Q4: the late result is not applied");
  assert.deepEqual(r.drawn, ["picker", "confirm"], "the other window's confirmation opens once the picker returned");
  r.q.dispose();
  assert.equal(r.done.length, 1, "Q4: dispose does not answer it again");
});

test("a bounded choice keeps its 60 s bound (Q5)", async () => {
  const r = rig();
  const done: unknown[] = [];
  r.q.pushChoice({ codeWindowId: 1, show: () => new Promise(() => undefined), done: (x) => void done.push(x) });
  await turn();
  assert.equal(r.t.due.length, 1);
  r.t.fire();
  assert.deepEqual(done, [{ refused: "expired" }]);
});

test("a picker that never returns is answered expired at the cap and frees the slot; its late result is dropped (Q1)", async () => {
  const r = rig();
  r.picker();
  r.confirm("d", "w2");
  await turn();
  r.t.fire(); // the 10-minute cap
  assert.deepEqual(r.done, [{ refused: "expired" }]);
  await turn();
  assert.deepEqual(r.drawn, ["picker", "confirm"], "the waiting confirmation is no longer wedged");
  r.close(1);
  await turn();
  assert.deepEqual(r.done, [{ refused: "expired" }], "the late pick is never applied");
});
