// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The production page's own daemon client on the REAL main (OS-3.2b): the unpackaged app runs with AXIS_DESKTOP_SMOKE=client, and
// main runs main/client-probe.ts, which only reads what the page shows and kills the daemon child by exact pid. It proves the page
// connects by itself and reads the daemon (home and the files module), connects again after a reload and after a crash (whose
// window.gone makes the daemon close that window's sessions: the host's own log record says how many), reconnects to a restarted
// daemon with the module item kept in the rail, and, when the supervisor stops for good, says so with the module item gone.
// Needs the Electron runtime and a display (CI: xvfb-run); not part of `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appDir } from "../scripts/bundle.mjs";

const TIMEOUT_MS = 300_000;
const MARKER = "AXIS_DESKTOP_CLIENT ";

function run(electron, root) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, AXIS_DESKTOP_SMOKE: "client", XDG_DATA_HOME: join(root, "data") };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electron, [appDir, `--user-data-dir=${join(root, "profile")}`], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => (child.kill("SIGKILL"), reject(new Error(`no exit within ${TIMEOUT_MS} ms\n${out}\n${err.slice(-4000)}`))), TIMEOUT_MS);
    child.on("error", reject);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, out, err })));
  });
}

test("the production page's own client: connects, reads, reconnects after reload, crash and a daemon restart; a stop hides the module item", { skip: process.platform !== "linux" ? "the data root override is Linux-only" : false }, async () => {
  assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  const electron = createRequire(import.meta.url)("electron");
  const root = mkdtempSync(join(tmpdir(), "axis-desktop-client-"));
  try {
    const { out, err } = await run(electron, root);
    const line = out.split("\n").find((l) => l.startsWith(MARKER));
    assert.ok(line, `no client report\n${out}\n${err.slice(-4000)}`);
    const r = JSON.parse(line.slice(MARKER.length));
    const log = `\n${JSON.stringify({ ...r, events: undefined }, null, 1)}`;
    assert.equal(r.error, undefined, `${r.error}${log}\n${err.slice(-3000)}`);
    assert.equal(r.daemonReady, true);
    assert.equal(r.connected.activity, "Connected", "the page connected by itself");
    assert.ok(r.connected.rail.includes("Files"), `the files module's item, with a connected client${log}`);
    assert.match(r.home.main, /No projects yet/, "the home read the real daemon (an empty data directory)");
    assert.match(r.files.main, /No projects yet\./, "the files module read it through the module host");
    assert.equal(r.urlOnRoute, "axis-app://shell/index.html#/m/files/pick", "on a route: the URL carries the fragment");
    assert.equal(r.projectOnRoute, "answered", `main answered the project channel from a route (on the page's private port), not dropped as bad_frame${log}`);
    assert.equal(r.afterReload.activity, "Connected", "a reload on that route connects again");
    assert.equal(r.goneAfterCrash, true, "main posted window.gone for the crashed renderer's epoch");
    assert.equal(r.afterCrash.activity, "Connected");
    // The daemon side: the host's own log record of window.gone, by epoch. A reload keeps the old document's port open until
    // main's window.gone, so that record closed the live session. A crash closes the page's port with the renderer, so the
    // daemon has usually ended that session already and the crash's record closes 0 or 1: what it proves is that the crashed
    // epoch was ended on the daemon side (after it, no session of that epoch can be accepted or kept: window-epochs.ts).
    assert.equal(typeof r.crashEpoch, "number", "main reported which epoch the crash ended");
    assert.equal(typeof r.reloadEpoch, "number", "and which epoch the reload ended");
    const gone = err.split("\n").filter((l) => l.includes('"window.gone"')).map((l) => ({ epoch: Number(/"epoch":(\d+)/.exec(l)?.[1] ?? NaN), count: Number(/"count":(\d+)/.exec(l)?.[1] ?? NaN) }));
    const reloadRecord = gone.filter((g) => g.epoch === r.reloadEpoch);
    assert.equal(reloadRecord.length, 1, `one host record for the reload's epoch ${r.reloadEpoch} (${JSON.stringify(gone)})`);
    assert.ok(reloadRecord[0].count >= 1, `window.gone closed the reloaded document's live session (${JSON.stringify(reloadRecord[0])})`);
    const crashed = gone.filter((g) => g.epoch === r.crashEpoch);
    assert.equal(crashed.length, 1, `the daemon ended the crashed epoch ${r.crashEpoch} (${JSON.stringify(gone)})`);
    assert.ok(crashed[0].count === 0 || crashed[0].count === 1, `at most the one page session (${JSON.stringify(crashed[0])})`);
    assert.deepEqual([r.daemonPid, r.restart.left, r.restart.back], [true, true, true], `the daemon killed: the page left Connected and came back${log}`);
    assert.equal(r.restart.railAlways, true, `the module item stayed in the rail while reconnecting (no blink)${log}`);
    assert.equal(r.supervisor, "failed", "killed until the supervisor stopped for good");
    assert.equal(r.stopped.rail.includes("Files"), false, `stopped: the module item is gone${log}`);
    assert.notEqual(r.stopped.activity, "Connected");
    // Main's whole log, not its capped event list: no connect was ever refused for the budget.
    assert.equal(err.includes('"reason":"rate_limited"'), false, `the page never ran out of connect budget${log}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
