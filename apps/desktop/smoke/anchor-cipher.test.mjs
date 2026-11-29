// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Anchor cipher smoke test: the app's real audit-anchor cipher over the real Electron safeStorage (AXIS_DESKTOP_SMOKE=anchor).
// It never touches the developer's own keyring:
// - default (no AXIS_SMOKE_KEYRING, the required smoke job): Electron runs with a scrubbed environment (no session bus, no
//   desktop variable, an empty runtime directory, a throwaway HOME), so Linux selects basic_text, which the cipher must refuse.
// - AXIS_SMOKE_KEYRING=unlocked or locked: ONLY inside an isolated session (a private D-Bus from dbus-run-session, never the
//   user's /run/user bus; the test refuses to run otherwise) with a throwaway gnome-keyring and XDG_CURRENT_DESKTOP=GNOME (without
//   it Electron picks basic_text). "unlocked" (a login keyring unlocked with a password): gnome_libsecret, a "v11" keyring key,
//   secure, and a record round trip. "locked" (the keyring daemon up but no unlocked login keyring): Electron falls back to
//   Chromium's fixed "v10" key, and the cipher must refuse it ("insecure").
// The keyring cases run locally; the advisory keyring CI job that runs them is OS-3.2b's. Needs the Electron runtime and a display
// (CI: xvfb-run); not part of `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { appDir } from "../scripts/bundle.mjs";

const MARKER = "AXIS_DESKTOP_ANCHOR ";
const mode = process.env.AXIS_SMOKE_KEYRING ?? "none";

function probe(env, root) {
  const electron = createRequire(import.meta.url)("electron");
  assert.equal(typeof electron, "string", "the Electron runtime is not installed: node node_modules/electron/install.js");
  const started = Date.now();
  const r = spawnSync(electron, [appDir, `--user-data-dir=${join(root, "profile")}`], { env: { ...env, AXIS_DESKTOP_SMOKE: "anchor" }, encoding: "utf8", timeout: 60_000 });
  const elapsedMs = Date.now() - started;
  const line = r.stdout.split("\n").find((l) => l.startsWith(MARKER));
  assert.ok(line, `no anchor report (exit ${r.status})\n${r.stdout}\n${r.stderr}`);
  const report = { ...JSON.parse(line.slice(MARKER.length)), elapsedMs };
  console.log(`anchor backend: ${report.backend}, status: ${report.status}, key: ${report.keyPrefix ?? "none"}`);
  return report;
}

test("the anchor cipher refuses basic_text, refuses Chromium's fixed key, and is secure only with a keyring key", { skip: process.platform !== "linux" ? "the backend question is Linux-only" : false }, () => {
  assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  const root = mkdtempSync(join(tmpdir(), "axis-desktop-anchor-"));
  try {
    if (mode === "none") {
      const env = { ...process.env, HOME: join(root, "home"), XDG_RUNTIME_DIR: join(root, "run") };
      for (const k of ["DBUS_SESSION_BUS_ADDRESS", "XDG_CURRENT_DESKTOP", "DESKTOP_SESSION", "GNOME_KEYRING_CONTROL", "ELECTRON_RUN_AS_NODE"]) delete env[k];
      mkdirSync(env.HOME);
      mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
      const report = probe(env, root);
      assert.equal(report.backend, "basic_text", JSON.stringify(report));
      assert.equal(report.status, "insecure", "basic_text is refused");
      return;
    }
    const bus = process.env.DBUS_SESSION_BUS_ADDRESS ?? "";
    assert.ok(bus !== "" && !bus.includes("/run/user/"), "refusing: the keyring cases run only inside an isolated dbus-run-session, never on the user's own session bus");
    assert.equal(process.env.XDG_CURRENT_DESKTOP, "GNOME", "the keyring cases need XDG_CURRENT_DESKTOP=GNOME (without it Electron picks basic_text)");
    // A private bus alone can still reach the developer's real keyring files: the keyring's data directory must be the run's own.
    const data = process.env.XDG_DATA_HOME ?? "";
    assert.ok(data !== "" && !data.startsWith(join(userInfo().homedir, ".local")), "refusing: XDG_DATA_HOME must be set to a throwaway directory, never under the user's real ~/.local (the account's home, whatever HOME says)");
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const report = probe(env, root);
    assert.equal(report.backend, "gnome_libsecret", "the session must reach the secret service");
    if (mode === "unlocked") {
      assert.deepEqual({ status: report.status, roundTrip: report.roundTrip, key: report.keyPrefix }, { status: "secure", roundTrip: true, key: "v11" }, JSON.stringify(report));
    } else {
      assert.equal(mode, "locked", `AXIS_SMOKE_KEYRING must be unlocked or locked, not ${mode}`);
      assert.equal(report.status, "insecure", `a session without the keyring's key is refused: ${JSON.stringify(report)}`);
      // Within seconds, not after the anchor's 120 s bound: the locked fixture must not leave a prompt waiting.
      assert.ok(report.elapsedMs < 20_000, `refused within 20 s, took ${report.elapsedMs} ms (a pending unlock prompt?)`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
