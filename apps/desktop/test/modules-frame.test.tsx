// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-14a PR 1: modules in the frame, with a test-only module. The router names a module route only when the registry has
// it, in exactly `m/<name>/<suffix>[/<workspaceId>]`; the rail shows the module's nav item; a module route shows the
// module's view once it is active, else the core's fixed sentences; the host's ports reach the daemon only through the
// core's table, register commands in the window's registry, and keep every module switched on until OS-4.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { screenStateOf } from "@axis/shell-core";
import { renderToStaticMarkup } from "react-dom/server";
import { ModuleHost, registerModules } from "@axis/shell-sdk";
import { CommandRegistry } from "@axis/ui";
import { AxisFakeDaemonClient, DEMO_SCENARIO } from "@axis/shell-core/testing";
import { App } from "../renderer/App.js";
import { routeOf, routeTitle } from "../renderer/frame/routes.js";
import { Boundary, MODULE_FAILED, MODULE_OFF, ModuleScreen, WORKSPACE_GONE } from "../renderer/modules/ModuleScreen.js";
import { RouteScreen, workspacesOf } from "../renderer/frame/Screens.js";
import { moduleEnabled, moduleNavItems, modulePorts, moduleRouteTable } from "../renderer/modules/useModules.js";
import { sampleModule } from "./fixtures/sample-module.js";

/** The sample fixture's id, the only module these renders allow (the app allows its first-party list only). */
const SAMPLE_ONLY: ReadonlySet<string> = new Set(["axis.sample"]);

const registration = registerModules([sampleModule()], SAMPLE_ONLY);
const routes = moduleRouteTable(registration);

test("the router names only registered module routes, in exactly their form; anything else is home", () => {
  assert.equal(routeOf("#/m/sample/view", routes), "m/sample/view");
  assert.equal(routeOf("#/m/sample/ws/ws_1", routes), "m/sample/ws/ws_1");
  assert.equal(routeTitle("m/sample/view", routes), "Sample view");
  const hostile = [
    "#/m/sample/view/x", "#/m/sample/ws", "#/m/sample/ws/../x", "#/m/sample/ws/..", "#/m/Sample/view", "#/m/sample/VIEW",
    "#/m/sample%2Fview", "#/m/sample/view%2F..", "#/m/sample/view?x=1", "#/m/sample/view#x", "#/m/sample//view",
    "#/m/sample/view/", "#/m/other/view", "#/m/sämple/view", `#/m/sample/ws/${"x".repeat(65)}`, "#/m/sample/ws/ws_1/ws_1",
    "#/m/__proto__/view", "#/m/constructor/view", "#/m/sample/constructor", "#/m//", "#/m/", "#/m", `#/m/sample/view${"/a".repeat(100)}`,
    "#/M/sample/view", "#m/sample/view", "#/m/sample/ws/-bad",
  ];
  for (const h of hostile) assert.equal(routeOf(h, routes), "home", h);
  assert.equal(routeOf("#/m/sample/view"), "home", "no table, no module route");
  for (const r of ["home", "workspaces", "agents", "tasks", "states"]) assert.equal(routeOf(`#/${r}`, routes), r, "core routes unchanged");
});

test("the rail item and the route table come from the manifest, titles cleaned and icons from the closed set", () => {
  assert.deepEqual(moduleNavItems(registration), [{ id: "m/sample/view", label: "Sample", icon: "▤" }]);
  assert.deepEqual([...routes.keys()], ["m/sample/view", "m/sample/ws"]);
  const fake = new AxisFakeDaemonClient(DEMO_SCENARIO);
  const html = renderToStaticMarkup(<App initialHash="#/m/sample/view" isMac={false} modules={[sampleModule()]} firstParty={SAMPLE_ONLY} client={fake} />);
  fake.dispose();
  assert.match(html, /<span>Sample<\/span>/, "the module's nav item in the rail, with a connected client");
  assert.doesNotMatch(renderToStaticMarkup(<App initialHash="#/m/sample/view" isMac={false} modules={[sampleModule()]} firstParty={SAMPLE_ONLY} />), /<span>Sample<\/span>/, "no client: no module item (OS-3.2b rail rule)");
  assert.match(html, /Sample view/, "the module route's title");
  const other = new AxisFakeDaemonClient(DEMO_SCENARIO);
  const unlisted = renderToStaticMarkup(<App initialHash="#/m/sample/view" isMac={false} modules={[sampleModule()]} client={other} />);
  other.dispose();
  assert.doesNotMatch(unlisted, /<span>Sample<\/span>|Sample view/, "a module outside the first-party list does not load");
  assert.doesNotMatch(renderToStaticMarkup(<App initialHash="#/m/sample/view" isMac={false} />), /Sample view/, "without the module the hash is home");
});

