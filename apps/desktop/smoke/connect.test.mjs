// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Connect smoke test (OS-3.2, docs/design/own-shell-main-seam.md §5): a real renderer connects through its preload API only, and
// the window's lifetime holds in the real Electron. The unpackaged app runs with AXIS_DESKTOP_SMOKE=connect; main runs the connect
// probe (main/connect-probe.ts) and prints one AXIS_DESKTOP_CONNECT line. It proves:
// - the renderer end of a brokered port reaches the page, and the daemon answers the protocol's hello over it with a welcome;
// - after a reload, the OLD document's connect (sent from its pagehide, so it reaches main after the reload began) is dropped as a
//   stale document and never reaches the broker, and the new document is served;
// - the terminal port answers not_available, and an unbound window's project status is no_folder (OS-3b);
// - a navigation that starts and is abandoned before it commits ends the epoch: the daemon closes that epoch's connection (it
//   answers nothing more), and the same live document connects again in the new epoch (review S2);
// - a crashed renderer ends its epoch and main posts window.gone (with the ended epoch), and the reloaded document connects again.
// Needs the Electron runtime and a display (CI: xvfb-run); not part of `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appDir } from "../scripts/bundle.mjs";

const TIMEOUT_MS = 240_000;
const MARKER = "AXIS_DESKTOP_CONNECT ";

function run(electron, root) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, AXIS_DESKTOP_SMOKE: "connect", XDG_DATA_HOME: join(root, "data") };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electron, [appDir, `--user-data-dir=${join(root, "profile")}`], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`no exit within ${TIMEOUT_MS} ms\n${out}\n${err}`));
    }, TIMEOUT_MS);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

test("a real renderer connects and speaks over its port; an old document is dropped; a crash sends window.gone", { skip: process.platform !== "linux" ? "the data root override is Linux-only" : false }, async () => {
  assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  const electron = createRequire(import.meta.url)("electron");
  assert.equal(typeof electron, "string", "the Electron runtime is not installed: node node_modules/electron/install.js");
  const root = mkdtempSync(join(tmpdir(), "axis-desktop-connect-"));
  try {
    const { code, out, err } = await run(electron, root);
    const line = out.split("\n").find((l) => l.startsWith(MARKER));
    assert.ok(line, `no connect report (exit ${code})\n${out}\n${err}`);
    const r = JSON.parse(line.slice(MARKER.length));
    const log = `\n${JSON.stringify(r, null, 1)}`;
    assert.equal(r.daemonReady, true, `the daemon ran${log}`);
    // Review S2: an abandoned navigation (started, stopped before commit): the old epoch's daemon connection is really closed.
    assert.deepEqual(r.keptBefore, { kept: true, answered: true, closed: false }, `the kept port served before${log}`);
    assert.equal(r.keptAfter.answered, false, `the ended epoch's connection answers nothing${log}`);
    assert.equal(r.keptAfter.closed, true, `the daemon closed it${log}`);
    for (const k of ["kept", "reRecorded", "first", "afterReload", "afterCrash"]) {
      assert.equal(r[k].reply, "welcome", `${k}: the daemon answered the hello over the brokered port${log}`);
      assert.equal(r[k].protocolVersion, 1, k);
      assert.equal(r[k].pty, "ok", `${k}: the pty status, display only`);
    }
    // OS-3b: the project channel is served; a window that never added or opened a project has no binding.
    assert.deepEqual(r.closedChannels, { terminalPort: "not_available", projectAction: "no_folder" });
    // OS-3.2b: the old document's held openExternal answer never reaches the new document.
    assert.equal(r.extRefusal.ok, false, `a refused link${log}`);
    assert.deepEqual(r.extNew, r.extRefusal, `the new document gets its own answer, not the old document's${log}`);
    assert.equal(r.extNewSeesOld, false, "nothing of the old document's call is visible to the new one");
    assert.equal(r.extNewHttps, "pending", `the new document's own link dialog opened: the old call's busy marker was cleared at the epoch end${log}`);
    const events = r.events;
    const connects = events.filter((e) => e.kind === "ipc" && e.channel === "axis:connect");
    // OS-3.2b: the production page connects by itself, so the page's connects interleave with the probe's. Every drop is a
    // stale document's (the old document's pagehide connect after the reload began), and nothing was refused for the budget.
    assert.ok(r.bridgeClosed >= 1, `the production bridge closed the probe's port, which was not its own (held by the probe)${log}`);
    const drops = connects.filter((e) => e.event === "dropped");
    assert.ok(drops.length >= 1 && drops.every((e) => e.reason === "stale_document"), `stale documents dropped${log}`);
    assert.ok(connects.filter((e) => e.event === "connected").length >= 10, `the probe's five connects and the page's own${log}`);
    assert.deepEqual(connects.filter((e) => e.event === "refused" && e.reason !== "not_ready"), [], `no connect refused but not_ready while the daemon started (never rate_limited)${log}`);
    const gone = events.filter((e) => e.kind === "window_gone" && e.posted === true).map((e) => e.epoch);
    assert.ok(gone.length >= 4, `window.gone posted for the abandoned navigation, the reload, the crash and the reload after it${log}`);
    for (let i = 1; i < gone.length; i++) assert.ok(gone[i] > gone[i - 1], "each window.gone carries a later ended epoch");
    assert.equal(code, 0, `main quit cleanly${log}\n${err}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
