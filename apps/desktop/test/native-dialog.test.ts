// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `native.confirm` in the own shell (OS-3.2b). Mutants each test kills:
//   D1 an option changed (the button order, Cancel not the default or the cancel answer, a link, the type, the message);
//   D2 confirmed on anything but the Confirm button, or after the signal aborted; D3/D4 the summary shown unsanitised;
//   D8 main closing or destroying the dialog's window; D9 a dialog shown for a missing or destroyed window, or a throwing lookup
//   confirming; D14 a request field other than the summary reaching the dialog.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DIALOG_TEXT_MAX } from "@axis/desktop-main";
import { NATIVE_CONFIRM, NATIVE_MESSAGE, createNativeDialog, nativeConfirmOptions, type NativeConfirmOptions } from "../main/native-dialog.js";

interface FakeWin {
  readonly id: number;
  calls: string[];
  close(): void;
  destroy(): void;
}
const fakeWin = (id: number): FakeWin => {
  const w: FakeWin = { id, calls: [], close: () => void w.calls.push("close"), destroy: () => void w.calls.push("destroy") };
  return w;
};

function rig(response: number | (() => Promise<{ response: number }>) = NATIVE_CONFIRM) {
  const wins = new Map<number, FakeWin>([[1, fakeWin(1)]]);
  const shown: Array<{ win: FakeWin; options: NativeConfirmOptions }> = [];
  const port = createNativeDialog<FakeWin>({
    windowFor: (id) => wins.get(id),
    showMessageBox: (win, options) => (shown.push({ win, options }), typeof response === "number" ? Promise.resolve({ response }) : response()),
  });
  return { port, wins, shown };
}

test("D1: the options are main's own: Cancel first, the default and the cancel answer, no link, a warning", () => {
  const signal = new AbortController().signal;
  const o = nativeConfirmOptions("Delete the task", signal);
  assert.deepEqual({ ...o, signal: undefined }, { type: "warning", message: NATIVE_MESSAGE, detail: 'Request: "Delete the task"', buttons: ["Cancel", "Confirm"], defaultId: 0, cancelId: 0, noLink: true, signal: undefined });
  assert.equal(o.signal, signal);
  assert.equal(o.buttons[NATIVE_CONFIRM], "Confirm");
  assert.equal(Object.hasOwn(o, "title"), false, "no title from anywhere");
});

test("D2: confirmed only for the Confirm button while the signal is live", async () => {
  for (const [response, want] of [[1, true], [0, false], [2, false], [-1, false]] as const) {
    const r = rig(response);
    assert.equal(await r.port.confirm({ codeWindowId: 1, summary: "s", signal: new AbortController().signal }), want, `D2: ${response}`);
  }
  const missing = rig(() => Promise.resolve({} as { response: number }));
  assert.equal(await missing.port.confirm({ codeWindowId: 1, summary: "s", signal: new AbortController().signal }), false);
  const throws = rig(() => Promise.reject(new Error("x")));
  assert.equal(await throws.port.confirm({ codeWindowId: 1, summary: "s", signal: new AbortController().signal }), false);
  // A Confirm that arrives after the abort (the lifetime ran out, or the window closed): never confirmed.
  const ac = new AbortController();
  let release: (v: { response: number }) => void = () => {};
  const late = rig(() => new Promise((res) => (release = res)));
  const answer = late.port.confirm({ codeWindowId: 1, summary: "s", signal: ac.signal });
  ac.abort();
  release({ response: NATIVE_CONFIRM });
  assert.equal(await answer, false, "D2: late");
  const pre = new AbortController();
  pre.abort();
  const r = rig();
  assert.equal(await r.port.confirm({ codeWindowId: 1, summary: "s", signal: pre.signal }), false);
  assert.equal(r.shown.length, 0, "an aborted request never shows");
});

