// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Anchor cipher smoke test: the app's real audit-anchor cipher over the real Electron safeStorage (AXIS_DESKTOP_SMOKE=anchor).
// - Without a secret service (the required smoke job): Linux selects basic_text and the cipher must refuse it ("insecure").
// - With an unlocked secret service (AXIS_SMOKE_KEYRING=1: the advisory keyring job, or a developer under dbus-run-session with
//   gnome-keyring): it must be "secure" with gnome_libsecret and round-trip a record through the ASYNC API, which is the only one
//   that works there under Electron 45 (the synchronous one answers "not available").
// Needs the Electron runtime and a display (CI: xvfb-run); not part of `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appDir } from "../scripts/bundle.mjs";

const MARKER = "AXIS_DESKTOP_ANCHOR ";

test("the anchor cipher refuses basic_text and, with a keyring, is secure and round-trips", { skip: process.platform !== "linux" ? "the backend question is Linux-only" : false }, () => {
  assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  const electron = createRequire(import.meta.url)("electron");
  assert.equal(typeof electron, "string", "the Electron runtime is not installed: node node_modules/electron/install.js");
  const root = mkdtempSync(join(tmpdir(), "axis-desktop-anchor-"));
  try {
    const env = { ...process.env, AXIS_DESKTOP_SMOKE: "anchor" };
    delete env.ELECTRON_RUN_AS_NODE;
    const r = spawnSync(electron, [appDir, `--user-data-dir=${join(root, "profile")}`], { env, encoding: "utf8", timeout: 60_000 });
    const line = r.stdout.split("\n").find((l) => l.startsWith(MARKER));
    assert.ok(line, `no anchor report (exit ${r.status})\n${r.stdout}\n${r.stderr}`);
    const report = JSON.parse(line.slice(MARKER.length));
    console.log(`anchor backend: ${report.backend}, status: ${report.status}`);
    if (process.env.AXIS_SMOKE_KEYRING === "1") {
      assert.equal(report.backend, "gnome_libsecret", "the keyring job must reach the secret service");
      assert.deepEqual({ status: report.status, roundTrip: report.roundTrip }, { status: "secure", roundTrip: true }, JSON.stringify(report));
    } else {
      assert.equal(report.backend, "basic_text", JSON.stringify(report));
      assert.equal(report.status, "insecure", "basic_text is refused");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
