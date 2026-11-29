// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3b §3 and §8, the window binding at run time: it grants nothing and is never signed; a rebind changes nothing else; it is
// never restored after a restart. And the §5 pins: agents' default admitNewHome is unwired; the Code OSS overlay keeps its own
// folder source. Mutants: the binding signed into the identity; a rebind ending the epoch or reaching the broker; a binding
// persisted; the default admitNewHome wired; the overlay selecting the own shell's actions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { OutboundMessage } from "../src/control/messages.js";
import { ConnectBroker, createOwnProjectActions, type OwnProjectActionsOptions } from "../src/main/index.js";
import type { MainIdentity } from "../src/main/attest-sign.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const src = (p: string): string => readFileSync(`${REPO}${p}`, "utf8");

/** Project actions over a host that knows p-a and p-b; every other port is a recording no-op. */
function actions(over: Partial<OwnProjectActionsOptions> = {}) {
  const sent: string[] = [];
  const a = createOwnProjectActions({
    send: (m) => {
      sent.push(m.type);
      const id = (m as { projectId?: string }).projectId;
      setImmediate(() => a.answer({ type: "projects.described", requestId: m.requestId, ok: true, name: id ?? "x", path: `/r/${id}`, trusted: true } as unknown as OutboundMessage));
      return true;
    },
    choose: () => assert.fail("no dialog"),
    pick: () => assert.fail("no picker"),
    focused: () => true,
    realpath: async (p) => p,
    show: () => assert.fail("no dialog"),
    now: () => 0,
    ...over,
  });
  return { a, sent };
}

test("a bound window's connection is signed with no workspace id and no project id (the binding is never signed)", async () => {
  const identities: MainIdentity[] = [];
  const broker = new ConnectBroker<{ n: string }>({
    supervisor: { connect: (identity) => (identities.push(identity), true) },
    createChannel: () => ({ daemonEnd: { n: "d" }, rendererEnd: { n: "r" } }),
    closePort: () => undefined,
    randomBytes: (n) => randomBytes(n),
    workbenchUrls: [],
    now: () => 0,
  });
  const { a } = actions();
  assert.equal((await a.act(3, { nonce: "n", action: "open", projectId: "p-a" }))?.outcome, "opened");
  assert.equal(a.bindingOf(3), "p-a");
  assert.equal(broker.connectApp(3, 1, "n-1").ok, true);
  assert.equal(identities.length, 1);
  const id = identities[0] as unknown as Record<string, unknown>;
  assert.equal(Object.hasOwn(id, "workspaceId"), false, "no workspace id");
  assert.ok(!Object.values(id).includes("p-a") && !JSON.stringify(id).includes("p-a"), "no project id anywhere in the identity");
});

test("a rebind changes nothing else: no epoch end, no window.gone, no broker call; only the closed window_rebound count", async () => {
  const events: Array<[string, number]> = [];
  const { a, sent } = actions({ onEvent: (e, n) => void events.push([e, n]) });
  await a.act(1, { nonce: "n", action: "open", projectId: "p-a" });
  await a.act(1, { nonce: "n", action: "open", projectId: "p-b" });
  assert.equal(a.bindingOf(1), "p-b");
  assert.deepEqual(sent, ["projects.describe", "projects.describe"], "only describe reaches the host: no window.gone, no other message");
  assert.deepEqual(events, [["window_rebound", 1], ["window_rebound", 2]]);
  // The actions hold no registry, broker or supervisor: a rebind cannot end an epoch or close a connection (source pin).
  const own = src("packages/daemon-host/src/main/own-project-actions.ts");
  for (const word of ["endEpoch", "windowGone", "window.gone", "ConnectBroker", "connectApp", "WindowRegistry"]) assert.ok(!own.includes(word), `own-project-actions.ts names ${word}`);
});

test("the binding lives in memory only: a new instance (a restart) has none, and nothing is persisted", async () => {
  const { a } = actions();
  await a.act(1, { nonce: "n", action: "open", projectId: "p-a" });
  assert.equal(a.bindingOf(1), "p-a");
  a.dispose();
  const { a: restarted } = actions();
  assert.equal(restarted.bindingOf(1), undefined, "never restored");
  const own = src("packages/daemon-host/src/main/own-project-actions.ts");
  for (const word of ["node:fs", "writeFile", "localStorage", "safeStorage", "anchor"]) assert.ok(!own.includes(word), `own-project-actions.ts names ${word}`);
});

test("agents' default admitNewHome stays unwired: composition passes its own, the journal's trust", () => {
  const serving = src("packages/daemon-host/src/compose-serving.ts");
  assert.match(serving, /admitNewHome: \(_caller, projectId\) => journal\.getProject\(projectId\)\?\.trusted === true,/);
  assert.equal((src("packages/daemon-host/src/agents/service.ts").match(/registryAdmission\(/g) ?? []).length >= 1, true, "the default exists");
  assert.ok(!serving.includes("registryAdmission"), "and is never what composition uses");
});

test("the Code OSS overlay keeps its own folder source: it never selects the own shell's project actions", () => {
  const overlayFiles = ["code-oss/overlay/src/vs/axis/code/electron-main/axisMainSeam.ts", "code-oss/overlay/src/vs/axis/code/electron-main/axisMainPorts.ts"];
  for (const f of overlayFiles) {
    const s = src(f);
    assert.ok(!s.includes("createOwnProjectActions") && !s.includes("own-project-actions"), `${f} never reaches the own shell's actions`);
  }
  assert.match(src("code-oss/overlay/src/vs/axis/code/electron-main/axisMainPorts.ts"), /export function windowFolder\(/, "the overlay's own window-folder source");
});
