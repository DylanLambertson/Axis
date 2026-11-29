// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-9: the project actions in the renderer. The one bridge passes on only this page's own answers on the project channel;
// Trust and Stop trusting are open-then-act, the second sent only on `opened`; nothing on screen changes ahead of the next
// snapshot; the buttons follow the daemon's flag and are off while an action runs or the rows are stale.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { AxisDaemonApi, AxisOwnProjectClient, AxisSnapshotLoader, homeViewOf, ownProjectSentence, screenStateOf, type IAxisSnapshot } from "@axis/shell-core";
import { AxisFakeDaemonClient, AxisFakeProjectBridge, DEMO_SCENARIO } from "@axis/shell-core/testing";
import { PROJECT_RESULT_CHANNEL, preloadProjectBridge } from "../renderer/data/bridge.js";
import { RouteScreen } from "../renderer/frame/Screens.js";
import { HomeScreen, TrustAction } from "../renderer/home/HomeScreen.js";
import { ProjectActions, announcementOf, knownProjects, runProjectAction, type IProjectActions } from "../renderer/projects/useProjectActions.js";

const bytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** A page with a preload: records projectAction calls and delivers message events to the bridge's listener. */
function fakePage() {
  const calls: unknown[][] = [];
  const listeners = new Set<(e: unknown) => void>();
  const page: any = {
    axis: { projectAction: (...a: unknown[]) => void calls.push(a) },
    location: { origin: "axis-app://shell" },
    addEventListener: (type: string, l: (e: unknown) => void) => type === "message" && listeners.add(l),
    removeEventListener: (type: string, l: (e: unknown) => void) => type === "message" && listeners.delete(l),
  };
  const post = (event: unknown) => listeners.forEach((l) => l(event));
  return { page, calls, post, listeners };
}

async function withWindow<T>(page: unknown, body: () => Promise<T> | T): Promise<T> {
  const g = globalThis as { window?: unknown };
  const before = g.window;
  g.window = page;
  try {
    return await body();
  } finally {
    g.window = before;
  }
}

test("the bridge: no preload, no bridge; requests go out as the preload's arguments; only this page's own answers pass", async () => {
  await withWindow({ location: { origin: "axis-app://shell" } }, () => assert.equal(preloadProjectBridge(), undefined));
  await withWindow({ axis: { get projectAction() { throw new Error("getter"); } }, location: { origin: "x" } }, () => assert.equal(preloadProjectBridge(), undefined, "an accessor is not run"));
  const { page, calls, post, listeners } = fakePage();
  await withWindow(page, async () => {
    const bridge = preloadProjectBridge()!;
    const client = new AxisOwnProjectClient(bridge, bytes);
    const pending = client.run("open", "proj-billing", new Set(["proj-billing"]));
    assert.equal(calls.length, 1);
    const [nonce, action, projectId] = calls[0] as [string, string, string];
    assert.deepEqual([action, projectId, calls[0]!.length], ["open", "proj-billing", 3]);
    const data = { nonce, outcome: "opened" };
    const other = {};
    post({ source: other, origin: "axis-app://shell", data: { channel: PROJECT_RESULT_CHANNEL, data } });
    post({ source: page, origin: "https://evil.example", data: { channel: PROJECT_RESULT_CHANNEL, data } });
    post({ source: page, origin: "axis-app://shell", data: { channel: "axis:connectResult", data } });
    post({ source: page, origin: "axis-app://shell", data: { get channel() { throw new Error("x"); }, data } });
    post({ source: page, origin: "axis-app://shell", data: null });
    assert.equal(client.busy, true, "another window, another origin, another channel and an unreadable message settle nothing");
    post({ source: page, origin: "axis-app://shell", data: { channel: PROJECT_RESULT_CHANNEL, data } });
    assert.deepEqual(await pending, { outcome: "opened" });
    void client.run("add");
    assert.equal((calls[1] as unknown[]).length, 2, "add goes out without a project id");
    client.dispose();
    assert.equal(listeners.size, 0, "dispose removes the listener");
  });
});

async function demoSnapshot(): Promise<IAxisSnapshot> {
  const fake = new AxisFakeDaemonClient(DEMO_SCENARIO);
  const snapshot = await new AxisSnapshotLoader(new AxisDaemonApi(fake)).load({ kind: "ready" });
  fake.dispose();
  return snapshot;
}