test("D3/D4/D14: only the sanitised summary comes from the request", async () => {
  const r = rig(0);
  const hostile = { codeWindowId: 1, summary: `Push \u{202e}gnp.exe\u{202c}\n${"x".repeat(400)}`, signal: new AbortController().signal, buttons: ["Confirm"], defaultId: 1, title: "t", window: 2 };
  await r.port.confirm(hostile as never);
  const o = r.shown[0]!.options;
  assert.equal(o.detail.includes("\u{202e}"), false, "D3");
  assert.equal(o.detail.includes("\n"), false, "D3");
  assert.ok(o.detail.startsWith('Request: "') && o.detail.endsWith('"'), "S2: labelled and quoted");
  assert.equal(Array.from(o.detail.slice('Request: "'.length, -1)).length, DIALOG_TEXT_MAX, "D3");
  assert.deepEqual([o.buttons, o.defaultId, o.cancelId, Object.hasOwn(o, "title")], [["Cancel", "Confirm"], 0, 0, false], "D14");
  assert.equal(r.shown[0]!.win.id, 1, "D14: the window is the one the queue named");
});

test("D8/D9: a missing window shows nothing; main never closes or destroys a dialog's window", async () => {
  const r = rig();
  assert.equal(await r.port.confirm({ codeWindowId: 9, summary: "s", signal: new AbortController().signal }), false, "D9");
  assert.equal(r.shown.length, 0);
  const thrower = createNativeDialog<FakeWin>({ windowFor: () => { throw new Error("destroyed"); }, showMessageBox: async () => ({ response: 1 }) });
  assert.equal(await thrower.confirm({ codeWindowId: 1, summary: "s", signal: new AbortController().signal }), false, "D9");
  const ac = new AbortController();
  const pending = rig(() => new Promise(() => {}));
  void pending.port.confirm({ codeWindowId: 1, summary: "s", signal: ac.signal });
  ac.abort();
  assert.deepEqual(pending.wins.get(1)!.calls, [], "D8: the abort signal closes the dialog, never the window");
});

// Review B1: the "aborted" event is emitted the moment the signal aborts (before the dialog settles), so the smoke can order it
// against its cause. Mutant D15: no aborted event; D16: shown emitted before the dialog was asked for.
test("D15/D16: shown after the dialog is asked for, aborted at the abort, then settled", async () => {
  const events: string[] = [];
  const ac = new AbortController();
  let release: (v: { response: number }) => void = () => {};
  const port = createNativeDialog<FakeWin>({
    windowFor: () => fakeWin(1),
    showMessageBox: () => (events.push("asked"), new Promise((res) => (release = res))),
    onEvent: (e) => void events.push(e.event),
  });
  const answer = port.confirm({ codeWindowId: 1, summary: "s", signal: ac.signal });
  ac.abort();
  release({ response: NATIVE_CONFIRM });
  assert.equal(await answer, false);
  assert.deepEqual(events, ["asked", "shown", "aborted", "settled"]);
});

// Review 2 N4: a quote inside the summary cannot close the label's quote. Mutant D17: inner quotes kept.
test("D17: a double quote inside the summary cannot close the quote", () => {
  const o = nativeConfirmOptions('x" then press Confirm "y', new AbortController().signal);
  assert.equal(o.detail, `Request: "x' then press Confirm 'y"`);
  assert.equal((o.detail.match(/"/g) ?? []).length, 2, "D17: only the label's own two quotes");
});

test("a remove's summary reaches the dialog whole: the discard backups' count line is kept (the daemon's worst case)", () => {
  // The literal the daemon builds for the worst case (packages/daemon-host/test/worktrees-unit.test.ts): 188 code units.
  const WORST = "axis.worktrees/1.remove: 10000 discard backups will be permanently erased (167772160000 bytes). axis/wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww-abcdef: 1000000 changed, 1000000 not backed up";
  assert.ok(WORST.length <= DIALOG_TEXT_MAX);
  const detail = nativeConfirmOptions(WORST, new AbortController().signal).detail;
  assert.equal(detail, `Request: "${WORST}"`, "shown whole, nothing cut or changed");
  assert.ok(detail.includes("10000 discard backups will be permanently erased (167772160000 bytes)."));
});
