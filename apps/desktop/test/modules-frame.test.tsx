// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-14a PR 1: modules in the frame, with a test-only module. The router names a module route only when the registry has
// it, in exactly `m/<name>/<suffix>[/<workspaceId>]`; the rail shows the module's nav item; a module route shows the
// module's view once it is active, else the core's fixed sentences; the host's ports reach the daemon only through the
// core's table, register commands in the window's registry, and keep every module switched on until OS-4.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { ModuleHost, registerModules } from "@axis/shell-sdk";
import { CommandRegistry } from "@axis/ui";
import { AxisFakeDaemonClient, DEMO_SCENARIO } from "@axis/shell-core/testing";
import { App } from "../renderer/App.js";
import { routeOf, routeTitle } from "../renderer/frame/routes.js";
import { MODULE_FAILED, MODULE_OFF, ModuleScreen, WORKSPACE_GONE } from "../renderer/modules/ModuleScreen.js";
import { moduleEnabled, moduleNavItems, modulePorts, moduleRouteTable } from "../renderer/modules/useModules.js";
import { sampleModule } from "./fixtures/sample-module.js";

const registration = registerModules([sampleModule()]);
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
  const html = renderToStaticMarkup(<App initialHash="#/m/sample/view" isMac={false} modules={[sampleModule()]} />);
  assert.match(html, /<span>Sample<\/span>/, "the module's nav item in the rail");
  assert.match(html, /Sample view/, "the module route's title");
  assert.doesNotMatch(renderToStaticMarkup(<App initialHash="#/m/sample/view" isMac={false} />), /Sample view/, "without the module the hash is home");
});

async function activeHost(entry = sampleModule()) {
  const reg = registerModules([entry]);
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
  assert.deepEqual(await none.send("axis.files/1", "list", {}, new AbortController().signal, "axis.sample"), { ok: false, code: "unavailable" }, "no client: unavailable");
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
