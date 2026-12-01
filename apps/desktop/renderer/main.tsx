// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Renderer entry: hands the preload its private port first (data/handoff.ts, the FIRST import, which imports nothing: it is
// evaluated before any other page code, so main's answers never travel as window messages), then applies the colour tokens for
// the OS theme, sets the title from the brand module, installs the key handling and mounts the frame. The handoff import MUST
// stay first, and the entry's static graph must add no `message` listener and import no module package (pinned:
// test/entry-handoff.test.mjs).
import { link } from "./data/handoff.js";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { CommandRegistry, cssVariables, windowTitle, type ThemeKind } from "@axis/ui";
import { App } from "./App.js";
import { preloadDaemonClient, preloadProjectClient } from "./data/bridge.js";
import { installKeyboard, platformOf } from "./frame/keyboard.js";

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
// The project actions go to main through the one bridge; each request's nonce is 16 random bytes.
const projects = preloadProjectClient(link);
// The daemon connection (OS-3.2b): the reconnecting client over the port main brokers; the app hands it to its screens and
// to the module host.
const client = preloadDaemonClient(link);

/** Marks the page once React has committed the frame (the smoke test waits for it). */
function Root() {
  useEffect(() => {
    document.documentElement.dataset.axisShell = "mounted";
  }, []);
  return <App initialHash={window.location.hash} isMac={platform === "mac"} commands={commands} projects={projects} {...(client === undefined ? {} : { client })} />;
}

const root = document.getElementById("root");
if (root === null) throw new Error("the page has no #root element");
createRoot(root).render(<Root />);
