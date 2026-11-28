// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-3.2a, the renderer connect and the window lifetime (docs/design/own-shell-main-seam.md §5), over the
// compiled files of apps/desktop, @axis/desktop-main and @axis/daemon-host.
//
//   npm run build && npx tsc -b apps/desktop && node scripts/mutation/os-3-2.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs). The
// names are the ids in each test file's mutant list. Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/apps/desktop/dist/tsc`;
const DM = `${root}/packages/desktop-main/dist`;
const DH = `${root}/packages/daemon-host/dist`;
const F = {
  l: `${D}/main/window-lifetime.js`,
  i: `${D}/main/renderer-ipc.js`,
  s: `${D}/main/seam.js`,
  r: `${DM}/src/window-registry.js`,
  b: `${DH}/src/main/connect-broker.js`,
  a: `${DH}/src/main/answers.js`,
};
const T = {
  l: [`${D}/test/window-lifetime.test.js`],
  i: [`${D}/test/renderer-ipc.test.js`],
  s: [`${D}/test/seam.test.js`],
  r: [`${DM}/test/window-registry.test.js`],
  b: [`${DH}/test/main-broker.test.js`],
  a: [`${DH}/test/main-answers.test.js`],
};
const M = [
  ["l", "L1 a reload not ending the epoch", 'if (details?.isMainFrame === true && details.isSameDocument !== true)', "if (false)"],
  ["l", "L2 a subframe ending it", "details?.isMainFrame === true && ", ""],
  ["l", "L2 a same-document navigation ending it", " && details.isSameDocument !== true", ""],
  ["l", "L3 a dead renderer not ending it", 'contents.on("render-process-gone", () => end("renderer_gone"));', ""],
  ["l", "L3 destroyed not ending it", 'contents.on("destroyed", () => end("destroyed"));', ""],
  ["l", "L4 the new epoch sent", "deps.gone(id, ended);", "deps.gone(id, ended + 1);"],
  ["l", "L5 the document never recorded", 'contents.on("did-navigate", record);', ""],
  ["l", "L6 closed not ending the epoch", '        end("closed");\n', ""],
  ["l", "L7 an abandoned navigation leaves no document", "if (registry.documentOf(id) === undefined)\n            record();", "if (false)\n            record();"],
  ["l", "L7 did-stop-loading replaces a committed document", "if (registry.documentOf(id) === undefined)\n            record();", "record();"],
  ["i", "I1 a projectAction or terminalPort parsed before the sender check", "const admitted = admit(event, channel);\n        if (admitted === undefined)\n            return;\n        const request = args.length === 1 ? parse(args[0]) : undefined;", "const request = args.length === 1 ? parse(args[0]) : undefined;\n        const admitted = admit(event, channel);\n        if (admitted === undefined)\n            return;"],
  ["i", "I2 a refused sender admitted", 'if (typeof id !== "number" || frame === null || frame === undefined) {', "if (frame === null || frame === undefined) {"],
  ["i", "I3 the port not transferred", "frame.postMessage(channel, message, transfer);", "frame.postMessage(channel, message);"],
  ["i", "I4 the epoch not the registry's", "deps.broker.connectApp(admitted.id, epoch, nonce)", "deps.broker.connectApp(admitted.id, 1, nonce)"],
  ["i", "I4 a bad nonce reaching the broker", "if (nonce === undefined || args.length !== 1 || epoch === undefined)", "if (args.length !== 1 || epoch === undefined)"],
  ["i", "I5 a silent refusal answered", 'const SILENT = new Set(["bad_nonce", "destroyed"]);', 'const SILENT = new Set(["bad_nonce"]);'],
  ["i", "I5 refusals not answered", "if (!SILENT.has(out.reason))", "if (false)"],
  ["i", "I6 the pty status not sent", "IPC_REPLY_CHANNELS.connect, { nonce, pty }, [out.port]", "IPC_REPLY_CHANNELS.connect, { nonce }, [out.port]"],
  ["i", "I7 the renderer end left open", "deps.closePort(out.port);", ""],
  ["i", "I8 not_available not answered", 'send(admitted.frame, reply, { nonce: request.nonce, error: "not_available" });', ""],
  ["i", "I9 the broker not pruned", "deps.registry.onClosed((id) => deps.broker.windowClosed(id));", ""],
  ["s", "S22 liveness ignored", "{ windowLive: (w) => deps.windows?.live(w) === true }", "{ windowLive: () => true }"],
  ["s", "S23 the hand-over state hidden", 'ptyHeld ? "handover_failed" : "ok"', '"ok"'],
  ["s", "S24 the pty process kept after a final failure", "FINAL_DAEMON_FAILURES.has(fields.reason))", "FINAL_DAEMON_FAILURES.has(fields.reason + \"-\"))"],
  ["s", "S24 the pty process stopped after a recoverable stop", 'new Set(["lock_held", "crash_loop", "degraded"])', 'new Set(["lock_held", "crash_loop", "degraded", "bad_config"])'],
  ["r", "R12 any document passing", 'if (st?.document === undefined || sender.document !== st.document)', "if (false)"],
  ["r", "R12 a sender before any commit passing", "st?.document === undefined || ", ""],
  ["r", "R13 the document kept after an end", "st.document = undefined;\n        return ended;", "return ended;"],
  ["r", "R13 the epoch not bumped", "st.epoch = ended + 1;", ""],
  ["r", "R14 the new epoch returned", "        return ended;\n", "        return st.epoch;\n"],
  ["b", "B1 a bad nonce accepted", 'if (typeof nonce !== "string" || !NONCE.test(nonce))\n            return refused("bad_nonce");\n        if (!Number.isSafeInteger(appWindowId)', 'if (false)\n            return refused("bad_nonce");\n        if (!Number.isSafeInteger(appWindowId)'],
  ["b", "B2 the epoch not in the identity", "...(windowEpoch === undefined ? {} : { windowEpoch })", ""],
  ["b", "B2 trusted taken from the window", "return this.#broker(appWindowId, false, windowEpoch, refused);", "return this.#broker(appWindowId, this.#o.windowTrusted?.(appWindowId) === true, windowEpoch, refused);"],
  ["b", "B3 the rate limit skipped", "if (!this.#take(appWindowId))", "if (false)"],
  ["b", "B4 a bad epoch accepted", " || !Number.isSafeInteger(windowEpoch) || windowEpoch < 1", ""],
  ["a", "T1 the trust model read", 'if ("windowLive" in source)', "if (false)"],
  ["a", "T4 liveness not required true", "return source.windowLive(windowId) === true;", "return source.windowLive(windowId) !== false;"],
];
runMutants({ root, files: F, tests: T, mutants: M });
