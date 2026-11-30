// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b: one table of cases, run against the REAL daemon host (the composed slice host in a child process, on a git fixture)
// with BOTH the protocol's own client (`AxisPortClient`, what the Code OSS overlay uses) and the own shell's zod-free renderer
// client (`AxisRendererPortClient`, packages/shell-core). Each case states what both must do; the one intended difference is
// named where it applies (a contract the welcome did not select: the renderer client answers E_VERSION_UNSUPPORTED, which the
// files module shows as "not available"; the protocol client answers E_METHOD_NOT_FOUND). Nothing is sent in either case.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AxisPortClient, ClientError } from "@axis/protocol";
import { AxisPortError, AxisRendererPortClient } from "../../packages/shell-core/dist/src/daemon/axisRendererPortClient.js";
import { createGitFixture, gitSkipReason } from "../../packages/daemon-host/dist/testing/git-fixture.js";
import { disposeHosts, registerProject, startHost, trustWindow } from "../../packages/daemon-host/dist/testing/slice-helpers.js";

// The host limits connects per window (a burst of 5, then 10 a minute: daemon-host control/connect-limiter.ts, the same
// budget as main's broker). Each case connects as its own window so the cases do not spend each other's budget; the burst
// itself is the last case.
let windows = 0;
const connect = (sup) => sup.connect(sup.attest({ windowId: `conf-${++windows}` }));

const ASK = [{ id: "axis.projects", versions: [1] }, { id: "axis.files", versions: [1] }, { id: "axis.audit", versions: [1] }];

/** A host connection as a port both clients take (`onMessage`/`onClose` return their unsubscribe). It counts what was sent. */
function portOf(conn) {
  const messages = new Set();
  const closes = new Set();
  const sent = [];
  let closed = false;
  conn.onMessage((m) => { for (const h of [...messages]) h(m); });
  conn.onClose(() => { closed = true; for (const h of [...closes]) h(); });
  return {
    sent,
    port: {
      postMessage: (m) => { if (closed) throw new Error("closed"); sent.push(m); conn.send(m); },
      send: (m) => { if (closed) throw new Error("closed"); sent.push(m); conn.send(m); },
      onMessage: (h) => (messages.add(h), () => messages.delete(h)),
      onClose: (h) => (closes.add(h), () => closes.delete(h)),
      close: () => { if (!closed) { closed = true; conn.close(); for (const h of [...closes]) h(); } },
    },
  };
}

/** The two clients behind one interface: open, call (outcome as `{ ok, result }`, `{ ok:false, code }` or `{ thrown: code }`). */
const CLIENTS = {
  protocol: {
    open: (port, contracts = ASK) => AxisPortClient.open(port, { contracts }),
    selected: (c) => c.welcome.contracts.map((x) => [x.id, x.version]).sort(),
    thrown: (e) => (e instanceof ClientError ? e.code : "other"),
  },
  renderer: {
    open: (port, contracts = ASK) => AxisRendererPortClient.open(port, { contracts }),
    selected: (c) => [...c.contracts].sort(),
    thrown: (e) => (e instanceof AxisPortError ? e.code : "other"),
  },
};

async function outcome(kind, promise) {
  try {
    const r = await promise;
    return r.ok ? { ok: true, result: r.result } : { ok: false, code: r.error.code };
  } catch (e) {
    return { thrown: CLIENTS[kind].thrown(e) };
  }
}

