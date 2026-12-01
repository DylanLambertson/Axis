// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Tier-4 smoke test (OS-3.2b E1 and E2, docs/design/own-shell-main-seam.md §5): a real renderer's tier-4 call reaches main's
// native dialog, and the dialog is aborted (never confirmed) when its window's lifetime ends. AXIS_DESKTOP_SMOKE=tier4 runs the
// probe (main/tier4-probe.ts) through the page's own preload API; there is no hook in main and no test anchor.
//
// It needs an UNLOCKED secret service: without one Linux's safeStorage selects basic_text, the audit anchor refuses it and the
// daemon serves no tier 4. So it runs only with AXIS_SMOKE_KEYRING=unlocked (a password-unlocked login keyring: an empty password creates none, and the anchor refuses Chromium's fixed key) (the advisory "Desktop app smoke (keyring)" job, or a
// developer under dbus-run-session with gnome-keyring), and there it FAILS when the backend is basic_text, never skips green.
// - E2 (reload): the window reloads while the dialog is open: the dialog is aborted and answered false, the new document connects,
//   and the tier-1 disable answers that the switch was never turned on.
// - E1 (close): main closes the window: the dialog is aborted and answered false, and main quits cleanly.
// Needs the Electron runtime and a display (CI: xvfb-run); not part of `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { probeApp } from "./probe-app.mjs";

const keyring = process.env.AXIS_SMOKE_KEYRING === "unlocked";
const skip = process.platform !== "linux" ? "Linux-only" : keyring ? false : "needs an unlocked secret service (AXIS_SMOKE_KEYRING=unlocked): the keyring job";
// The probe app: a smoke bundle whose renderer is the probe page (the probe makes the document's handoff itself).
const app = skip ? undefined : await probeApp();
test.after(() => app && rmSync(app, { recursive: true, force: true }));

function run(variant) {
  const electron = createRequire(import.meta.url)("electron");
  assert.equal(typeof electron, "string", "the Electron runtime is not installed: node node_modules/electron/install.js");
  const root = mkdtempSync(join(tmpdir(), "axis-desktop-tier4-"));
  mkdirSync(join(root, "data"));
  try {
    const env = { ...process.env, AXIS_DESKTOP_SMOKE: "tier4", AXIS_DESKTOP_TIER4: variant, XDG_DATA_HOME: join(root, "data") };
    delete env.ELECTRON_RUN_AS_NODE;
    const r = spawnSync(electron, [app, `--user-data-dir=${join(root, "profile")}`], { env, encoding: "utf8", timeout: 150_000 });
    const line = (marker) => {
      const l = r.stdout.split("\n").find((x) => x.startsWith(`${marker} `));
      return l === undefined ? undefined : JSON.parse(l.slice(marker.length + 1));
    };
    const lines = r.stderr.split("\n");
    const events = lines.filter((l) => l.startsWith("axis-shell {")).map((l) => JSON.parse(l.slice("axis-shell ".length)));
    return { code: r.status, start: line("AXIS_DESKTOP_TIER4_START"), end: line("AXIS_DESKTOP_TIER4"), events, lines, out: `${r.stdout}\n${r.stderr}`.slice(-4000) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The keyring cases run only inside an isolated session, never against the developer's own bus or keyring files. */
function isolated() {
  const bus = process.env.DBUS_SESSION_BUS_ADDRESS ?? "";
  assert.ok(bus !== "" && !bus.includes("/run/user/"), "refusing: run only inside an isolated dbus-run-session, never on the user's own session bus");
  assert.equal(process.env.XDG_CURRENT_DESKTOP, "GNOME", "needs XDG_CURRENT_DESKTOP=GNOME (without it Electron picks basic_text)");
  const data = process.env.XDG_DATA_HOME ?? "";
  assert.ok(data !== "" && !data.startsWith(join(userInfo().homedir, ".local")), "refusing: XDG_DATA_HOME must be a throwaway directory, never under the user's real ~/.local");
}

const common = (r) => {
  assert.ok(r.start, `no probe report\n${r.out}`);
  console.log(`tier4 backend: ${r.start.backend}`);
  assert.notEqual(r.start.backend, "basic_text", "the secret service is not unlocked: this job proves nothing without it");
  assert.equal(r.start.daemonReady, true);
  assert.equal(r.start.enable.code, "E_APPROVAL_REQUIRED", `the tier-4 call issued its challenge (a degraded daemon would refuse the hello)\n${JSON.stringify(r.start)}`);
  assert.equal(r.start.shown, true, "main's native dialog opened");
  const native = r.events.filter((e) => e.kind === "native");
  assert.deepEqual(native.map((e) => e.event), ["shown", "aborted", "settled"], JSON.stringify(r.events));
  assert.deepEqual({ confirmed: native[2].confirmed, aborted: native[2].aborted }, { confirmed: false, aborted: true }, "aborted, never confirmed");
};

test("E2: a reload ends the dialog's lifetime: aborted, refused, and the switch never turned on", { skip }, () => {
  assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  isolated();
  const r = run("reload");
  common(r);
  assert.ok(r.end, `no final report\n${r.out}`);
  // Review B1: the RELOAD aborted the dialog, not the app's shutdown later: it settled within the probe's wait, and before the
  // new document's first connect.
  assert.equal(r.end.settled, true, "the dialog settled while the app still ran");
  // The abort lands at the reload (its lifetime end), right before window.gone, and before the new document connects.
  const ev = r.end.events;
  const abortedAt = ev.findIndex((e) => e.kind === "native" && e.event === "aborted");
  const goneAt = ev.findIndex((e, i) => i > abortedAt && e.kind === "window_gone" && e.posted === true);
  const reconnectAt = ev.findIndex((e, i) => i > abortedAt && e.kind === "ipc" && e.event === "connected");
  assert.ok(abortedAt !== -1 && goneAt === abortedAt + 1 && reconnectAt > goneAt, `aborted by the reload, then window.gone, then the new document connected\n${JSON.stringify(ev)}`);
  assert.deepEqual(r.end.disable, { ok: true, result: { enabled: false, changed: false } }, "the new document finds the switch off");
  assert.equal(r.code, 0);
});

test("E1: closing the window cancels its dialog, and main quits cleanly", { skip }, () => {
  assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  isolated();
  const r = run("close");
  common(r);
  // Review B1: the window's CLOSE aborted the dialog, before main began its shutdown (whose dispose would abort it anyway).
  const abortedLine = r.lines.findIndex((l) => l.startsWith("axis-shell {") && l.includes('"event":"aborted"'));
  const stoppingLine = r.lines.findIndex((l) => l.startsWith("axis daemon: stopping"));
  assert.ok(abortedLine !== -1 && stoppingLine !== -1 && abortedLine < stoppingLine, `aborted by the close, before the shutdown began\n${r.out}`);
  assert.equal(r.code, 0, `main quit cleanly\n${r.out}`);
});
