// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for OS-2's second PR: main's wiring of the hardening (apps/desktop/main/hardening.ts and g28.ts).
//
//   npm run build && npx tsc -b apps/desktop && node scripts/mutation/desktop-wiring.mjs "$PWD"
//
// Each mutant edits ONE compiled file under apps/desktop/dist/tsc, runs test/hardening.test.ts (compiled), and restores the
// file. The names are the ids in that test file's mutant list. Not part of the gate. The entry order (E1, E2) is pinned by
// test/entry-order.test.mjs and the preload (P5-P9) by test/preload-pin.test.mjs, which run their own bad variants.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/apps/desktop/dist/tsc`;
const F = { h: `${D}/main/hardening.js`, g: `${D}/main/g28.js`, s: `${D}/main/seam.js`, i: `${D}/main/instance.js` };
const T = { h: [`${D}/test/hardening.test.js`], g: [`${D}/test/hardening.test.js`], s: [`${D}/test/seam.test.js`], i: [`${D}/test/instance.test.js`] };
const M = [
  ["g", "H1 check skipped", "if (refused.length === 0)", "if (true)"],
  ["g", "H1 no exit", "exit(DEBUG_FLAG_EXIT);", ""],
  ["h", "H2 scheme not registered", "deps.protocol.registerSchemesAsPrivileged(", "void ("],
  ["h", "H3 name not set", "deps.app.setName(INTERNAL_APP_NAME);", ""],
  ["h", "H3 userData not set", 'deps.app.setPath("userData", userData);', ""],
  ["h", "H3 overlap unchecked", "if (userDataOverlapsDataRoot(real(userData), real(deps.dataBase), deps.platform) || userDataOverlapsDataRoot(userData, deps.dataBase, deps.platform))", "if (false)"],
  ["h", "H11 links not resolved", "userDataOverlapsDataRoot(real(userData), real(deps.dataBase), deps.platform) || ", ""],
  ["h", "H4 scheme handler missing", "session.protocol.handle(APP_SCHEME,", "void (APP_SCHEME,"],
  ["h", "H4 session policy missing", 'hardenSession(session, (what) => emit({ kind: "policy", what }));', ""],
  ["h", "H4 filter missing", "installSchemeFilter(session.webRequest,", "void (session.webRequest,"],
  ["h", "H5 devtools packaged", "devtools: !options.packaged", "devtools: true"],
  ["h", "H6 not registered", "const entry = deps.registry.add(win.webContents.id);", "const entry = { id: 0 };"],
  ["h", "H6 wrong URL", "await win.loadURL(APP_URL);", 'await win.loadURL("axis-app://shell/");'],
  ["h", "H7 lifetime not tracked", "trackWindowLifetime({", "void ({"],
  ["h", "H8 sender unchecked", 'if (typeof id !== "number")', "if (false)"],
  ["h", "H9 relative entry", "if (!isAbsolute(entry))", "if (false)"],
  ["h", "H10 missing API accepted", "if (missing.length > 0)", "if (false)"],
  ["h", "H10 chooser accepted", "if (heard.length > 0)", "if (false)"],
  ["h", "H12 web contents not hardened", 'hardenWebContents(contents, (what) => onEvent({ kind: "policy", what }));', ""],
  ["h", "H12 certificate chosen", "event.preventDefault();\n        callback();\n        onEvent({ kind: \"policy\", what: \"client_certificate\" });", "onEvent({ kind: \"policy\", what: \"client_certificate\" });"],
  ["h", "H12 login answered", "event.preventDefault();\n        callback();\n        onEvent({ kind: \"policy\", what: \"login\" });", "onEvent({ kind: \"policy\", what: \"login\" });"],
  ["h", "H12 fatal swallowed", "fatal(error instanceof Error ? error : new Error(String(error)));", ""],
  ["h", "H13 Open the default", "defaultId: c.defaultId", "defaultId: 1"],
  ["h", "H13 cancel answer", "cancelId: c.cancelId", "cancelId: 1"],
  ["h", "H13 link", "noLink: c.noLink", "noLink: false"],
  ["h", "H13 detail", "detail: c.detail", "detail: c.detail.slice(0, 20)"],
  ["h", "H13 opens on any answer", "return !abort.signal.aborted && answer?.response === OPEN_BUTTON;", "return !abort.signal.aborted;"],
  ["s", "S1 packaged starts", "if (!shouldStartDaemon(deps.packaged))", "if (false)"],
  ["s", "S2 daemon before the anchor and the pty", "void started.then(() => {", "void [0].forEach(() => {"],
  ["s", "S3 cwd not the bundle", "entry, service, env, deps.bundleDir, deps.platform", "entry, service, env, \"/\", deps.platform"],
  ["s", "S3 env not allow-listed", "daemonEnvironment(deps.env)", "deps.env"],
  ["s", "S4 stdout unread", 'child.stdout?.on("data", () => {', 'void (() => {'],
  ["s", "S4 stderr unbounded", "escape(l.slice(0, MAX_STDERR_LINE))", "escape(l)"],
  ["s", "S6 pty not stopped after the daemon", "shutdownInOrder(() => supervisor.shutdown(), pty, timers, DAEMON_STOP_BOUND_MS)", "Promise.resolve(pty.stop?.()).then(() => supervisor.shutdown())"],
  ["s", "S7 native confirmed", "dialog: deps.dialog ?? { confirm: async () => false }", "dialog: deps.dialog ?? { confirm: async () => true }", "defence in depth: no window can be named (codeWindowOf), so the dialog port is never asked; the S7 window mutant covers that layer"],
  ["s", "S7 a window named", "windows: { codeWindowOf: (w, epoch) => deps.windows?.codeWindowOf(w, epoch) }", "windows: { codeWindowOf: () => 1 }"],
  ["i", "I1 second instance runs on", "if (!app.requestSingleInstanceLock())", "if (false)"],
  ["i", "I2 no show on second launch", 'app.on("second-instance", () => show());', ""],
  ["i", "I3 lock before the profile path", 'if (app.getPath("userData") !== profile)', "if (false)"],
  ["i", "I4 the second launch's argv reaches the window", 'app.on("second-instance", () => show());', 'app.on("second-instance", (...a) => show(...a));'],
  ["s", "S10 control characters kept", "/^[\\x20-\\x7e]$/.test(c) ? c :", "true ? c :"],
  ["s", "S10 lines not tagged", "`[${service} stderr] ${escape(l.slice(0, MAX_STDERR_LINE))}`", "escape(l.slice(0, MAX_STDERR_LINE))"],
  ["s", "S12 daemon SIGTERM only", 'kill: () => (child.pid !== undefined ? deps.killPid(child.pid, "SIGKILL") : child.kill()),', "kill: () => child.kill(),"],
  ["s", "S13 spawn while quitting", "if (stopping === undefined)", "if (true)"],
  ["s", "S14 dead daemon kept in the hand-over", "handover.daemon(handle, false);", ""],
  ["s", "S15 escaped before it is cut", "escape(l.slice(0, MAX_STDERR_LINE))", "escape(l).slice(0, MAX_STDERR_LINE)"],
  ["s", "S17 failed hand-over leaves the pty running", "ptyHeld = true;", ""],
  ["s", "S17 a held pty process restarted", "mayStart: () => !ptyHeld,", "mayStart: () => true,"],
  ["s", "S18 pty_required daemon stranded", "if (restartedForPty !== ptyChildren && supervisor.restartAfterPtyRequired())", "if (false)"],
  ["s", "S19 the hold never released", "            if (ptyHeld) {\n                ptyHeld = false;\n                queueMicrotask(() => pty.resume());\n            }", ""],
  ["s", "S19 a failed pty process leaves the daemon waiting", "            if (pty.state() === \"failed\") {", "            if (false) {"],
  ["s", "S20 the window always open", "firstMessage[side] ||", "true ||"],
  ["s", "S20 the pty instance unchecked", "if (from !== ptyFork)", "if (false)", "defence in depth: the real defence is that an old pty instance's answer listener is removed on its exit, so it can never deliver an answer"],
];
runMutants({ root, files: F, tests: T, mutants: M });
