// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Mounted home checks (OS-8): runs home-probe.cjs in Electron against the development bundle (dist/dev-app, the fake daemon)
// and checks what it saw in each scenario and theme. Screenshots go to $AXIS_SMOKE_SHOTS when set (CI keeps them as an
// artifact), else to a temporary directory. Like the other smoke tests it needs the Electron runtime and a display, so it
// runs with `npm run smoke --workspace @axis/desktop` (CI: xvfb-run), not in `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appDir } from "../scripts/bundle.mjs";

const MARKER = "AXIS_HOME_PROBE ";
const TIMEOUT_MS = 180_000;
const probe = join(dirname(fileURLToPath(import.meta.url)), "home-probe.cjs");
const SCENARIOS = ["demo", "empty", "capped", "hostile", "unavailable", "stale"];
const THEMES = ["dark", "light"];

let seen;
async function result() {
  if (seen) return seen;
  if (process.platform === "linux") assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  const electron = createRequire(import.meta.url)("electron");
  assert.equal(typeof electron, "string", "the Electron runtime is not installed: node node_modules/electron/install.js");
  const devApp = join(appDir, "dist", "dev-app");
  assert.ok(existsSync(join(devApp, "renderer", "renderer.js")), "the development bundle is built (node scripts/bundle.mjs --dev)");
  const userData = mkdtempSync(join(tmpdir(), "axis-home-probe-"));
  const shots = process.env.AXIS_SMOKE_SHOTS ?? mkdtempSync(join(tmpdir(), "axis-home-shots-"));
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const out = await new Promise((resolve, reject) => {
      const child = spawn(electron, [`--user-data-dir=${userData}`, probe, devApp, shots], { env, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      let err = "";
      child.stdout.on("data", (d) => (text += d));
      child.stderr.on("data", (d) => (err += d));
      const timer = setTimeout(() => (child.kill("SIGKILL"), reject(new Error(`no exit within ${TIMEOUT_MS} ms\n${err}`))), TIMEOUT_MS);
      child.on("error", reject);
      child.on("close", () => (clearTimeout(timer), resolve({ text, err })));
    });
    const line = out.text.split("\n").find((l) => l.startsWith(MARKER));
    assert.ok(line, `no probe report\n${out.text}\n${out.err}`);
    seen = JSON.parse(line.slice(MARKER.length));
    assert.equal(seen.error, undefined, seen.error);
    return seen;
  } finally {
    rmSync(userData, { recursive: true, force: true });
  }
}

test("every scenario renders in both themes, with a screenshot, the sample-data banner, and no CSP or Trusted Types report", async () => {
  const r = await result();
  for (const scenario of SCENARIOS) {
    for (const theme of THEMES) {
      const s = r[`${scenario}-${theme}`];
      assert.ok(s, `${scenario} ${theme}`);
      assert.ok(s.bytes > 10_000, `${scenario} ${theme}: a real screenshot (${s.bytes} bytes)`);
      assert.equal(s.theme, theme, `${scenario}: the ${theme} tokens are applied`);
      assert.equal(s.banner, true, `${scenario}: the sample-data banner`);
      assert.deepEqual(s.reports, [], `${scenario} ${theme}: CSP and Trusted Types stay quiet`);
      assert.ok(s.overflow <= 0, `${scenario} ${theme}: no sideways scroll (${s.overflow})`);
    }
  }
});

test("the home is text nodes only: hostile names shown as text, no element, handler or URL attribute from them, no bidi", async () => {
  const r = await result();
  for (const theme of THEMES) {
    const s = r[`hostile-${theme}`];
    assert.match(s.text, /<img src=x onerror=alert\(1\)>/, "the markup is shown as text");
    assert.match(s.text, /<b onclick="x\(\)">Fixer<\/b>/);
    assert.deepEqual(s.handlers, [], "no handler attribute in the home");
    assert.deepEqual(s.urlAttributes, [], "no URL attribute in the home");
    assert.deepEqual(s.elements.filter((e) => !["div", "p", "span", "ul", "li", "section", "h2", "button"].includes(e)), [], `only the component's elements: ${s.elements}`);
    assert.equal(s.bidi, false, "no bidi control on the page");
  }
});

test("demo, 999+, unavailable and stale each show what they must", async () => {
  const r = await result();
  for (const theme of THEMES) {
    assert.match(r[`demo-${theme}`].text, /billing-service[\s\S]*Local checkout[\s\S]*Quiet: may be waiting for input/);
    assert.match(r[`empty-${theme}`].text, /No projects yet/);
    assert.match(r[`capped-${theme}`].text, /999\+ approvals waiting[\s\S]*999\+ failed runs/);
    assert.ok((r[`unavailable-${theme}`].text.match(/could not be read from the service/g) ?? []).length >= 3, "unavailable parts are said");
    assert.match(r[`stale-${theme}`].text, /may be out of date[\s\S]*billing-service/, "stale is said before the rows");
  }
});

test("the project actions: a click asks the (fake) main, shows and announces the closed outcome, and changes no row ahead of a read", async () => {
  const r = await result();
  assert.equal(r.trustClick.clicked, true, "Trust to run… was there and live");
  assert.equal(r.trustClick.shown, true, "the outcome sentence appeared");
  assert.match(r.trustClick.live, /The repository is trusted to run\./, "and was announced in the live region");
  assert.match(r.trustClick.text, /docs-site[\s\S]*Untrusted: read only/, "the row still says what the daemon said (no optimistic state)");
  assert.equal(r.addClick.clicked, true, "Add project was live on the empty home");
  assert.equal(r.addClick.shown, true);
  assert.equal(r.untrustClick.clicked, true, "Stop trusting was there and live");
  assert.equal(r.untrustClick.shown, true);
  assert.match(r.untrustClick.text, /billing-service[\s\S]*Trusted to run/, "the row still says what the daemon said");
  assert.deepEqual(r.clickReports, [], "CSP and Trusted Types stay quiet");
});
