// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The files module in Electron (OS-14a): runs files-probe.cjs against the development bundle (dist/dev-app: the fake
// daemon's recorded tree) and a fixture page built here from files-boundary-page.tsx with the product's renderer options,
// and checks what it saw in both themes. Screenshots go to $AXIS_SMOKE_SHOTS when set, else to a temporary directory. It
// needs the Electron runtime and a display, so it runs with `npm run smoke --workspace @axis/desktop` (CI: xvfb-run).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { appDir, rendererBuildOptions } from "../scripts/bundle.mjs";

const MARKER = "AXIS_FILES_PROBE ";
const here = dirname(fileURLToPath(import.meta.url));
const THEMES = ["dark", "light"];
const HOSTILE = "<img src=x onerror=alert(1)>.md";
const ALLOWED_ELEMENTS = ["button", "div", "h1", "h2", "h3", "li", "nav", "ol", "p", "pre", "section", "span", "ul"];

let seen;
async function result() {
  if (seen) return seen;
  if (process.platform === "linux") assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  const electron = createRequire(import.meta.url)("electron");
  assert.equal(typeof electron, "string", "the Electron runtime is not installed: node node_modules/electron/install.js");
  const devApp = join(appDir, "dist", "dev-app");
  assert.ok(existsSync(join(devApp, "renderer", "renderer.js")), "the development bundle is built (node scripts/bundle.mjs --dev)");
  const work = mkdtempSync(join(tmpdir(), "axis-files-smoke-"));
  const shots = process.env.AXIS_SMOKE_SHOTS ?? join(work, "shots");
  try {
    const fixture = join(work, "fixture");
    await build({ ...rendererBuildOptions(fixture, join(here, "files-boundary-page.tsx")), logLevel: "silent" });
    copyFileSync(join(appDir, "renderer", "index.html"), join(fixture, "index.html"));
    copyFileSync(join(appDir, "renderer", "shell.css"), join(fixture, "shell.css"));
    // The per-call cancel in Chromium's realm (cancel-chromium-page.ts), with the product's page and CSP.
    const cancel = join(fixture, "cancel");
    await build({ ...rendererBuildOptions(cancel, join(here, "cancel-chromium-page.ts")), logLevel: "silent" });
    copyFileSync(join(appDir, "renderer", "index.html"), join(cancel, "index.html"));
    copyFileSync(join(appDir, "renderer", "shell.css"), join(cancel, "shell.css"));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const out = await new Promise((resolve, reject) => {
      const child = spawn(electron, [`--user-data-dir=${join(work, "profile")}`, join(here, "files-probe.cjs"), devApp, shots, fixture], { env, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      let err = "";
      child.stdout.on("data", (d) => (text += d));
      child.stderr.on("data", (d) => (err += d));
      const timer = setTimeout(() => (child.kill("SIGKILL"), reject(new Error(`no exit within 300 s\n${err}`))), 300_000);
      child.on("error", reject);
      child.on("close", () => (clearTimeout(timer), resolve({ text, err })));
    });
    const line = out.text.split("\n").find((l) => l.startsWith(MARKER));
    assert.ok(line, `no probe report\n${out.text}\n${out.err.slice(-3000)}`);
    seen = JSON.parse(line.slice(MARKER.length));
    assert.equal(seen.error, undefined, seen.error);
    return seen;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The checks every view of the module passes: its theme, no markup from data, no handler or URL attribute, no reveal. */
function clean(v, what, theme) {
  assert.equal(v.theme, theme, `${what}: the ${theme} tokens`);
  assert.deepEqual(v.elements.filter((e) => !ALLOWED_ELEMENTS.includes(e)), [], `${what}: only the views' own elements`);
  assert.deepEqual(v.handlers, [], `${what}: no handler attribute`);
  assert.deepEqual(v.urlAttributes, [], `${what}: no URL attribute`);
  assert.equal(v.reveal, false, `${what}: nothing offers to reveal`);
  assert.ok(v.overflow <= 0, `${what}: no sideways scroll (${v.overflow})`);
}

test("the files module in both themes: every state renders with a screenshot and no CSP or Trusted Types report", async () => {
  const r = await result();
  for (const theme of THEMES) {
    const t = r[theme];
    for (const k of ["pick", "narrow", "root", "hostile", "readme", "sensitive", "binary", "cut", "paged", "long", "many", "nofiles", "busy", "rapid", "boom", "afterBoom", "slowThen"]) clean(t[k], `${k} ${theme}`, theme);
    for (const k of ["pick", "root", "readme", "sensitive", "long", "nofiles", "busy", "boom"]) assert.ok(t[k].bytes > 10_000, `${k} ${theme}: a real screenshot`);
    assert.deepEqual(t.reports, [], `${theme}: CSP and Trusted Types stay quiet`);
  }
});

test("the start page opens a workspace's tree by its id; names are text; symlinks are links never opened; the special file is text", async () => {
  for (const theme of THEMES) {
    const t = (await result())[theme];
    assert.match(t.pick.text, /billing-service[\s\S]*fix\/proration-rounding[\s\S]*feat\/webhook-retries[\s\S]*docs-site[\s\S]*No workspaces\./);
    assert.ok(t.pick.nav.some((n) => n.endsWith("Files")), "the module's rail item");
    assert.equal(t.hash, "#/m/files/tree/ws-proration");
    assert.match(t.root.text, /src[\s\S]*README\.md/, "folders first");
    assert.ok(t.root.text.includes(HOSTILE), "the hostile name is shown as text");
    assert.match(t.root.text, /outside\s+Link \(points outside the project\)/);
    assert.match(t.root.text, /current\s+Link\b/);
    assert.match(t.root.text, /events\.fifo\s+Special file/);
  }
});

test("a file's text is one text node in one <pre>, hostile text included; the long file scrolls inside its box", async () => {
  for (const theme of THEMES) {
    const t = (await result())[theme];
    for (const k of ["hostile", "readme", "long"]) {
      assert.equal(t[k].pres.length, 1, k);
      assert.deepEqual([t[k].pres[0].nodes, t[k].pres[0].textNode], [1, true], `${k}: exactly one text node`);
    }
    assert.match(t.readme.pres[0].text, /<script>alert\(1\)<\/script> stays text/);
    assert.equal(t.long.pres[0].lines, 1200);
    assert.equal(t.long.pres[0].scrolls, true, "the long file scrolls inside its own box");
  }
});

test("sensitive, binary and cut files: closed states with no control; binary and cut say 'Not shown here' with the size", async () => {
  for (const theme of THEMES) {
    const t = (await result())[theme];
    assert.ok(t.sensitive.text.includes("Sensitive file: not shown."));
    assert.equal(t.sensitive.pres.length, 0, "nothing of the sensitive file is shown");
    assert.ok(t.binary.text.includes("Not shown here (47 KB)") && t.binary.pres.length === 0);
    assert.ok(t.cut.text.includes("Not shown here (9.0 MB)") && t.cut.pres.length === 0, "a text cut at the ceiling is not shown");
  }
});

test("paging: the next page joins the folder (the unaddressable name is cleaned text), a folder of 23 is three pages", async () => {
  for (const theme of THEMES) {
    const t = (await result())[theme];
    assert.ok(t.paged.text.includes("bad�name�.txt") && t.paged.text.includes("This name cannot be opened from here."));
    assert.ok(t.paged.text.includes("README.md"), "the first page stays");
    assert.ok(t.many.text.includes("item-01.txt") && t.many.text.includes("item-23.txt") && !t.many.text.includes("Show more"));
  }
});

test("no axis.files in the welcome is 'Files are not available on this system'; the daemon's busy answer is the busy sentence; files clicked in a row never pile up", async () => {
  for (const theme of THEMES) {
    const t = (await result())[theme];
    assert.ok(t.nofiles.text.includes("Files are not available on this system."));
    assert.doesNotMatch(t.nofiles.text, /E_[A-Z_]+|\berror\b|unsupported/i, "never an error text");
    assert.ok(t.busy.text.includes("Busy right now. Try again in a moment."));
    assert.doesNotMatch(t.busy.text, /E_[A-Z_]+|\berror\b/i, "never an error text");
    assert.ok(t.busy.text.includes("README.md"), "the folder stays");
    assert.ok(t.rapid.text.includes("The file behind a hostile name."), "the last file clicked is shown");
    assert.equal(t.rapid.busySeen, false, "each new file cancels the read before it: the reads never reach the core's cap (OS-3.2b)");
    assert.ok(t.nofiles.text.includes("Try again"), "a refused listing can be asked again");
  }
});

test("ModuleScreen: a component that really throws is the failure sentence inside the frame, and a page follows its host", async () => {
  for (const theme of THEMES) {
    const t = (await result())[theme];
    assert.ok(t.boom.text.includes("This part of the app could not start. Reload the window to try again."));
    assert.doesNotMatch(t.boom.text, /the component threw/, "the error's text is never shown");
    assert.ok(t.boom.nav.some((n) => n.endsWith("Files")) && t.boom.nav.some((n) => n.endsWith("Fixture boom")), "the frame stays");
    assert.match(t.afterBoom.text, /fix\/proration-rounding/, "and another module still works after it");
    assert.deepEqual(t.slowFirst, { loading: true, view: false }, "loading while the module starts");
    assert.ok(t.slowThen.text.includes("Slow module view"), "then its view, with no reload");
    assert.equal(t.lateFirst, true, "a late failure starts as loading, then the failure sentence (the probe waited for it)");
  }
});

test("accessibility: where the page is and which file, focus after a folder change, one status line, and the 420 px start page", async () => {
  for (const theme of THEMES) {
    const t = (await result())[theme];
    assert.equal(t.root.where, "Files");
    assert.equal(t.long.where, "Files / src");
    assert.equal(t.readme.file, "README.md");
    assert.equal(t.sensitive.file, ".env");
    assert.equal(t.hostile.file, HOSTILE, "the hostile name is text");
    assert.deepEqual([t.focusAfterFolder.tag, t.focusAfterFolder.cls, t.focusAfterFolder.text], ["h2", "axis-files__where", "Files / src"], "focus goes to the folder heading");
    assert.equal(t.readme.status, "File shown.");
    assert.equal(t.sensitive.status, "Sensitive file: not shown.");
    assert.equal(t.root.status, "Folder shown.");
    assert.equal(t.busy.status, "Busy right now. Try again in a moment.");
    assert.ok(t.narrow.go.length >= 2 && t.narrow.go.every((b) => b.h <= 34 && b.w >= 40 && b.name === "Open"), JSON.stringify(t.narrow.go));
    assert.ok(t.narrow.bytes > 10_000);
  }
});

test("Chromium: a real abort sends one cancel frame; a Proxy around a signal is refused; another realm's signal is handled as documented", async () => {
  const c = (await result()).cancel;
  assert.equal(c.state, "active", JSON.stringify(c));
  assert.equal(c.plain, "ok");
  assert.equal(c.aborted, "E_CANCELLED");
  assert.equal(c.cancelFrames, 1, "exactly one cancel frame for the aborted call");
  assert.equal(c.proxy, "E_INVALID_ARGUMENT", "Chromium's brand check refuses a Proxy around a real signal");
  assert.deepEqual([c.crossRealm, c.crossRealmCancels], ["E_CANCELLED", 1], "an about:blank frame's signal passes Chromium's cross-realm brand check, and its abort cancels the call with one frame");
  assert.equal(c.connected, true);
});
