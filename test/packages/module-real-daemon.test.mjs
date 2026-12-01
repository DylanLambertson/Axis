// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b: a module's calls on the REAL daemon host, through the product's chain (module-real-daemon-rig.mjs):
// - a module that loops request and abort is held to its own message budget, and the daemon's flood guard is never reached:
//   the connection stays, other modules and the shell's own calls go on;
// - per-call cancel: more than 64 cancels, each one cancel frame on the wire, sent before the module's rejection; the slot
//   is free at once (a full burst right after is served); the daemon's late answers are expected, not dropped strays (the
//   connection stays the same one and keeps serving);
// - Busy: a module's 5th call (the core's cap of 4) and the 17th call on the connection (the daemon's 16, across modules)
//   are the closed Busy text, with no daemon text; nothing is sent for either;
// - the files module's tree on the daemon: its folder and file, and a new folder cancels the old listing on the wire; past
//   the files service's own budget (8 calls a project) its listing shows the neutral sentence, and Try again works;
// - another workspace: the module names any workspace and the daemon decides by its own checks (RR-112: the manifest names
//   pairs, not workspaces; the renderer is no boundary): another project's workspace is served, an unknown one is the
//   daemon's E_NOT_FOUND (the closed "gone" text), and the target reaches the wire as the module sent it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TestClient } from "../../packages/daemon-host/dist/testing/test-client.js";
import { createGitFixture, gitSkipReason } from "../../packages/daemon-host/dist/testing/git-fixture.js";
import { createWorkspace, disposeHosts, registerProject, startHost, trustWindow } from "../../packages/daemon-host/dist/testing/slice-helpers.js";
import { TEXT, failureText } from "../../packages/module-files/dist/src/text.js";
import { treeCalls } from "../../packages/module-files/dist/src/tree.js";
import { TreeController } from "../../packages/module-files/dist/src/treeState.js";
import { answersFor, cancels, chain, requests, until } from "./module-real-daemon-rig.mjs";

const code = (p) => p.then(() => "ok", (e) => e.code);

