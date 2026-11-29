// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The ESM renderer in the real Electron (OS-7): a page built with the product's renderer options (scripts/bundle.mjs
// rendererBuildOptions) and served with the product's own index.html loads its entry as a module script and a split chunk
// by static and dynamic import, both as a file and through the axis-app scheme in the product's hardened session (its
// handler, header CSP, permission policy and request filter, as packaged), with no CSP or Trusted Types
// report. Like the other smoke tests it needs the Electron runtime and a display, so it runs with `npm run smoke --workspace
// @axis/desktop` (CI: xvfb-run), not in `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { appDir, rendererBuildOptions } from "../scripts/bundle.mjs";

const MARKER = "AXIS_MODULE_PROBE ";
const probe = join(dirname(fileURLToPath(import.meta.url)), "module-probe.cjs");

test("a module entry and its split chunk load as a file and through the axis-app scheme, with no CSP or Trusted Types report", async () => {
  if (process.platform === "linux") assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  const electron = createRequire(import.meta.url)("electron");
  assert.equal(typeof electron, "string", "the Electron runtime is not installed: node node_modules/electron/install.js");
  const work = mkdtempSync(join(tmpdir(), "axis-module-smoke-"));
  try {
    const src = join(work, "src");
    const out = join(work, "page");
    mkdirSync(src, { recursive: true });
    // The entry imports a shared chunk statically (so a classic script tag would be a SyntaxError and set no title) and the
    // lazy chunk dynamically, which imports the shared one too.
    writeFileSync(join(src, "shared.js"), 'export const shared = "shared";\n');
    writeFileSync(join(src, "lazy.js"), 'import { shared } from "./shared.js";\nexport const value = `chunk+${shared}`;\n');
    writeFileSync(join(src, "main.js"), 'import { shared } from "./shared.js";\ndocument.documentElement.dataset.shared = shared;\nimport("./lazy.js").then((m) => { document.title = `AXIS_MODULE_OK:${m.value}`; }, () => { document.title = "AXIS_MODULE_FAILED"; });\n');
    await build({ ...rendererBuildOptions(out, join(src, "main.js")), logLevel: "silent" });
    copyFileSync(join(appDir, "renderer", "index.html"), join(out, "index.html"));
    copyFileSync(join(appDir, "renderer", "shell.css"), join(out, "shell.css"));
    const chunks = readdirSync(join(out, "chunks"));
    assert.equal(chunks.filter((c) => c.endsWith(".js")).length, 2, "the lazy and the shared module are each a chunk file");
    assert.doesNotMatch(readFileSync(join(out, "renderer.js"), "utf8"), /chunk\+/, "the lazy chunk's code is not in the entry");
    assert.match(readFileSync(join(out, "index.html"), "utf8"), /<script type="module" src="\.\/renderer\.js"><\/script>/);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const userData = join(work, "profile");
    const text = await new Promise((resolve, reject) => {
      const child = spawn(electron, [`--user-data-dir=${userData}`, probe, join(appDir, "dist", "tsc", "main", "hardening.js"), out], { env, stdio: ["ignore", "pipe", "pipe"], cwd: appDir });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => (child.kill("SIGKILL"), reject(new Error("the module probe timed out"))), 120_000);
      child.on("exit", () => (clearTimeout(timer), resolve(stdout + stderr)));
    });
    const line = text.split("\n").find((l) => l.startsWith(MARKER));
    assert.ok(line, `no probe line in: ${text.slice(-2000)}`);
    const r = JSON.parse(line.slice(MARKER.length));
    assert.equal(r.error, undefined, r.error);
    assert.match(r.file.url, /^file:\/\/.*\/index\.html$/);
    assert.equal(r.file.title, "AXIS_MODULE_OK:chunk+shared", "the chunks loaded as a file");
    assert.deepEqual(r.file.reports, []);
    assert.equal(r.scheme.url, "axis-app://shell/index.html");
    assert.equal(r.scheme.title, "AXIS_MODULE_OK:chunk+shared", "the chunks loaded through the axis-app scheme");
    assert.deepEqual(r.scheme.reports, []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
