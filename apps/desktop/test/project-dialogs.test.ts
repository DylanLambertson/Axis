// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3b: the drawing of main's project dialogs (main/project-dialogs.ts). Mutants: D1 a grant as the default or the cancel answer;
// D2 a cancelled or multi-folder pick returned as a folder; D3 a dialog drawn for a gone window, or a press counted after the
// signal aborted; D4 the picker allowed for an unfocused or missing window.
import assert from "node:assert/strict";
import { test } from "node:test";
import { projectBoxOptions, projectDialogs } from "../main/project-dialogs.js";

const D = { message: "Trust this repository to run?", detail: "Folder: /r/shop", buttons: ["Cancel", "Trust to run"] };

test("the box: Cancel is the default and the cancel answer, no link style, the queue's signal (D1)", () => {
  const signal = new AbortController().signal;
  assert.deepEqual(projectBoxOptions(D, signal), { type: "question", message: D.message, detail: D.detail, buttons: ["Cancel", "Trust to run"], defaultId: 0, cancelId: 0, noLink: true, signal });
});

test("the picker returns one folder only for a real choice; the box answers 0 for a gone window or an aborted signal (D2, D3, D4)", async () => {
  let pick = { canceled: false, filePaths: ["/r/shop"] as string[] };
  let response = 1;
  const drawn: string[] = [];
  const windows = new Map([[1, { focused: true }], [2, { focused: false }]]);
  const p = projectDialogs({
    windowFor: (id) => windows.get(id),
    isFocused: (w) => w.focused,
    showOpenDialog: async (_w, options) => (drawn.push(`pick:${options.properties.join()}`), pick),
    showMessageBox: async () => (drawn.push("box"), { response }),
  });
  assert.equal(await p.pick(1), "/r/shop");
  assert.deepEqual(drawn, ["pick:openDirectory"]);
  pick = { canceled: true, filePaths: ["/r/shop"] };
  assert.equal(await p.pick(1), undefined, "D2: cancelled");
  pick = { canceled: false, filePaths: ["/a", "/b"] };
  assert.equal(await p.pick(1), undefined, "D2: two folders");
  pick = { canceled: false, filePaths: [] };
  assert.equal(await p.pick(1), undefined);
  pick = { canceled: false, filePaths: ["/r/shop"] }; // a valid pick, so only the window guard can refuse
  drawn.length = 0;
  assert.equal(await p.pick(9), undefined, "a gone window opens nothing");
  assert.deepEqual(drawn, [], "no picker drawn for a gone window");
  assert.equal(p.focused(1), true);
  assert.equal(p.focused(2), false, "D4");
  assert.equal(p.focused(9), false, "D4");
  drawn.length = 0;
  assert.equal(await p.show(1, D, new AbortController().signal), 1);
  assert.equal(await p.show(9, D, new AbortController().signal), 0, "D3: a gone window");
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await p.show(1, D, aborted.signal), 0, "D3: an aborted signal draws nothing");
  assert.deepEqual(drawn, ["box"]);
  const late = new AbortController();
  const out = p.show(1, D, late.signal);
  late.abort();
  assert.equal(await out, 0, "D3: a press after the abort is not counted");
});