test("per-call cancel, Busy, the files module and another workspace, on the real daemon host", { skip: gitSkipReason(), timeout: 240_000 }, async (t) => {
  const fx = createGitFixture();
  const other = createGitFixture();
  try {
    const h = await startHost(fx);
    await h.ready;
    trustWindow(h.sup);
    const projectA = await registerProject(h.sup, fx.repo);
    const projectB = await registerProject(h.sup, other.repo);
    const admin = await TestClient.open(h.sup);
    const wsA = await createWorkspace(admin, projectA, "view");
    const wsB = await createWorkspace(admin, projectB, "elsewhere");
    const c = await chain(h.sup, { count: 5 });
    const w = c.wire();
    const [ctx] = c.contexts;
    // The cancel and Busy cases call axis.projects list: the files service has budgets of its own (8 calls a project, held
    // until a cancelled read ends: E_UNAVAILABLE "budget"), which would hide the connection's 16.
    const list = (x, signal) => x.daemon.request("axis.projects/1", "list", {}, signal === undefined ? undefined : { signal });

    await t.test("more than 64 cancels: one cancel frame each, sent before the rejection; late answers expected; the slot free at once", async () => {
      const ids = [];
      const order = [];
      for (let batch = 0; batch < 10; batch++) {
        const calls = c.contexts.slice(0, 2).flatMap((x) => [0, 1, 2, 3].map(() => {
          const ac = new AbortController();
          const p = list(x, ac.signal);
          const id = requests(w).at(-1).id;
          ids.push(id);
          return { ac, id, p: p.then(() => "ok", (e) => { order.push(cancels(w).includes(id)); return e.code; }) };
        }));
        for (const call of calls) call.ac.abort();
        // This side's slots are free at once: as many calls right after the aborts are all sent. The daemon holds its own
        // slot for a cancelled call until its handler ends, so it may answer some of them E_BACKPRESSURE itself.
        if (batch === 0) {
          const mark = requests(w).length;
          const burst = c.contexts.slice(0, 2).flatMap((x) => [0, 1, 2, 3].map(() => code(list(x))));
          assert.equal(requests(w).length - mark, 8, "8 sent right after 8 cancels: no slot held on this side");
          const burstIds = requests(w).slice(mark).map((m) => m.id);
          assert.deepEqual(await Promise.all(calls.map((x) => x.p)), new Array(8).fill("E_CANCELLED"));
          const got = await Promise.all(burst);
          got.forEach((g, i) => assert.ok(g === "ok" || (g === "E_BACKPRESSURE" && w.received.some((m) => m?.id === burstIds[i] && m.ok === false && m.error?.code === "E_BACKPRESSURE")), `${g}: ok, or the daemon's own busy answer`));
        } else {
          assert.deepEqual(await Promise.all(calls.map((x) => x.p)), new Array(8).fill("E_CANCELLED"));
        }
        // Each batch's late answers arrive before the next batch (while 64 are still expected a new call is busy by design;
        // the port client's unit tests cover a burst that outruns the answers).
        await until(() => calls.every((x) => answersFor(w, x.id) >= 1), 10_000, "the batch's late answers");
        // Paced within the modules' shared budget (axisRateBudget.ts: 20 a second, a burst of 40; a request and its cancel
        // are 2): each batch is 16 messages.
        await new Promise((r) => setTimeout(r, 1_000));
      }
      assert.equal(ids.length, 80);
      assert.ok(order.every(Boolean), "each cancel frame was on the wire when the module saw E_CANCELLED");
      const sent = cancels(w);
      assert.deepEqual(sent.filter((id) => ids.includes(id)).sort(), [...ids].sort(), "exactly one cancel frame per cancelled call");
      await until(() => ids.every((id) => answersFor(w, id) >= 1), 20_000, "the daemon's late answers");
      assert.ok(ids.every((id) => answersFor(w, id) === 1), "the daemon answers each cancelled call once");
      assert.equal(c.wires.length, 1, "the same connection throughout: no late answer counted as a stray");
      await new Promise((r) => setTimeout(r, 2_000));
      const again = c.contexts.slice(0, 2).flatMap((x) => [0, 1, 2, 3].map(() => code(list(x))));
      assert.deepEqual(await Promise.all(again), new Array(8).fill("ok"), "once the daemon has ended them, the calls are served");
    });

    const loopFor = async (x, ms) => {
      const end = Date.now() + ms;
      let n = 0;
      while (Date.now() < end) {
        const ac = new AbortController();
        const p = list(x, ac.signal);
        ac.abort();
        await code(p);
        n++;
        if (n % 50 === 0) await new Promise((r) => setImmediate(r));
      }
    };

    await t.test("a module looping request and abort is held to its budget: the connection stays and the shell goes on", async () => {
      await new Promise((r) => setTimeout(r, 2_500)); // the budgets refill after the case above
      const loop = c.contexts[4];
      const mark = requests(w).length;
      const started = Date.now();
      for (let i = 0; i < 300; i++) {
        const ac = new AbortController();
        const p = list(loop, ac.signal);
        ac.abort();
        assert.equal(await code(p), "E_CANCELLED", "an aborted call is E_CANCELLED to the module, sent or not");
      }
      const seconds = (Date.now() - started) / 1000;
      const sentNow = requests(w).length - mark;
      assert.ok(sentNow >= 15 && sentNow <= 15 + Math.ceil(seconds * 7.5) + 1, `${sentNow} sent in ${seconds} s: 15 (30 messages with their cancels), then 7.5 a second`);
      assert.equal(await code(list(loop)), "E_BACKPRESSURE", "and its next call is its own Busy");
      assert.equal(await c.client.request("axis.projects", "list", {}).then(() => "ok", (e) => e.code), "ok", "the shell's own call goes at once: it is not budgeted");
      await new Promise((r) => setTimeout(r, 1_500));
      assert.equal(await code(list(ctx)), "ok", "another module goes once the shared budget refills (modules share 20 a second)");
      assert.equal(c.wires.length, 1, "the daemon never closed the connection");
    });

    await t.test("four modules looping for 5 s never starve the shell or close the connection", async () => {
      await new Promise((r) => setTimeout(r, 2_500));
      // The shell polls on its own, then beside the loops. Its rate beside them is judged against its rate alone in the same run,
      // so a loaded machine slows both and the property holds; a count per wall time would fail on a slow runner.
      const poll = async (ms) => {
        const out = [];
        const end = Date.now() + ms;
        while (Date.now() < end) {
          out.push(await code(c.client.request("axis.projects", "list", {})));
          await new Promise((r) => setTimeout(r, 50));
        }
        return out;
      };
      const alone = await poll(2_000);
      const [beside] = await Promise.all([poll(5_000), ...c.contexts.slice(1, 5).map((x) => loopFor(x, 5_000))]);
      assert.deepEqual([...alone, ...beside].filter((x) => x !== "ok"), [], "every shell call answered, none Busy");
      assert.ok(alone.length > 0 && beside.length / 5 >= alone.length / 2 / 2, `${beside.length} shell calls in 5 s beside the loops, ${alone.length} in 2 s alone: at least half the rate`);
      assert.equal(c.wires.length, 1, "the daemon never closed the connection");
    });

    await t.test("Busy: a module's 5th call and the connection's 17th are the closed Busy text; nothing is sent for them", async () => {
      await new Promise((r) => setTimeout(r, 2_500)); // the modules' shared budget refills after the loops
      const before = requests(w).length;
      const own = [0, 1, 2, 3, 4].map(() => list(ctx).then(() => "ok", (e) => e));
      const fifth = await own[4];
      assert.equal(fifth.code, "E_BACKPRESSURE");
      assert.equal(failureText(fifth), TEXT.busy);
      assert.equal(requests(w).length - before, 4, "the 5th was refused by the core, not sent");
      await Promise.all(own);
      const mark = requests(w).length;
      const burst = c.contexts.flatMap((x) => [0, 1, 2, 3].map(() => list(x).then(() => "ok", (e) => e)));
      const got = await Promise.all(burst);
      assert.equal(requests(w).length - mark, 16, "16 reach the daemon");
      assert.deepEqual(got.map((g) => (g === "ok" ? "ok" : g.code)), [...new Array(16).fill("ok"), ...new Array(4).fill("E_BACKPRESSURE")]);
      for (const g of got.slice(16)) assert.equal(failureText(g), TEXT.busy, "the closed text, no daemon text");
    });

    await t.test("the files module's tree on the daemon: a folder, a file, and a new folder cancels the old listing on the wire", async () => {
      const states = [];
      const tree = new TreeController(treeCalls(ctx), wsA.id, (s) => states.push(s));
      tree.go("");
      await until(() => tree.state.listing.kind === "ready", 10_000, "the listing");
      const readme = tree.state.listing.entries.find((e) => e.name === "README.txt");
      assert.ok(readme !== undefined);
      tree.open(readme);
      await until(() => tree.state.shown.kind !== "loading" && tree.state.shown.kind !== "none", 10_000, "the file");
      assert.equal(tree.state.shown.kind, "text");
      const mark = requests(w).length;
      tree.go("");
      const first = requests(w).at(-1).id;
      tree.go("");
      assert.equal(requests(w).length - mark, 2);
      assert.deepEqual(cancels(w).filter((id) => id === first), [first], "the old listing's one cancel frame");
      await until(() => tree.state.listing.kind === "ready", 10_000, "the new listing");
      tree.dispose();
    });

    await t.test("the files service's own budget (8 a project): the 9th call is the neutral text, not \"not connected\", and Try again works", async () => {
      const read = (x) => x.daemon.request("axis.files/1", "read", { target: { workspaceId: wsA.id }, path: "README.txt" });
      const holders = [c.contexts[1], c.contexts[2]].flatMap((x) => [0, 1, 2, 3].map(() => code(read(x))));
      const tree = new TreeController(treeCalls(c.contexts[3]), wsA.id, () => undefined);
      tree.go("");
      assert.deepEqual(await Promise.all(holders), new Array(8).fill("ok"));
      await until(() => tree.state.listing.kind !== "loading", 10_000, "the refused listing");
      assert.deepEqual(tree.state.listing, { kind: "failed", text: TEXT.unavailableNow }, "the daemon's E_UNAVAILABLE: the neutral sentence");
      assert.notEqual(TEXT.unavailableNow, TEXT.notConnected);
      tree.retry();
      await until(() => tree.state.listing.kind !== "loading", 10_000, "the listing again");
      assert.equal(tree.state.listing.kind, "ready", "Try again works once the budget is free");
      tree.dispose();
    });

    await t.test("another workspace: the daemon decides; another project's is served, an unknown one is gone, the target is sent as is", async () => {
      const page = await ctx.daemon.request("axis.files/1", "list", { target: { workspaceId: wsB.id }, path: "" });
      assert.ok(page.entries.some((e) => e.name === "README.txt"), "a workspace of another project is the daemon's to serve");
      assert.deepEqual(requests(w).at(-1).payload.target, { workspaceId: wsB.id }, "sent as the module named it");
      const unknown = "ws_00000000000000000000000000000000";
      const gone = await ctx.daemon.request("axis.files/1", "list", { target: { workspaceId: unknown }, path: "" }).then(() => undefined, (e) => e);
      assert.equal(gone?.code, "E_NOT_FOUND", "the daemon's own refusal");
      assert.equal(requests(w).at(-1).payload.target.workspaceId, unknown, "the client did not decide it");
      assert.equal(failureText(gone), TEXT.gone);
    });
    c.dispose();
  } finally {
    await disposeHosts();
    fx.cleanup();
    other.cleanup();
  }
});
