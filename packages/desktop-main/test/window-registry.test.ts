// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The window registry. Mutants each test kills:
//   R1 an unregistered webContents passing; R2 a frame URL compared by prefix, origin or without the query and fragment;
//   R3 a subframe passing; R4 a destroyed sender passing; R5 the checks reordered (a destroyed unregistered sender reported as
//   anything but not_app_window); R6 a window id reused after close; R7 a closed window still found by id or webContents;
//   R8 a throwing close listener stopping the others; R9 the size bound dropped; R10 a webContents registered twice; R12 a sender
//   from another document (or before any document committed) passing; R13 an epoch not ended, or a document kept after its end;
//   R14 an ended epoch not returned, or epochs shared between windows; R15 a document set for an unknown window.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APP_URL, WindowRegistry, documentOf, type AppSender } from "../src/index.js";

const DOC = "4:token-1";
const ok = (webContentsId: number, over: Partial<AppSender> = {}): AppSender => ({ webContentsId, frameUrl: APP_URL, isMainFrame: true, destroyed: false, document: DOC, ...over });

test("checkAppSender: the ordered window checks", () => {
  const r = new WindowRegistry();
  const w = r.add(7);
  assert.ok(w);
  r.setDocument(w.id, DOC);
  assert.equal(r.checkAppSender(ok(7)), w.id);
  assert.equal(r.checkAppSender(ok(8)), "not_app_window", "R1");
  assert.equal(r.checkAppSender(ok(8, { destroyed: true, isMainFrame: false })), "not_app_window", "R5");
  assert.equal(r.checkAppSender({ ...ok(7), webContentsId: undefined }), "not_app_window");
  for (const frameUrl of [`${APP_URL}#x`, `${APP_URL}?a`, "axis-app://shell/", "axis-app://shell/other.html", "axis-app://shell/index.html/", undefined, "https://x/index.html"]) {
    assert.equal(r.checkAppSender(ok(7, { frameUrl })), "bad_frame", `R2: ${String(frameUrl)}`);
  }
  assert.equal(r.checkAppSender(ok(7, { isMainFrame: false })), "not_main_frame", "R3");
  assert.equal(r.checkAppSender(ok(7, { destroyed: true })), "destroyed", "R4");
});

test("ids are never reused, and close prunes", () => {
  const r = new WindowRegistry();
  const a = r.add(1);
  const b = r.add(2);
  assert.ok(a && b);
  assert.deepEqual([a.id, b.id], [1, 2]);
  const closed: number[] = [];
  r.onClosed(() => {
    throw new Error("boom");
  });
  const off = r.onClosed((id) => closed.push(id));
  assert.equal(r.close(a.id), true);
  assert.deepEqual(closed, [1], "R8");
  assert.equal(r.get(a.id), undefined, "R7");
  assert.equal(r.byWebContents(1), undefined, "R7");
  assert.equal(r.checkAppSender(ok(1)), "not_app_window", "R7");
  assert.equal(r.close(a.id), false);
  const c = r.add(1);
  assert.ok(c);
  r.setDocument(c.id, DOC);
  assert.equal(c.id, 3, "R6");
  off();
  r.close(c.id);
  assert.deepEqual(closed, [1]);
});

test("bounds and duplicates", () => {
  const r = new WindowRegistry({ maxWindows: 2 });
  assert.ok(r.add(1));
  assert.equal(r.add(1), undefined, "R10");
  assert.ok(r.add(2));
  assert.equal(r.add(3), undefined, "R9");
  assert.equal(r.size, 2);
  for (const bad of [-1, 1.5, Number.NaN, 2 ** 53]) assert.equal(new WindowRegistry().add(bad), undefined, String(bad));
  for (const bad of [Number.NaN, 0, -1, 1.5, Infinity]) assert.throws(() => new WindowRegistry({ maxWindows: bad }), /maxWindows/, `R11: ${bad}`);
  const e = r.get(1);
  assert.ok(e);
  assert.equal(Object.isFrozen(e), true);
});

test("OS-3.2: the sender must come from the window's current document, and every epoch end forgets it", () => {
  const r = new WindowRegistry();
  const w = r.add(3)!;
  assert.equal(r.checkAppSender(ok(3)), "stale_document", "R12: no document committed yet");
  assert.equal(r.checkAppSender(ok(3, { document: undefined })), "stale_document", "R12: no document on either side");
  r.setDocument(w.id, DOC);
  assert.equal(r.checkAppSender(ok(3)), w.id);
  assert.equal(r.checkAppSender(ok(3, { document: "4:token-0" })), "stale_document", "R12: an old document");
  assert.equal(r.checkAppSender(ok(3, { document: undefined })), "stale_document", "R12: no document on the sender");
  assert.equal(r.epochOf(w.id), 1);
  assert.equal(r.endEpoch(w.id), 1, "R14: the ended epoch");
  assert.equal(r.epochOf(w.id), 2, "R13");
  assert.equal(r.checkAppSender(ok(3)), "stale_document", "R13: the document is forgotten until the next one commits");
  r.setDocument(w.id, "4:token-2");
  assert.equal(r.checkAppSender(ok(3, { document: "4:token-2" })), w.id);
  assert.equal(r.checkAppSender(ok(3)), "stale_document", "R12: the old document after the reload");
  const other = r.add(4)!;
  assert.equal(r.epochOf(other.id), 1, "R14: per window");
  assert.equal(r.epochOf(99), undefined);
  assert.equal(r.endEpoch(99), undefined);
  r.setDocument(99, DOC);
  assert.equal(r.epochOf(99), undefined, "R15");
  r.close(w.id);
  assert.equal(r.epochOf(w.id), undefined, "gone with the window");
});

// Review M1: R3 at the registry's level, a detached frame (a document being replaced) is no document.
test("documentOf: a detached, missing or malformed frame is no document", () => {
  assert.equal(documentOf({ processId: 4, frameToken: "T" }), "4:T");
  assert.equal(documentOf({ processId: 4, frameToken: "T", detached: true }), undefined, "R3");
  for (const f of [null, undefined, { processId: 4, frameToken: "" }, { processId: 1.5, frameToken: "T" }, { processId: 4, frameToken: 7 as never }]) assert.equal(documentOf(f), undefined, JSON.stringify(f));
});