test("Trust and Stop trusting are open then act; the act is sent only on opened; Add is one ask", async () => {
  const known = new Set(["proj-a", "proj-b"]);
  const ok = new AxisFakeProjectBridge({}, 0);
  const client = new AxisOwnProjectClient(ok, bytes);
  assert.equal(await runProjectAction(client, "trust", "proj-a", known), "trusted");
  assert.equal(await runProjectAction(client, "untrust", "proj-b", known), "untrusted");
  assert.equal(await runProjectAction(client, "add", undefined, known), "added_read_only");
  assert.deepEqual(ok.requests.map((r) => (r.action === "open" ? `open:${r.projectId}` : r.action)), ["open:proj-a", "trust", "open:proj-b", "untrust", "add"]);
  client.dispose();
  for (const refusal of ["not_found", "busy", "refused", "unavailable"] as const) {
    const bridge = new AxisFakeProjectBridge({ open: refusal }, 0);
    const c = new AxisOwnProjectClient(bridge, bytes);
    assert.equal(await runProjectAction(c, "trust", "proj-a", known), refusal);
    assert.deepEqual(bridge.requests.map((r) => r.action), ["open"], `${refusal}: no trust sent`);
    c.dispose();
  }
  const none = new AxisFakeProjectBridge({}, 0);
  const c2 = new AxisOwnProjectClient(none, bytes);
  assert.equal(await runProjectAction(c2, "trust", "proj-zzz", known), "refused", "an id not in the snapshot");
  assert.equal(none.requests.length, 0);
  c2.dispose();
});

test("an answer never changes a row: after open (A), a rebind and trust, the rows are the snapshot's until it is read again", async () => {
  const snapshot = await demoSnapshot();
  const docs = snapshot.projects.find((p) => !p.trusted)!;
  const bridge = new AxisFakeProjectBridge({}, 0);
  const client = new AxisOwnProjectClient(bridge, bytes);
  const outcome = await runProjectAction(client, "trust", docs.id, knownProjects(snapshot));
  assert.equal(outcome, "trusted");
  // Meanwhile main's binding moved on (another action bound this window elsewhere): status names another project.
  bridge.answer({ nonce: "Z".repeat(22), outcome: "status_trusted", projectId: "proj-other" });
  const actions: IProjectActions = { busy: false, message: ownProjectSentence(outcome), run: () => {} };
  const html = renderToStaticMarkup(<HomeScreen view={homeViewOf(snapshot)} actions={actions} />);
  assert.match(html, /The repository is trusted to run\./, "the outcome is shown as a sentence");
  assert.match(html, /<span class="axis-tag axis-tag--warn">Untrusted: read only<\/span>/, "the row still says what the snapshot says");
  client.dispose();
});

test("the row buttons follow the daemon's flag, name their project, and are off while busy or stale; Add project goes live", async () => {
  const snapshot = await demoSnapshot();
  const runs: string[] = [];
  const actions = (busy: boolean): IProjectActions => ({ busy, message: undefined, run: (ask, id) => void runs.push(`${ask}:${id}`) });
  const html = renderToStaticMarkup(<HomeScreen view={homeViewOf(snapshot)} actions={actions(false)} />);
  assert.equal(html.match(/>Stop trusting</g)?.length, snapshot.projects.filter((p) => p.trusted).length);
  assert.equal(html.match(/>Trust to run…</g)?.length, snapshot.projects.filter((p) => !p.trusted).length);
  assert.match(html, /<span class="axis-tag">Trusted to run<\/span><button[^>]*>Stop trusting<\/button>/, "a trusted row offers Stop trusting");
  assert.match(html, /<span class="axis-tag axis-tag--warn">Untrusted: read only<\/span><button[^>]*>Trust to run…<\/button>/, "an untrusted row offers Trust to run…");
  for (const m of html.matchAll(/<button type="button" class="axis-btn axis-home__trust"([^>]*)>/g)) {
    assert.match(m[1]!, /aria-describedby="[^"]+"/, "each names its project heading");
    assert.doesNotMatch(m[1]!, /autofocus|disabled/);
  }
  assert.match(renderToStaticMarkup(<HomeScreen view={homeViewOf(snapshot)} actions={actions(true)} />), /class="axis-btn axis-home__trust" disabled=""/);
  assert.match(renderToStaticMarkup(<HomeScreen view={{ ...homeViewOf(snapshot), stale: true }} actions={actions(false)} />), /class="axis-btn axis-home__trust" disabled=""/);
  assert.doesNotMatch(renderToStaticMarkup(<HomeScreen view={homeViewOf(snapshot)} />), /axis-home__trust/, "no buttons without a bridge");
  const empty = screenStateOf({ status: { kind: "ready" }, snapshot: { ...snapshot, projects: [], entries: [], notRegistered: true }, secureStorage: "unknown" });
  assert.equal(empty.kind, "empty");
  assert.match(renderToStaticMarkup(<RouteScreen route="home" screen={empty} actions={actions(false)} />), /<button type="button" class="axis-btn axis-btn--primary">Add project<\/button>/);
  assert.match(renderToStaticMarkup(<RouteScreen route="home" screen={empty} />), /disabled=""[^>]*>Add project/);
  assert.match(renderToStaticMarkup(<RouteScreen route="home" screen={{ ...empty, readOnly: true }} actions={actions(false)} />), /Projects cannot be added while the service is read only/);
  const ready = screenStateOf({ status: { kind: "degraded" }, snapshot, secureStorage: "unknown" });
  assert.doesNotMatch(renderToStaticMarkup(<RouteScreen route="home" screen={ready} snapshot={snapshot} actions={actions(false)} />), /axis-home__trust/, "no trust buttons while the service is read only");
});

