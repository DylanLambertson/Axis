// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The development entry (OS-8): the same frame as main.tsx, on the fake daemon of `@axis/shell-core/testing` with a scenario
// chosen by `?scenario=` (demo, empty, capped, hostile, unavailable, stale, nofiles, slow, busy). It is bundled on its own into dist/dev-app
// (scripts/bundle.mjs --dev) and never into the production renderer (pinned by test/bundle.test.mjs). A banner on every
// screen says the data is sample data.
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { AxisOwnProjectClient } from "@axis/shell-core";
import { AXIS_FAKE_CONTRACTS_WITHOUT_FILES, AXIS_FAKE_SCENARIOS, AxisFakeDaemonClient, AxisFakeProjectBridge, type IAxisFakeOptions } from "@axis/shell-core/testing";
import { CommandRegistry, cssVariables, windowTitle, type ThemeKind } from "@axis/ui";
import { App } from "./App.js";
import { installKeyboard, platformOf } from "./frame/keyboard.js";

/** A scenario and what to do to its fake after it starts (failures that make sections unavailable or the home stale). */
const SETUPS: Readonly<Record<string, { readonly scenario: string; readonly options?: IAxisFakeOptions; readonly setup?: (fake: AxisFakeDaemonClient) => void }>> = {
  demo: { scenario: "demo" },
  empty: { scenario: "empty" },
  capped: { scenario: "capped" },
  hostile: { scenario: "hostile" },
  unavailable: {
    scenario: "demo",
    setup: (fake) => {
      fake.setFailure("axis.attention/1 summary", "E_TIMEOUT");
      fake.setFailure("axis.agents/1 list", "E_UNAVAILABLE");
      fake.setFailure("axis.runs/1 list", "E_INTERNAL");
    },
  },
  // The first read works; every later one fails, so the home keeps its rows and says they may be out of date.
  stale: { scenario: "demo", setup: (fake) => setTimeout(() => fake.setFailure("axis.projects/1 list", "E_TIMEOUT"), 500) },
  // The welcome does not offer axis.files (the service off Linux): the files module says files are not available here.
  nofiles: { scenario: "demo", options: { contracts: AXIS_FAKE_CONTRACTS_WITHOUT_FILES } },
  // Every reply waits 1.5 s, so a fifth call in flight meets the core's cap: the files module says it is busy.
  slow: { scenario: "demo", options: { latencyMs: 1500 } },
  // A file read the daemon answers at its own limit (E_BACKPRESSURE): the files module's closed Busy sentence.
  busy: { scenario: "demo", setup: (fake) => fake.setFailure("axis.files/1 read", "E_BACKPRESSURE") },
};

function applyTokens(theme: ThemeKind): void {
  const root = document.documentElement;
  for (const [name, value] of cssVariables(theme)) root.style.setProperty(name, value);
  root.dataset.theme = theme;
}

const dark = window.matchMedia("(prefers-color-scheme: dark)");
applyTokens(dark.matches ? "dark" : "light");
dark.addEventListener("change", (e) => applyTokens(e.matches ? "dark" : "light"));
document.title = windowTitle();
const platform = platformOf(navigator);
const commands = new CommandRegistry(platform);
installKeyboard(window, commands, platform);

const asked = new URLSearchParams(window.location.search).get("scenario") ?? "demo";
const name = Object.hasOwn(SETUPS, asked) ? asked : "demo";
const chosen = SETUPS[name]!;
const fake = new AxisFakeDaemonClient(AXIS_FAKE_SCENARIOS[chosen.scenario]!, chosen.options);
chosen.setup?.(fake);
// Project actions answered by a fake main (sample outcomes): the screens can be clicked; nothing is added or trusted.
const projects = new AxisOwnProjectClient(new AxisFakeProjectBridge(), (n) => crypto.getRandomValues(new Uint8Array(n)));
const banner = { severity: "info" as const, text: `Sample data from the development scenario "${name}". Nothing here is real.` };

function Root() {
  useEffect(() => {
    document.documentElement.dataset.axisShell = "mounted";
  }, []);
  return <App initialHash={window.location.hash} isMac={platform === "mac"} commands={commands} client={fake} banner={banner} projects={projects} />;
}

const root = document.getElementById("root");
if (root === null) throw new Error("the page has no #root element");
createRoot(root).render(<Root />);