test("conformance: the protocol's client and the renderer's client against the real daemon host, case by case", { skip: gitSkipReason(), timeout: 180_000 }, async () => {
  const fx = createGitFixture();
  try {
    const h = await startHost(fx);
    await h.ready;
    trustWindow(h.sup);
    const projectId = await registerProject(h.sup, fx.repo);
    const seen = {};
    for (const kind of Object.keys(CLIENTS)) {
      const c = CLIENTS[kind];
      const r = (seen[kind] = {});
      // 1. hello/welcome: the same contracts are selected.
      const { port, sent } = portOf(connect(h.sup));
      const client = await c.open(port).catch((e) => { throw new Error(`${kind} step 1 open: ${c.thrown(e)}`); });
      r.selected = c.selected(client);
      // 2. A read: the same answer.
      r.projects = await outcome(kind, client.call("axis.projects", "list", {}));
      r.files = await outcome(kind, client.call("axis.files", "list", { target: { projectId }, path: "" }));
      // 3. A daemon refusal: the same closed code.
      r.refused = await outcome(kind, client.call("axis.files", "read", { target: { projectId }, path: "no-such-file.txt" }));
      // 4. A contract the welcome did not select: refused here, nothing sent.
      const before = sent.length;
      r.unselected = await outcome(kind, client.call("axis.agents", "list", { projectId }));
      r.unselectedSent = sent.length - before;
      // 5. A cancel: E_CANCELLED, and the connection still serves the next call.
      const ac = new AbortController();
      const cancelled = client.call("axis.projects", "list", {}, { signal: ac.signal });
      ac.abort();
      r.cancelled = await outcome(kind, cancelled);
      r.cancelFrames = sent.filter((m) => m.cancel !== undefined).length;
      r.afterCancel = (await outcome(kind, client.call("axis.projects", "list", {}))).ok;
      // 6. An oversized payload: no result; the connection is either still serving or closed, never hung.
      r.oversized = await outcome(kind, client.call("axis.projects", "list", { pad: "x".repeat(300_000) }));
      client.close?.();
      // 7. A hello asking only an unknown version of a contract: the daemon refuses the hello, and the client refuses to open.
      const v = portOf(connect(h.sup));
      r.versionMismatch = await c.open(v.port, [{ id: "axis.projects", versions: [999] }]).then((x) => (x.close(), c.selected(x)), (e) => ({ thrown: c.thrown(e) }));
      // 7b. A hello where one contract matches and one does not: the welcome selects only the one that does.
      const w = portOf(connect(h.sup));
      const partial = await c.open(w.port, [{ id: "axis.projects", versions: [1] }, { id: "axis.files", versions: [999] }]).catch((e) => { throw new Error(`${kind} step 7b open: ${c.thrown(e)}`); });
      r.partial = c.selected(partial);
      r.partialFiles = await outcome(kind, partial.call("axis.files", "list", { target: { projectId }, path: "" }));
      partial.close();
      // 8. The daemon closing mid-call: the call fails at once with the client's "unavailable" code, once.
      const m = portOf(connect(h.sup));
      const mid = await c.open(m.port).catch((e) => { throw new Error(`${kind} step 8 open: ${c.thrown(e)}`); });
      const pending = outcome(kind, mid.call("axis.files", "list", { target: { projectId }, path: "" }));
      m.port.close();
      r.closedMidCall = await pending;
    }
    // 9. The connect budget: one window's sixth connect in a burst is closed with no answer; both clients call it refused.
    for (const kind of Object.keys(CLIENTS)) {
      const c = CLIENTS[kind];
      const windowId = `burst-${kind}`;
      const results = [];
      for (let i = 0; i < 6; i++) {
        const { port } = portOf(h.sup.connect(h.sup.attest({ windowId })));
        results.push(await c.open(port).then((x) => (x.close(), "open"), (e) => c.thrown(e)));
      }
      seen[kind].burst = results;
    }
    const { protocol: p, renderer: q } = seen;
    assert.deepEqual(p.burst, ["open", "open", "open", "open", "open", "E_UNAUTHENTICATED"]);
    assert.deepEqual(q.burst, p.burst, "the same budget, and the same refusal");
    assert.deepEqual(q.selected, p.selected, "the same welcome");
    assert.deepEqual(q.selected.map(([id]) => id), ["axis.audit", "axis.files", "axis.projects"]);
    assert.deepEqual(q.projects, p.projects, "the same list");
    assert.equal(q.projects.ok, true);
    assert.deepEqual(q.files, p.files, "the same folder");
    assert.equal(q.files.ok, true);
    assert.ok(q.files.result.entries.some((e) => e.name === "README.txt"));
    assert.deepEqual(q.refused, p.refused, "the same refusal code");
    assert.deepEqual(q.refused, { ok: false, code: "E_NOT_FOUND" });
    assert.deepEqual([p.unselected, p.unselectedSent], [{ thrown: "E_METHOD_NOT_FOUND" }, 0], "the protocol client: method not found, nothing sent");
    assert.deepEqual([q.unselected, q.unselectedSent], [{ thrown: "E_VERSION_UNSUPPORTED" }, 0], "the renderer client: not supported (shown as not available), nothing sent");
    for (const r of [p, q]) {
      assert.deepEqual(r.cancelled, { thrown: "E_CANCELLED" });
      assert.equal(r.cancelFrames, 1, "one cancel frame");
      assert.equal(r.afterCancel, true);
      assert.notEqual(r.oversized.ok, true, "an oversized payload gets no result");
      assert.deepEqual(r.versionMismatch, { thrown: "E_UNAUTHENTICATED" }, "no common version: the hello is refused");
      assert.deepEqual(r.partial, [["axis.projects", 1]], "only the contract at a shared version");
    }
    assert.deepEqual([p.partialFiles, q.partialFiles], [{ thrown: "E_METHOD_NOT_FOUND" }, { thrown: "E_VERSION_UNSUPPORTED" }], "the named difference again");
    assert.deepEqual(p.closedMidCall, { thrown: "E_UNAVAILABLE" });
    assert.deepEqual(q.closedMidCall, { thrown: "unavailable" }, "the renderer client's closed code for a closed connection");
    assert.deepEqual(q.oversized, { thrown: "E_INVALID_ARGUMENT" }, "the renderer client refuses it before sending");
  } finally {
    await disposeHosts();
    fx.cleanup();
  }
});
