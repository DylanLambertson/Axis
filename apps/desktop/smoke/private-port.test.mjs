// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The private port in the real Electron (docs/design/renderer-lockdown.md): with the REAL preload, the product's web
// preferences, its hardened session and CSP, a page whose first statement is the real bridge's handoff connects and gets a
// terminal port while a hostile module-like chunk listens on the window for messages. The hostile listeners never see a port
// or any of main's answers: added in a dynamic chunk before the connect (`late`), or evaluated while the handoff and the
// answers are in flight (`early`); the same listeners do see a port posted as a window message (`control`: the check is not
// vacuous). A reload makes a fresh handoff and connects with a fresh nonce, and the old document's port is closed (dead). The
// page closes the terminal port it has no consumer for. Listeners in place BEFORE the handoff is delivered (an IIFE in a static
// import, a listener added right after the handoff) see nothing either: the preload stops the handoff in the capture phase. A
// script's synthetic `pagehide` changes nothing: the page still connects. Like the other smokes it needs the Electron runtime and a display.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { appDir, rendererBuildOptions } from "../scripts/bundle.mjs";
import { buildPreload, preloadDir } from "../test/preload-behaviour.mjs";

const MARKER = "AXIS_PRIVATE_PROBE ";
const here = dirname(fileURLToPath(import.meta.url));

test("main's answers reach the bridge on the private port only: a hostile window listener sees no port, early or late", async () => {
  if (process.platform === "linux") assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  const electron = createRequire(import.meta.url)("electron");
  assert.equal(typeof electron, "string", "the Electron runtime is not installed: node node_modules/electron/install.js");
  const work = mkdtempSync(join(tmpdir(), "axis-private-smoke-"));
  try {
    const out = join(work, "page");
    await build({ ...rendererBuildOptions(out, join(here, "private-port-page.ts")), logLevel: "silent" });
    copyFileSync(join(appDir, "renderer", "index.html"), join(out, "index.html"));
    copyFileSync(join(appDir, "renderer", "shell.css"), join(out, "shell.css"));
    assert.doesNotMatch(readFileSync(join(out, "renderer.js"), "utf8"), /"(capture|bubble|onmessage)"/, "the late hostile code is a chunk of its own, not in the entry");
    assert.match(readFileSync(join(out, "renderer.js"), "utf8"), /"static-capture"/, "the static hostile import is in the entry");
    const preload = join(work, "preload.cjs");
    writeFileSync(preload, await buildPreload(readFileSync(join(preloadDir(appDir), "preload.ts"), "utf8"), preloadDir(appDir)));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const text = await new Promise((resolve, reject) => {
      const args = [`--user-data-dir=${join(work, "profile")}`, join(here, "private-port-probe.cjs"), join(appDir, "dist", "tsc", "main", "hardening.js"), out, preload];
      const child = spawn(electron, args, { env, stdio: ["ignore", "pipe", "pipe"], cwd: appDir });
      let all = "";
      child.stdout.on("data", (d) => (all += d));
      child.stderr.on("data", (d) => (all += d));
      const timer = setTimeout(() => (child.kill("SIGKILL"), reject(new Error("the private port probe timed out"))), 120_000);
      child.on("exit", () => (clearTimeout(timer), resolve(all)));
    });
    const line = text.split("\n").find((l) => l.startsWith(MARKER));
    assert.ok(line, `no probe line in: ${text.slice(-2000)}`);
    const r = JSON.parse(line.slice(MARKER.length));
    assert.equal(r.error, undefined, r.error);
    for (const v of ["late", "early", "reload", "pagehide"]) {
      assert.equal(r[v].error, undefined, `${v}: ${r[v].error}`);
      assert.equal(r[v].connected, true, `${v}: the page connected through the private port`);
      assert.deepEqual(r[v].seen, [], `${v}: the chunk's listeners saw nothing (no port, no answer, no handoff)`);
      assert.deepEqual(r[v].staticSeen, [], `${v}: the static import's listeners, in place before the handoff was delivered, saw nothing`);
      assert.deepEqual(r[v].syncSeen, [], `${v}: the listener added right after the handoff saw nothing`);
    }
    assert.ok(r.control.seen.length >= 3 && r.control.seen.every((e) => e.ports === 1), `control: the chunk's listeners do see a port posted on the window: ${JSON.stringify(r.control.seen)}`);
    // Its capture and bubble listeners (its `onmessage` was replaced by the chunk's: one slot).
    assert.deepEqual(r.control.staticSeen.map((e) => e.ports), [1, 1], `control: so do the static import's: ${JSON.stringify(r.control.staticSeen)}`);
    assert.deepEqual(r.control.syncSeen, [{ ports: 1 }], "control: and the synchronous one");
    assert.equal(r.freshNonce, true, "a reload connects with a fresh nonce");
    assert.deepEqual(r.reloadConnects, [{ closed: true }, { closed: false }], "the old document's port is dead; the new one's is open");
    assert.equal(r.terminalsClosedLive, 1, "the live page closed the terminal port it got on the private port (no consumer yet)");
    assert.equal(r.terminalsClosed, 4, "late, its reload, early and pagehide each got one, and each was closed");
    assert.deepEqual(r.reports, []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
