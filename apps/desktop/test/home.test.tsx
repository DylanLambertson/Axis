// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-8 home v0: the Home screen renders the shell-core view as text nodes only. Hostile names (markup, script URLs, bidi)
// come out escaped and cleaned, no element or attribute is built from them, every unavailable, stale and truncated part is
// said, and run rows are keyed by kind and id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { AxisDaemonApi, AxisSnapshotLoader, homeViewOf, screenStateOf, type AxisDaemonStatus } from "@axis/shell-core";
import { AxisFakeDaemonClient, DEMO_SCENARIO, HOSTILE_TEXT_SCENARIO, type AxisFakeScenario } from "@axis/shell-core/testing";
import { App } from "../renderer/App.js";
import { RouteScreen } from "../renderer/frame/Screens.js";
import { HomeScreen } from "../renderer/home/HomeScreen.js";

async function markup(scenario: AxisFakeScenario, setup: (fake: AxisFakeDaemonClient) => void = () => {}): Promise<string> {
  const fake = new AxisFakeDaemonClient(scenario);
  setup(fake);
  const snapshot = await new AxisSnapshotLoader(new AxisDaemonApi(fake)).load(fake.status);
  fake.dispose();
  return renderToStaticMarkup(<HomeScreen view={homeViewOf(snapshot)} />);
}

test("hostile names are text: markup escaped, no element or attribute from them, bidi controls removed", async () => {
  const html = await markup(HOSTILE_TEXT_SCENARIO);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/, "the markup is shown, escaped");
  assert.match(html, /&lt;b onclick=&quot;x\(\)&quot;&gt;Fixer&lt;\/b&gt;/);
  const tags = new Set([...html.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)/g)].map((m) => m[1]));
  assert.deepEqual([...tags].filter((t) => !["div", "p", "span", "ul", "li", "section", "h2"].includes(t!)), [], "only the elements the component writes");
  assert.doesNotMatch(html, /[‪-‮⁦-⁩]/, "no bidi control reaches the page");
  assert.match(html, /data:text\/html,&lt;script&gt;alert\(1\)&lt;\/script&gt;d{40}/, "a data URL holding a script is plain text");
  // Every attribute value in the home is one the component wrote: classes, aria labels, generated ids.
  for (const [, name, value] of html.matchAll(/ ([a-z-]+)="([^"]*)"/g)) {
    assert.ok(["class", "aria-label", "aria-labelledby", "aria-hidden", "id", "role", "tabindex"].includes(name!), `attribute ${name}`);
    if (name === "tabindex") assert.equal(value, "-1", "the project heading takes focus after a project action, never a tab stop");
    assert.doesNotMatch(value!, /billing|Fixer|data:text/, `attribute ${name} carries no daemon text`);
  }
});

test("zero-width, newline, control and very long names are cleaned and kept as one text node each", async () => {
  const odd: AxisFakeScenario = {
    ...DEMO_SCENARIO,
    "axis.projects/1 list": { projects: [
      { id: "proj-billing", name: "bill\u200bing\nservice\u0007", trusted: true },
      { id: "proj-docs", name: "w".repeat(80), trusted: false },
    ] },
  };
  const html = await markup(odd);
  assert.doesNotMatch(html, /[\u200b\u0007\n]/, "no zero-width, control or newline character reaches the page");
  assert.match(html, />w{80}</, "a very long word is one text node (the stylesheet wraps it anywhere)");
});

test("the production entry has no daemon client: the home route shows the disconnected state, never a home", () => {
  const html = renderToStaticMarkup(<App initialHash="#/home" isMac={false} />);
  assert.match(html, /not connected/i);
  assert.doesNotMatch(html, /axis-home/, "no home without a client");
  const main = readFileSync(fileURLToPath(new URL("../../../renderer/main.tsx", import.meta.url)), "utf8");
  assert.doesNotMatch(main, /client=|@axis\/shell-core\/testing/, "main.tsx passes no client and never imports the fake");
});

test("only the development entry imports the fake daemon: no other renderer source names @axis/shell-core/testing", () => {
  const root = fileURLToPath(new URL("../../../renderer/", import.meta.url));
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));
  const files = walk(root);
  assert.ok(files.length > 10, "the walk found the renderer");
  const importers = files.filter((f) => /@axis\/shell-core\/testing/.test(readFileSync(f, "utf8"))).map((f) => relative(root, f));
  assert.deepEqual(importers, ["dev-main.tsx"]);
});

test("the demo: projects, the local checkout first, runs and workers; nothing unavailable", async () => {
  const html = await markup(DEMO_SCENARIO);
  assert.ok(html.indexOf("Local checkout") < html.indexOf("fix/proration-rounding"), "the local checkout first");
  for (const text of ["billing-service", "Trusted to run", "Untrusted: read only", "Quiet: may be waiting for input", "Failed", "1 failed run", "1 quiet CLI run", "Fixer", "Terminal helper", "1 approval waiting", "2 modified, 1 untracked"]) {
    assert.ok(html.includes(text), text);
  }
  assert.doesNotMatch(html, /could not be read|out of date/);
  assert.match(html, /<span class="axis-tag">Trusted to run<\/span>/, "the trusted cue");
  assert.match(html, /<span class="axis-tag axis-tag--warn">Untrusted: read only<\/span>/, "the untrusted cue is the warning tag");
});

