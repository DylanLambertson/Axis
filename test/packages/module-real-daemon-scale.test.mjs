// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b: the ordinary traffic of the shell and the files module at its largest, on the REAL daemon host through the product
// chain (module-real-daemon-rig.mjs), MAX_POLLED_PROJECTS (50) projects registered:
// - the files start page (loadPick) shows every row, each project's workspaces read, none Busy: a call told to slow down is
//   asked again (pick.tsx), and the module's budget (axisRateBudget.ts) never stops a legitimate list for good;
// - the home's poll (AxisSnapshotLoader over AxisDaemonApi, the shell's own client, not budgeted, paced in groups), twice 2 s
//   apart: every per-project section and the composer runs are read, never unavailable, and the daemon never answers a flood
//   refusal or closes the connection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AxisDaemonApi, AxisSnapshotLoader, MAX_POLLED_PROJECTS } from "@axis/shell-core";
import { createGitFixture, gitSkipReason } from "../../packages/daemon-host/dist/testing/git-fixture.js";
import { disposeHosts, registerProject, startHost, trustWindow } from "../../packages/daemon-host/dist/testing/slice-helpers.js";
import { loadPick } from "../../packages/module-files/dist/src/pick.js";
import { chain } from "./module-real-daemon-rig.mjs";

test("50 projects: the files start page shows every row, and two home polls read every section, on the real daemon host", { skip: gitSkipReason(), timeout: 300_000 }, async () => {
  assert.equal(MAX_POLLED_PROJECTS, 50);
  const fx = createGitFixture();
  const more = Array.from({ length: MAX_POLLED_PROJECTS - 1 }, () => createGitFixture());
  try {
    const h = await startHost(fx);
    await h.ready;
    trustWindow(h.sup);
    for (const f of [fx, ...more]) await registerProject(h.sup, f.repo);
    const c = await chain(h.sup, { count: 1 });
    const w = c.wire();
    const pick = await loadPick(c.contexts[0]);
    assert.equal(pick?.kind, "ready");
    const rows = pick.kind === "ready" ? pick.rows : [];
    assert.equal(rows.length, 50, "every project has its row");
    assert.deepEqual(rows.filter((r) => !Array.isArray(r.workspaces)).map((r) => r.workspaces), [], "no row Busy or refused");
    const loader = new AxisSnapshotLoader(new AxisDaemonApi(c.client));
    for (let poll = 0; poll < 2; poll++) {
      if (poll > 0) await new Promise((r) => setTimeout(r, 2_000));
      const s = await loader.load(c.client.status);
      assert.equal(s.projects.length, 50, `poll ${poll}: 50 projects`);
      assert.equal(s.staleError, undefined, `poll ${poll}: not stale`);
      const unavailable = [...s.workers, ...s.attention].filter((x) => x.section.state !== "ok");
      assert.deepEqual(unavailable.map((x) => x.projectId), [], `poll ${poll}: every per-project section read`);
      assert.equal(s.composerRuns.state, "ok", `poll ${poll}: the composer runs read`);
    }
    assert.equal(w.received.filter((m) => m?.ok === false && m.error?.code === "E_BACKPRESSURE").length, 0, "the daemon never refused a call for its rate");
    assert.equal(c.wires.length, 1, "the same connection throughout");
    c.dispose();
  } finally {
    await disposeHosts();
    for (const f of [fx, ...more]) f.cleanup();
  }
});