async function activeHost(entry = sampleModule()) {
  const reg = registerModules([entry], SAMPLE_ONLY);
  const host = new ModuleHost(reg.modules, modulePorts(reg, undefined, new CommandRegistry("other"), () => {}, () => {}));
  await host.use("axis.sample");
  return host;
}

test("a module route shows the view once active, the core's sentences otherwise, and only a workspace of the snapshot", async () => {
  const host = await activeHost();
  assert.match(renderToStaticMarkup(<ModuleScreen host={host} route={{ moduleId: "axis.sample", suffix: "view" }} workspaces={new Set()} />), /Sample module view/);
  assert.match(renderToStaticMarkup(<ModuleScreen host={host} route={{ moduleId: "axis.sample", suffix: "ws", workspaceId: "ws_1" }} workspaces={new Set(["ws_1"])} />), /Sample for ws_1/);
  assert.match(renderToStaticMarkup(<ModuleScreen host={host} route={{ moduleId: "axis.sample", suffix: "ws", workspaceId: "ws_9" }} workspaces={new Set(["ws_1"])} />), new RegExp(WORKSPACE_GONE));
  host.switchModule("axis.sample", false);
  assert.match(renderToStaticMarkup(<ModuleScreen host={host} route={{ moduleId: "axis.sample", suffix: "view" }} workspaces={new Set()} />), new RegExp(MODULE_OFF));
  const failed = await activeHost({ ...sampleModule(), load: () => Promise.reject(new Error("secret text")) });
  const html = renderToStaticMarkup(<ModuleScreen host={failed} route={{ moduleId: "axis.sample", suffix: "view" }} workspaces={new Set()} />);
  assert.match(html, new RegExp(MODULE_FAILED.replace(".", "\\.")));
  assert.doesNotMatch(html, /secret/);
  const notAComponent = await activeHost(sampleModule((ctx) => ctx.bind.route("view", "div")));
  assert.match(renderToStaticMarkup(<ModuleScreen host={notAComponent} route={{ moduleId: "axis.sample", suffix: "view" }} workspaces={new Set()} />), new RegExp(MODULE_FAILED.replace(".", "\\.")), "a bound value that is not a component is not rendered");
  const unbound = await activeHost(sampleModule(() => {}));
  assert.match(renderToStaticMarkup(<ModuleScreen host={unbound} route={{ moduleId: "axis.sample", suffix: "view" }} workspaces={new Set()} />), new RegExp(MODULE_FAILED.replace(".", "\\.")), "an unbound route shows the failure sentence");
});

test("the ports: every module switched on (until OS-4), commands namespaced in the window's registry, the daemon only through the core's table", async () => {
  assert.equal(moduleEnabled("axis.sample"), true);
  assert.equal(moduleEnabled("axis.anything"), true);
  const commands = new CommandRegistry("other");
  const reports: unknown[] = [];
  const none = modulePorts(registration, undefined, commands, () => {}, (code, index) => reports.push([code, index]));
  assert.deepEqual(await none.send("axis.files/1", "list", {}, new AbortController().signal, "axis.sample"), { ok: false, code: "unavailable" }, "no client: not connected (the client's own code, not the daemon's E_UNAVAILABLE)");
  const reg = none.registerCommand("axis.sample.reveal", "Reveal", undefined, () => {});
  assert.deepEqual(commands.list().map((c) => c.id), ["axis.sample.reveal"]);
  reg.dispose();
  assert.deepEqual(commands.list(), []);
  none.report({ code: "load_failed", index: 0 });
  assert.deepEqual(reports, [["load_failed", 0]]);
  assert.ok(Object.isFrozen(none.ui));
  const fake = new AxisFakeDaemonClient({ ...DEMO_SCENARIO, "axis.files/1 list": { entries: [] } }, { contracts: ["axis.projects", "axis.files"] });
  const ports = modulePorts(registration, fake, commands, () => {}, () => {});
  assert.deepEqual(await ports.send("axis.files/1", "list", { target: { workspaceId: "ws_1" }, path: "" }, new AbortController().signal, "axis.sample"), { ok: true, value: { entries: [] } });
  assert.deepEqual(await ports.send("axis.projects/1", "list", {}, new AbortController().signal, "axis.sample"), { ok: false, code: "E_POLICY_DENIED" }, "in the core's table, not in this module's manifest");
  assert.deepEqual(await ports.send("axis.files/1", "list", { target: { workspaceId: "ws_1" }, path: "" }, new AbortController().signal, "axis.other"), { ok: false, code: "unavailable" }, "an unknown module reaches nothing");
  fake.dispose();
});