test("the home shows only in a usable screen state, even with a snapshot in hand", async () => {
  const fake = new AxisFakeDaemonClient(DEMO_SCENARIO);
  const snapshot = await new AxisSnapshotLoader(new AxisDaemonApi(fake)).load({ kind: "ready" });
  fake.dispose();
  const statuses: [AxisDaemonStatus, boolean][] = [[{ kind: "down" }, false], [{ kind: "connecting" }, false], [{ kind: "failed", reason: "crash_loop" } as AxisDaemonStatus, false], [{ kind: "ready" }, true], [{ kind: "degraded" }, true]];
  for (const [status, shown] of statuses) {
    const html = renderToStaticMarkup(<RouteScreen route="home" screen={screenStateOf({ status, snapshot, secureStorage: "unknown" })} snapshot={snapshot} />);
    assert.equal(html.includes("axis-home"), shown, status.kind);
  }
});

test("with a client, the App follows the client's status and shows no home before a usable read", () => {
  const activity: [AxisDaemonStatus, RegExp][] = [[{ kind: "down" }, /Not connected/], [{ kind: "connecting" }, /Connecting/], [{ kind: "failed", reason: "crash_loop" } as AxisDaemonStatus, /Service stopped/], [{ kind: "ready" }, /Connecting/]];
  for (const [status, text] of activity) {
    const fake = new AxisFakeDaemonClient(DEMO_SCENARIO);
    fake.setStatus(status);
    const html = renderToStaticMarkup(<App initialHash="#/home" isMac={false} client={fake} status={{ kind: "ready" }} />);
    fake.dispose();
    assert.match(html, text, status.kind);
    assert.doesNotMatch(html, /axis-home/, `${status.kind}: no home before the first read`);
    if (status.kind !== "ready") assert.doesNotMatch(html, /Connected</, `${status.kind}: the client's status, not the status prop`);
  }
});

test("unavailable parts, a stale home and more projects than shown are each said", async () => {
  const unavailable = await markup(DEMO_SCENARIO, (fake) => {
    fake.setFailure("axis.attention/1 summary", "E_TIMEOUT");
    fake.setFailure("axis.agents/1 list", "E_TIMEOUT");
    fake.setFailure("axis.runs/1 list", "E_TIMEOUT");
    fake.setFailure("axis.approvals/1 pending", "E_TIMEOUT");
  });
  const said = (re: RegExp) => unavailable.match(re)?.length ?? 0;
  assert.equal(said(/Approvals waiting could not be read from the service\./g), 1);
  assert.equal(said(/Composer runs could not be read from the service: the workspaces below show their CLI runs only\./g), 1, "missing composer runs are said, not silently dropped");
  assert.equal(said(/What needs you in this project could not be read from the service\./g), 2, "attention of both projects");
  assert.equal(said(/This project&#x27;s workers could not be read from the service\./g), 2, "workers of both projects");
  const fake = new AxisFakeDaemonClient(DEMO_SCENARIO);
  const loader = new AxisSnapshotLoader(new AxisDaemonApi(fake));
  await loader.load(fake.status);
  fake.setFailure("axis.projects/1 list", "E_TIMEOUT");
  const stale = renderToStaticMarkup(<HomeScreen view={homeViewOf(await loader.load(fake.status))} />);
  fake.dispose();
  assert.match(stale, /role="status"[^>]*>.*may be out of date/s, "the stale notice, announced");
  assert.ok(stale.indexOf("may be out of date") < stale.indexOf("billing-service"), "said before the rows");
  const many: AxisFakeScenario = { ...DEMO_SCENARIO, "axis.projects/1 list": { projects: Array.from({ length: 51 }, (_, i) => ({ id: `p${i}`, name: `repo-${i}`, trusted: false })) } };
  assert.match(await markup(many), /more are registered/);
});

test("run rows are keyed by kind and id: the screen keys a run by the model's <kind>:<runId> key, never by its id alone", () => {
  // Server rendering does not check keys, so the screen's source is pinned; the model's keys are tested in shell-core.
  const source = readFileSync(fileURLToPath(new URL("../../../renderer/home/HomeScreen.tsx", import.meta.url)), "utf8");
  assert.match(source, /workspace\.runs\.map\(\(run\) => \(\s*<li key=\{run\.key\}/);
  assert.doesNotMatch(source, /key=\{run\.runId\}/);
});

test("a CLI and a composer run with one id both render, each with its own status", async () => {
  const shared: AxisFakeScenario = {
    ...DEMO_SCENARIO,
    "axis.runs/1 list": { runs: [{ runId: "run-cli-1", workspaceId: "ws-proration", mode: "agent", providerId: null, modelId: null, state: "RUNNING", reason: null, createdAt: "2026-11-28T09:00:00.000Z", startedAt: "2026-11-28T09:00:00.000Z", endedAt: null, live: true, awaitingApproval: true, usage: null }] },
  };
  const html = await markup(shared);
  const workspace = html.slice(html.indexOf("fix-proration-rounding"), html.indexOf("feat-webhook-retries"));
  assert.equal(workspace.match(/class="axis-home__run"/g)?.length, 2, "two rows for one shared id");
  assert.match(workspace, /CLI<\/span><span>Quiet: may be waiting for input/);
  assert.match(workspace, /Composer<\/span><span>Waiting for your approval/);
});
