// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3b part B, the main side of the own shell's project actions: the window binding, the picker on the shared
// queue, describe then inspect before any trust dialog, the per-window cooldowns, the answers matched to their request, and the
// renderer channel.
//
//   npm run build && node scripts/mutation/os-3b-main.mjs "$PWD"
//
// Each mutant edits ONE compiled file under dist, runs the tests that must catch it, and restores the file (run.mjs).
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const A = `${root}/apps/desktop/dist/tsc`;
const F = {
  pa: `${D}/src/main/own-project-actions.js`,
  q: `${D}/src/main/native-queue.js`,
  dlg: `${A}/main/project-dialogs.js`,
  ipc: `${A}/main/renderer-ipc.js`,
};
const T = {
  pa: [`${D}/test/own-project-actions.test.js`],
  q: [`${D}/test/native-queue-picker.test.js`, `${D}/test/main-project-actions.test.js`],
  dlg: [`${A}/test/project-dialogs.test.js`],
  ipc: [`${A}/test/renderer-ipc.test.js`],
};
const M = [
  // add
  ["pa", "the picker opens for an unfocused window", "if (!o.focused(id) || cooling(id, \"add\"))", "if (cooling(id, \"add\"))"],
  ["pa", "a picker result applied after a lifetime end", "if (lifeOf(id) !== at)\n            return \"cancelled\"; // returned after", "if (false)\n            return \"cancelled\"; // returned after"],
  ["pa", "a picker Cancel does not cool add down", "if (r.index !== 1 || picked === undefined) {\n            coolDown(id, \"add\");", "if (r.index !== 1 || picked === undefined) {"],
  ["pa", "the clicked spelling sent instead of main's realpath", "folder = await o.realpath(picked);", "folder = picked;"],
  ["pa", "the add dialog's buttons off by one", "(index === 1 ? false : index === 2 ? true : undefined)", "(index === 0 ? false : index === 1 ? true : undefined)"],
  ["pa", "a register without the click", "if (trusted === undefined) {\n            coolDown(id, \"add\");\n            return \"cancelled\";\n        }", "if (false) {\n        }"],
  ["pa", "an already registered folder is not bound", "bind(id, i.registered.projectId);", ""],
  // open
  ["pa", "a bind from a payload id without describe", "const d = await describe(projectId);\n        if (typeof d === \"string\")\n            return d;", "const d = undefined;"],
  // trust
  ["pa", "trust inspects nothing (no gitDirId re-derived)", "const i = await inspect(d.path);", "const i = await inspect(\"/\");"],
  ["pa", "no bound-id check before the trust dialog", "if (i.registered?.projectId !== bound || lifeOf(id) !== at)", "if (lifeOf(id) !== at)"],
  ["pa", "the grant does not echo the inspected gitDirId", "commonDir: i.commonDir, gitDirId: i.gitDirId, trusted: true }", "commonDir: i.commonDir, trusted: true }"],
  ["pa", "trust worded as if pushes need nothing more", " Pushes and task starts still ask you to confirm each one.", ""],
  ["pa", "a trust Cancel does not cool trust down", "if (c.index !== 1) {\n            coolDown(id, \"trust\");", "if (c.index !== 1) {"],
  ["pa", "the cooldown keyed by project (cycling ids dodges it)", "const until = cooldown.get(id)?.get(action);", "const until = cooldown.get(id)?.get(action + String(bindings.get(id)));"],
  // the dialogs' words: never alike, never closing main's quote
  ["pa", "the trust dialog without the daemon's name", "`Project (as Axis recorded it): ${quoted(d.name)}`, ", ""],
  ["pa", "a double quote left as it is", "return ch === '\"' || space || ", "return space || "],
  ["pa", "a repeated or edge space left as it is", "const space = ch === \" \" && (k === 0 || k === chars.length - 1 || chars[k - 1] === \" \");", "const space = false;"],
  ["pa", "an invisible filler left as it is", "INVISIBLE.test(ch) || OTHER_SPACE.test(ch)", "OTHER_SPACE.test(ch)"],
  ["pa", "a non-ASCII space left as it is", "INVISIBLE.test(ch) || OTHER_SPACE.test(ch)", "INVISIBLE.test(ch)"],
  ["pa", "the trust dialog's path cut from the front", "`Folder: ${visibleText(d.path, 180)}`", "`Folder: ${d.path.slice(0, 40)}`"],
  ["pa", "the add dialog's folder shown raw", "`Folder: ${visibleText(folder, 180)}`", "`Folder: ${folder}`"],
  // the picker on the queue and the focus when it is drawn
  ["pa", "the picker pushed bounded", "...(unbounded ? { unbounded: true } : {})", "...({})"],
  ["pa", "focus not checked when the picker is drawn", "if (!o.focused(w))\n                return (unfocused = true), 0;", ""],
  ["pa", "an unfocused draw cools add down", "if (unfocused)\n            return \"busy\"; // nothing was drawn: no cooldown", ""],
  // rates, in-flight, cooldowns
  ["pa", "no 6/min action rate", " || !take(recent, id, ACTIONS_PER_MINUTE)", ""],
  ["pa", "no 20/min status rate", " || !take(statusRecent, id, STATUS_PER_MINUTE)", ""],
  ["pa", "no status in-flight bound", "if (statusBusy.has(id) || ", "if ("],
  ["pa", "an expired add dialog does not cool add down", "if (c.refused === \"expired\")\n                coolDown(id, \"add\");", ""],
  ["pa", "an expired trust dialog does not cool trust down", "if (c.refused === \"expired\")\n                coolDown(id, \"trust\");", ""],
  ["pa", "the cooldown is 1 ms, not 60 s", "m.set(action, o.now() + COOLDOWN_MS);", "m.set(action, o.now() + 1);"],
  // the life checks
  ["pa", "a succeeded register binds after a lifetime end", "if (lifeOf(id) === at)\n            bind(id, done.projectId);", "bind(id, done.projectId);"],
  ["pa", "an add dialog answered after a lifetime end still registers", "o.show(w, ownAddDialog(folder, i), signal));\n        if (lifeOf(id) !== at)\n            return \"cancelled\";", "o.show(w, ownAddDialog(folder, i), signal));"],
  ["pa", "an inspect returning after a lifetime end reaches the add dialog", "const i = await inspect(folder);\n        if (lifeOf(id) !== at)\n            return \"cancelled\";", "const i = await inspect(folder);"],
  ["pa", "open binds after a lifetime end during describe", "if (lifeOf(id) !== at)\n            return \"cancelled\";\n        bind(id, projectId);", "bind(id, projectId);"],
  ["pa", "the trust dialog drawn after a lifetime end during inspect", "if (i.registered?.projectId !== bound || lifeOf(id) !== at)", "if (i.registered?.projectId !== bound)"],
  ["pa", "a trust click after a lifetime end applied", "o.show(w, ownTrustDialog(d, i), signal));\n        if (lifeOf(id) !== at)\n            return \"cancelled\";", "o.show(w, ownTrustDialog(d, i), signal));"],
  ["pa", "a closed window keeps its busy flag", "windowClosed(id) {\n            bindings.delete(id);\n            bump(id);\n            busy.delete(id);", "windowClosed(id) {\n            bindings.delete(id);\n            bump(id);"],
  ["pa", "a queue no_window reported unavailable", "r.refused === \"no_window\" ? \"cancelled\"", "r.refused === \"no_window\" ? \"unavailable\""],
  ["pa", "an already trusted project asked again", "if (d.trusted)\n            return \"trusted\";", ""],
  ["q", "a second windowClosed answers the picker twice", "if (open.answered !== true) {\n                open.answered = true;", "{\n                open.answered = true;"],
  ["pa", "a rebind does not bump the life", "bindings.set(id, projectId);\n        bump(id);", "bindings.set(id, projectId);", "one action per window: no dialog can be open in the window while it rebinds (tested), so the bump is defence only"],
  ["pa", "a same-id open logged as a rebind", "if (bindings.get(id) === projectId)\n            return;", ""],
  ["pa", "dispose leaves pending requests waiting", "for (const p of [...pending.values()])\n                p.settle(undefined);", ""],
  // the queue sweep while a picker holds
  ["q", "no expiry for confirmations waiting behind a picker", "if (this.#disposed || this.#open?.choice?.unbounded !== true)\n            return;", "return;"],
  // answers and limits
  ["pa", "an answer of another kind settles a request", "if (p === undefined || p.expect !== message.type)", "if (p === undefined)"],
  ["pa", "no bound on windows waiting", "busy.size >= MAX_WINDOWS_WAITING || ", ""],
  ["pa", "a lifetime end keeps the binding", "windowEnded(id) {\n            bindings.delete(id);", "windowEnded(id) {"],
  // the queue
  ["q", "the picker gets the 60 s bound", "entry.choice?.unbounded === true ? PICKER_HOLD_MAX_MS : left", "left"],
  ["q", "the picker's hold is not capped", "entry.choice?.unbounded === true ? PICKER_HOLD_MAX_MS : left", "entry.choice?.unbounded === true ? 2 ** 31 - 1 : left"],
  ["q", "a lifetime end frees the picker's slot", "if (open.choice?.unbounded === true) {", "if (false) {"],
  ["q", "a closed picker's result answered again", "if (entry.answered !== true)\n            this.#answer(entry, confirmed, reason);", "this.#answer(entry, confirmed, reason);"],
  // drawing and the channel
  ["dlg", "a grant as the default", "defaultId: 0, cancelId: 0", "defaultId: 1, cancelId: 0"],
  ["dlg", "a cancelled pick returned", "return r.canceled || r.filePaths.length !== 1", "return r.filePaths.length !== 1"],
  ["dlg", "the picker ignores a missing window", "if (w === undefined)\n                return undefined;\n            const r = await deps.showOpenDialog", "const r = await deps.showOpenDialog"],
  ["dlg", "a press counted after the abort", "return signal.aborted ? 0 : r.response;", "return r.response;"],
  ["ipc", "a refused action answered with its (undefined) result", "if (result === undefined)\n                    return unavailable(\"refused\");", ""],
  ["ipc", "a refused or failed action left unanswered", "reply(admitted, IPC_REPLY_CHANNELS.projectAction, { nonce: request.nonce, outcome: \"unavailable\" });", ""],
  ["ipc", "a failed action left unanswered", "() => unavailable(\"failed\"));", "() => undefined);"],
  ["ipc", "the project answer posted without reply's re-check", "reply(admitted, IPC_REPLY_CHANNELS.projectAction, result);", "admitted.frame.postMessage(IPC_REPLY_CHANNELS.projectAction, result);"],
];
runMutants({ root, files: F, tests: T, mutants: M });