test("the ports: a window's modules share one message budget (20 a second, a burst of 40), besides each module's own 30", async () => {
  const second = sampleModule();
  const reg = registerModules([sampleModule(), { ...second, manifest: { ...(second.manifest as Record<string, unknown>), id: "axis.second" } }], new Set(["axis.sample", "axis.second"]));
  const fake = new AxisFakeDaemonClient({ ...DEMO_SCENARIO, "axis.files/1 list": { entries: [] } }, { contracts: ["axis.projects", "axis.files"] });
  // The budgets' clock is the test's: time moves only when the test moves it, however slow the machine is.
  let t = 0;
  const ports = modulePorts(reg, fake, new CommandRegistry("other"), () => {}, () => {}, () => t);
  const go = (id: string) => ports.send("axis.files/1", "list", { target: { workspaceId: "ws_1" }, path: "" }, new AbortController().signal, id).then((r) => (r.ok ? "ok" : r.code));
  const run = async (id: string, n: number) => {
    const out: string[] = [];
    for (let i = 0; i < n; i++) out.push(await go(id));
    return out;
  };
  assert.deepEqual(await run("axis.sample", 25), new Array(25).fill("ok"));
  const then = await run("axis.second", 20);
  assert.equal(then.filter((x) => x === "ok").length, 15, "the second module had only the shared budget's 15 left, not its own 30");
  assert.ok(then.slice(15).every((x) => x === "E_BACKPRESSURE"));
  t += 1_000;
  const later = await run("axis.second", 25);
  assert.equal(later.filter((x) => x === "ok").length, 20, "a second later the shared budget refilled by 20, not the module's own 30");
  assert.ok(later.slice(20).every((x) => x === "E_BACKPRESSURE"));
  fake.dispose();
});

