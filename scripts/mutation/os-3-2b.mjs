// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3.2b, the native dialog (docs/design/own-shell-main-seam.md §5), over the compiled files of apps/desktop,
// @axis/desktop-main and @axis/daemon-host.
//
//   npm run build && npx tsc -b apps/desktop && node scripts/mutation/os-3-2b.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs). The
// names are the ids in each test file's mutant list. Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/apps/desktop/dist/tsc`;
const DM = `${root}/packages/desktop-main/dist`;
const DH = `${root}/packages/daemon-host/dist`;
const F = {
  n: `${D}/main/native-dialog.js`,
  h: `${D}/main/hardening.js`,
  s: `${D}/main/seam.js`,
  x: `${DM}/src/dialog-text.js`,
  q: `${DH}/src/main/native-queue.js`,
  a: `${DH}/src/main/answers.js`,
  l: `${D}/main/window-lifetime.js`,
  o: `${DM}/src/open-external.js`,
  g: `${DH}/src/gate/approvals.js`,
};
const T = {
  n: [`${D}/test/native-dialog.test.js`],
  h: [`${D}/test/hardening.test.js`],
  s: [`${D}/test/seam.test.js`],
  x: [`${DM}/test/dialog-text.test.js`],
  q: [`${DH}/test/main-answers.test.js`],
  a: [`${DH}/test/main-answers.test.js`],
  l: [`${D}/test/window-lifetime.test.js`],
  o: [`${DM}/test/open-external.test.js`],
  g: [`${DH}/test/native-epoch.test.js`],
};
const M = [
  ["n", "D1 the buttons swapped", 'Object.freeze(["Cancel", "Confirm"])', 'Object.freeze(["Confirm", "Cancel"])'],
  ["n", "D1 Confirm the default", "defaultId: 0, cancelId: 0", "defaultId: 1, cancelId: 0"],
  ["n", "D1 Confirm the cancel answer", "defaultId: 0, cancelId: 0", "defaultId: 0, cancelId: 1"],
  ["n", "D1 a command link", "noLink: true, signal", "noLink: false, signal"],
  ["n", "D1 the type", 'type: "warning", message', 'type: "info", message'],
  ["n", "D2 confirmed on any answer", "answer?.response === NATIVE_CONFIRM", "answer !== undefined"],
  ["n", "D2 confirmed after the abort", "const confirmed = !signal.aborted && answer?.response === NATIVE_CONFIRM;", "const confirmed = answer?.response === NATIVE_CONFIRM;"],
  ["n", "D2 an aborted request shown", "if (signal.aborted)\n                return false;\n            let win;", "let win;"],
  ["n", "D3 the summary unsanitised", '${sanitizeDialogText(summary).replace(', '${String(summary).replace('],
  ["n", "D9 a throwing lookup shown", "                win = undefined;\n            }", "                win = {};\n            }"],
  ["h", "D10 the link dialog not aborted on close", "open.get(id)?.abort();", ""],
  ["h", "D10 a late Open opens", "return !abort.signal.aborted && answer?.response === OPEN_BUTTON;", "return answer?.response === OPEN_BUTTON;"],
  ["h", "D10 no signal", "{ ...externalDialogOptions(c), signal: abort.signal }", "{ ...externalDialogOptions(c), signal: new AbortController().signal }"],
  ["s", "S25 the dialog port unused", "dialog: deps.dialog ?? { confirm: async () => false }", "dialog: { confirm: async () => false }"],
  ["x", "X1 format characters kept", "\\p{Cf}", "\\p{Co}"],
  ["x", "X2 controls kept", "[\\p{Cc}", "[\\p{Co}"],
  ["x", "X3 no length bound", ".slice(0, DIALOG_TEXT_MAX)", ""],
  ["x", "X3 cut in code units", 'Array.from(cleaned).slice(0, DIALOG_TEXT_MAX).join("")', "cleaned.slice(0, DIALOG_TEXT_MAX)"],
  ["x", "X4 runs of space kept", '.replace(/ {2,}/g, " ")', ""],
  ["x", "X4 not trimmed after the cut", '.join("").trim();', '.join("");'],
  ["x", "X5 an empty result shown", 'return cut === "" ? DIALOG_TEXT_EMPTY : cut;', "return cut;"],
  ["x", "X6 separators kept", "\\p{Zl}\\p{Zp}", ""],
  ["x", "X6 lone surrogates kept", "\\p{Cs}", ""],
  ["q", "Q1 the open dialog not aborted on close", "if (open !== undefined && this.#openWindow === codeWindowId)", "if (false)"],
  ["q", "Q2 waiting entries kept", "for (const e of refused)\n            this.#answer(e, false, \"no_window\");", ""],
  ["q", "Q3 another window's entry refused", "return id === undefined || id === codeWindowId;", "return true;"],
  ["q", "Q4 a closed dialog answered twice", "if (this.#open !== entry)\n            return;", ""],
  ["l", "L12 an abort hook not called", "                hook(id);\n", ""],
  ["l", "L13 window.gone before the aborts", "        for (const hook of deps.abort) {", "        deps.post(id, endedEpoch);\n        for (const hook of deps.abort) {"],
  ["l", "L14 a throwing hook stops the rest", "            catch {\n                // one owner failing", "            catch (e) {\n                throw e;\n                // one owner failing"],
  ["a", "Q1 the close not passed on", "native.windowClosed(codeWindowId);", ""],
  // Review round 1 (S1 to S3 and B1).
  ["x", "X8 default-ignorable fillers kept", "\\p{Default_Ignorable_Code_Point}]", "]"],
  ["x", "X9 the braille blank kept", "\\u0085\\u2800]", "\\u0085]"],
  ["x", "X10 combining-mark towers kept", '.replace(MARK_RUN, "$1")', ""],
  ["n", "S2 the summary unlabelled", 'nativeDetail = (summary) => `Request: "${sanitizeDialogText(summary).replace(/"/g, "\'")}"`', "nativeDetail = (summary) => sanitizeDialogText(summary)"],
  ["n", "D15 no aborted event", 'signal.addEventListener("abort", () => emit({ kind: "native", event: "aborted" }), { once: true });', ""],
  ["o", "E10 an old call clears a newer call's busy marker", "if (waiting.get(windowId) === token)", "if (true)"],
  ["l", "L15 the dialog's window lookup ignores the epoch", "return windowEpoch === undefined || registry.epochOf(id) === windowEpoch ? id : undefined;", "return id;"],
  ["a", "Q6 the request's epoch not passed to the lookup", "codeWindowOf: (w, epoch) => options.windows.codeWindowOf(w, epoch),", "codeWindowOf: (w) => options.windows.codeWindowOf(w),"],
  ["a", "Q6 the request's epoch not taken from the message", "...(message.windowEpoch === undefined ? {} : { windowEpoch: message.windowEpoch })", ""],
  ["g", "E1 the native confirmation without the window epoch", "                        ...epochOf(input.identity),\n", ""],
  // Review round 2 nits.
  ["n", "D17 a quote inside the summary kept", '.replace(/"/g, "\'")', ""],
  ["h", "D11 an old link call drops the newer call's abort", "if (open.get(id) === abort)\n                    open.delete(id);", "open.delete(id);"],
];
runMutants({ root, files: F, tests: T, mutants: M });