test("the actions' controller: open gets only the last snapshot's ids, every outcome is followed by a reload, one at a time, never stuck", async () => {
  const snapshot = await demoSnapshot();
  const docs = snapshot.projects.find((p) => !p.trusted)!;
  const bridge = new AxisFakeProjectBridge({}, 0);
  const client = new AxisOwnProjectClient(bridge, bytes);
  let reloads = 0;
  let current: IAxisSnapshot | undefined = snapshot;
  const actions = new ProjectActions(client, () => current, () => void reloads++, () => {});
  await actions.ask("trust", docs.id);
  assert.equal(actions.message, "The repository is trusted to run.");
  assert.equal(reloads, 1, "the rows are read again after the answer");
  current = { ...snapshot, projects: [] };
  await actions.ask("trust", docs.id);
  assert.equal(actions.message, ownProjectSentence("refused"), "an id no longer in the snapshot is refused");
  assert.equal(bridge.requests.filter((r) => r.action === "open").length, 1, "and nothing was sent for it");
  assert.equal(reloads, 2);
  current = snapshot;
  const slow = new AxisFakeProjectBridge({}, 30);
  const c2 = new AxisOwnProjectClient(slow, bytes);
  const a2 = new ProjectActions(c2, () => current, () => {}, () => {});
  const first = a2.ask("add");
  assert.equal(a2.busy, true);
  assert.equal(a2.message, undefined, "the message is cleared at the start");
  await a2.ask("add");
  assert.equal(slow.requests.length, 1, "a second click while one runs sends nothing");
  assert.equal(a2.busy, true, "and leaves the first one running: the buttons stay off");
  assert.equal(a2.message, undefined, "no outcome is shown for the ignored click");
  await first;
  assert.equal(a2.busy, false);
  a2.clear();
  assert.equal(a2.message, undefined, "cleared on a route change");
  const broken = new ProjectActions({ run: () => Promise.reject(new Error("x")) } as unknown as AxisOwnProjectClient, () => current, () => {}, () => {});
  await broken.ask("add");
  assert.equal(broken.busy, false, "a failure ends, it does not leave the buttons off");
  assert.equal(broken.message, ownProjectSentence("unavailable"));
  client.dispose();
  c2.dispose();
});

test("Add project is off while an action runs", async () => {
  const snapshot = await demoSnapshot();
  const empty = screenStateOf({ status: { kind: "ready" }, snapshot: { ...snapshot, projects: [], entries: [], notRegistered: true }, secureStorage: "unknown" });
  const busy: IProjectActions = { busy: true, message: undefined, run: () => {} };
  assert.match(renderToStaticMarkup(<RouteScreen route="home" screen={empty} actions={busy} />), /disabled=""[^>]*>Add project<\/button>[\s\S]*Another project action is in progress\./);
});

test("each row button sends its own action and moves focus off itself first; the announcement and route change rules", async () => {
  const snapshot = await demoSnapshot();
  const view = homeViewOf(snapshot);
  const trusted = view.projects.find((p) => p.trusted)!;
  const untrusted = view.projects.find((p) => !p.trusted)!;
  const order: string[] = [];
  const rec: IProjectActions = { busy: false, message: undefined, run: (ask, id) => void order.push(`${ask}:${id}`) };
  for (const project of [trusted, untrusted]) {
    const el = TrustAction({ project, actions: rec, stale: false, describedBy: "h", focusAway: () => void order.push("focus") }) as { props: { onClick: () => void } };
    el.props.onClick();
  }
  assert.deepEqual(order, ["focus", `untrust:${trusted.id}`, "focus", `trust:${untrusted.id}`]);
  assert.equal(announcementOf("Project home", undefined), "Project home");
  assert.equal(announcementOf("Project home", { busy: true, message: undefined, run: () => {} }), "", "an action's start does not speak the title again");
  assert.equal(announcementOf("Project home", { busy: false, message: "Added.", run: () => {} }), "Added.");
  const source = readFileSync(fileURLToPath(new URL("../../../renderer/App.tsx", import.meta.url)), "utf8");
  assert.match(source, /announcement=\{announcementOf\(title, actions\)\}/, "the live region is fed by announcementOf");
  assert.match(source, /actions\?\.forRoute\(route\);/, "the route is told to the actions on every render");
});

test("the message: cleared at each start (a second action), and forgotten on a route change", async () => {
  const snapshot = await demoSnapshot();
  const bridge = new AxisFakeProjectBridge({}, 20);
  const client = new AxisOwnProjectClient(bridge, bytes);
  const actions = new ProjectActions(client, () => snapshot, () => {}, () => {});
  await actions.ask("add");
  assert.ok(actions.message !== undefined);
  const second = actions.ask("add");
  assert.equal(actions.message, undefined, "the first outcome is gone as soon as the second starts");
  await second;
  actions.forRoute("home");
  assert.ok(actions.message !== undefined, "the first route seen keeps it");
  actions.forRoute("home");
  assert.ok(actions.message !== undefined, "the same route keeps it");
  actions.forRoute("workspaces");
  assert.equal(actions.message, undefined, "a new route forgets it");
  client.dispose();
});