test("the error boundary turns a throwing view into the failure sentence, and the module screen always wraps its view in it", () => {
  assert.deepEqual(Boundary.getDerivedStateFromError(), { broken: true });
  const b = new Boundary({ children: "view" });
  assert.equal(b.render(), "view");
  b.state = { broken: true };
  assert.match(renderToStaticMarkup(<>{b.render()}</>), new RegExp(MODULE_FAILED.replace(".", "\\.")));
  const source = readFileSync(fileURLToPath(new URL("../../../renderer/modules/ModuleScreen.tsx", import.meta.url)), "utf8");
  assert.match(source, /return <Boundary>\{createElement\(view/);
  const screens = readFileSync(fileURLToPath(new URL("../../../renderer/frame/Screens.tsx", import.meta.url)), "utf8");
  assert.match(screens, /<ModuleScreen key=\{`\$\{moduleRoute\.moduleId\}\/\$\{moduleRoute\.suffix\}\/\$\{moduleRoute\.workspaceId \?\? ""\}`\}/, "each route is its own screen and boundary");
});

test("disposing the host retires every module: off, and its commands gone from the window's registry; the app disposes it on change", async () => {
  const commands = new CommandRegistry("other");
  const reg = registerModules([{ ...sampleModule((ctx) => {
    ctx.bind.route("view", () => null);
    ctx.bind.route("ws", () => null);
  }), manifest: { ...(sampleModule().manifest as any), contributes: { ...(sampleModule().manifest as any).contributes, commands: [{ id: "go", title: "Go" }] } } }], SAMPLE_ONLY);
  const host = new ModuleHost(reg.modules, modulePorts(reg, undefined, commands, () => {}, () => {}));
  await host.use("axis.sample");
  assert.equal(host.stateOf("axis.sample"), "active");
  host.dispose();
  assert.equal(host.stateOf("axis.sample"), "disabled");
  const source = readFileSync(fileURLToPath(new URL("../../../renderer/modules/useModules.ts", import.meta.url)), "utf8");
  assert.match(source, /useEffect\(\(\) => \(\) => host\.dispose\(\), \[host\]\);/, "a replaced host is disposed");
  const app = readFileSync(fileURLToPath(new URL("../../../renderer/App.tsx", import.meta.url)), "utf8");
  assert.match(app, /const onHash = \(\) => setRoute\(routeOf\(window\.location\.hash, modules\.routes\)\);/, "the hash listener routes with the module table");
});

test("a manifest title is cleaned for the rail and the route title (a private-use character is replaced)", () => {
  const odd = registerModules([{ ...sampleModule(), manifest: { ...(sampleModule().manifest as any), contributes: { routes: [{ id: "view", title: "View" }], navItems: [{ id: "view", title: "Nav", icon: "files", route: "view" }] } } }], SAMPLE_ONLY);
  assert.equal(moduleNavItems(odd)[0]!.label, "Nav�");
  assert.equal(moduleRouteTable(odd).get("m/sample/view")!.title, "View�");
});

test("a module route: only a workspace key of the snapshot (never a project id), and the service states first", async () => {
  const snapshot = await (async () => {
    const fake = new AxisFakeDaemonClient(DEMO_SCENARIO);
    const { AxisDaemonApi, AxisSnapshotLoader } = await import("@axis/shell-core");
    const s = await new AxisSnapshotLoader(new AxisDaemonApi(fake)).load({ kind: "ready" });
    fake.dispose();
    return s;
  })();
  const ws = workspacesOf(snapshot);
  for (const p of snapshot.projects) assert.equal(ws.has(p.id), false, `project ${p.id} is not a workspace`);
  assert.ok(snapshot.entries.every((e) => ws.has(e.key)));
  const host = await activeHost();
  const ready = screenStateOf({ status: { kind: "ready" }, snapshot, secureStorage: "unknown" });
  assert.match(renderToStaticMarkup(<RouteScreen route="m/sample/view" screen={ready} snapshot={snapshot} modules={{ host, routes }} />), /Sample module view/);
  const projectAsWorkspace = `m/sample/ws/${snapshot.projects[0]!.id}` as const;
  assert.match(renderToStaticMarkup(<RouteScreen route={projectAsWorkspace} screen={ready} snapshot={snapshot} modules={{ host, routes }} />), new RegExp(WORKSPACE_GONE));
  for (const status of [{ kind: "down" }, { kind: "connecting" }] as const) {
    const html = renderToStaticMarkup(<RouteScreen route="m/sample/view" screen={screenStateOf({ status, snapshot: undefined, secureStorage: "unknown" })} snapshot={undefined} modules={{ host, routes }} />);
    assert.doesNotMatch(html, /Sample module view/, `${status.kind}: the service state, not the module`);
  }
  assert.doesNotMatch(renderToStaticMarkup(<RouteScreen route="m/sample/view" screen={ready} snapshot={snapshot} />), /Sample module view/, "no modules, no module screen");
});

test("each module reaches only its own declared pairs: a second module cannot use the first one's", async () => {
  const two = registerModules([sampleModule(), { manifest: { ...(sampleModule().manifest as any), id: "axis.other", requires: { contracts: { "axis.projects/1": ["list"] } }, contributes: {} }, load: async () => ({ activate: () => {} }) }], new Set(["axis.sample", "axis.other"]));
  const fake = new AxisFakeDaemonClient({ ...DEMO_SCENARIO, "axis.files/1 list": { entries: [] } }, { contracts: ["axis.projects", "axis.files"] });
  const ports = modulePorts(two, fake, new CommandRegistry("other"), () => {}, () => {});
  const s = new AbortController().signal;
  assert.deepEqual(await ports.send("axis.files/1", "list", { target: { workspaceId: "ws_1" }, path: "" }, s, "axis.other"), { ok: false, code: "E_POLICY_DENIED" }, "the other module did not declare files");
  assert.deepEqual(await ports.send("axis.projects/1", "list", {}, s, "axis.sample"), { ok: false, code: "E_POLICY_DENIED" }, "the sample did not declare projects");
  assert.ok((await ports.send("axis.projects/1", "list", {}, s, "axis.other")).ok);
  fake.dispose();
  const source = readFileSync(fileURLToPath(new URL("../../../renderer/modules/useModules.ts", import.meta.url)), "utf8");
  assert.match(source, /\[registration, client, commands\],\n  \);\n/, "the host is rebuilt when the client changes");
});

test("the module screen follows the host and checks the workspace before it starts the module (effects: pinned in source; the Electron smoke of PR 2 drives them)", () => {
  const source = readFileSync(fileURLToPath(new URL("../../../renderer/modules/ModuleScreen.tsx", import.meta.url)), "utf8");
  assert.match(source, /const watch = host\.onChange\(follow\);/, "the page follows the module's state");
  assert.match(source, /useEffect\(\(\) => \{\n    if \(workspaceGone\) return undefined;/, "nothing starts for a workspace that is not open");
});
