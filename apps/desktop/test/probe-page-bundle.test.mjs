// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The probe page (smoke/probe-page.ts: a renderer that makes no handoff, so a probe can make the document's own) is in the
// probe smokes' temporary apps only (smoke/probe-app.mjs: a copy of the built smoke bundle with the probe page as its renderer). The product bundle and the smoke bundle (dist/app, --smoke) carry the
// product entry, whose renderer makes the handoff, and none of the probe page; the probe page's bundle makes no handoff. The
// probe app copies a smoke bundle (never a product one) and replaces only its renderer. It does not check that the smoke bundle
// is fresh: `npm run smoke` and CI rebuild it first; a probe smoke run by hand after editing main runs the old main.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle } from "../scripts/bundle.mjs";
import { buildProbeRenderer, probeApp } from "../smoke/probe-app.mjs";

const MARKER = "AXIS_PROBE_PAGE";
/** Every JavaScript file of a bundle, as one text. */
const js = (dir) =>
  readdirSync(dir, { recursive: true })
    .filter((f) => String(f).endsWith(".js") || String(f).endsWith(".cjs"))
    .map((f) => readFileSync(join(dir, String(f)), "utf8"))
    .join("\n");

test("the probe page is in no product or smoke bundle, and makes no handoff of its own", async () => {
  const work = mkdtempSync(join(tmpdir(), "axis-probe-bundle-"));
  try {
    for (const [name, options] of [["product", {}], ["smoke", { smoke: true }]]) {
      const out = join(work, name);
      await bundle(out, options);
      const text = js(out);
      assert.ok(!text.includes(MARKER), `${name}: no probe page`);
      assert.ok(js(join(out, "renderer")).includes('"axis:private"'), `${name}: the renderer makes the handoff`);
    }
    // The probe app (smoke/probe-app.mjs): it refuses a product or a missing bundle, copies the smoke bundle's main, preload,
    // daemon and pty files byte for byte (what the smoke mutation runners edit), and replaces only the renderer, in its copy.
    await assert.rejects(probeApp(join(work, "product")), /not a smoke bundle/, "a product bundle is refused");
    await assert.rejects(probeApp(join(work, "nothing")), /not a smoke bundle/, "a missing bundle is refused");
    const smoke = join(work, "smoke");
    const app = await probeApp(smoke);
    try {
      for (const f of ["main.cjs", "preload.cjs", "daemon-entry.cjs", "daemon.cjs", "pty-entry.cjs", "pty.cjs"]) assert.equal(readFileSync(join(app, "dist", "app", f), "utf8"), readFileSync(join(smoke, f), "utf8"), `${f} is the built smoke file`);
      const copied = js(join(app, "dist", "app", "renderer"));
      assert.ok(copied.includes(MARKER) && !copied.includes('"axis:private"'), "the copy's renderer is the probe page, no product entry left");
      assert.ok(existsSync(join(app, "dist", "app", "renderer", "index.html")) && existsSync(join(app, "package.json")));
      assert.ok(!js(join(smoke, "renderer")).includes(MARKER), "the source smoke bundle is untouched");
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
    const probe = join(work, "probe-renderer");
    await buildProbeRenderer(probe);
    const renderer = js(probe);
    assert.ok(renderer.includes(MARKER), "the probe app's renderer is the probe page");
    assert.ok(!renderer.includes('"axis:private"') && !renderer.includes(".private("), "the probe page makes no handoff");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
