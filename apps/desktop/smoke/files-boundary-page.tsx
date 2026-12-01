// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A smoke-only page (OS-14a), built by files.test.mjs with the product's renderer options: the real frame and module host
// on the fake daemon, with the app's module table and three fixture modules: one whose route component really throws, one
// that takes 1.2 s to activate, and one whose activation fails after 1.2 s. It shows that a throwing component is the
// failure sentence inside the frame (the frame and the other modules keep working), and that a module page follows the
// host: loading while the module starts, then its view, or the failure sentence, with no reload. Never in a product bundle.
import { createRoot } from "react-dom/client";
import type { ModuleContext, ModuleEntry } from "@axis/shell-sdk";
import { DEMO_SCENARIO, AxisFakeDaemonClient } from "@axis/shell-core/testing";
import { cssVariables } from "@axis/ui";
import { App } from "../renderer/App.js";
import { FIRST_PARTY_MODULES } from "../renderer/modules/firstParty.js";
import { MODULES } from "../renderer/modules.js";

const manifest = (name: string) => ({
  manifestVersion: 1,
  id: `axis.${name}`,
  version: "0.1.0",
  title: name,
  requires: { contracts: { "axis.files/1": ["list"] } },
  contributes: { routes: [{ id: "view", title: `${name} view` }], navItems: [{ id: "view", title: `Fixture ${name}`, icon: "files", route: "view" }] },
});
const later = <T,>(ms: number, f: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => { try { resolve(f()); } catch (e) { reject(e); } }, ms));

const FIXTURES: ModuleEntry[] = [
  {
    manifest: manifest("boom"),
    load: async () => ({
      activate: (ctx: ModuleContext) =>
        ctx.bind.route("view", () => {
          throw new Error("<b>the component threw</b>");
        }),
    }),
  },
  { manifest: manifest("slow"), load: () => later(1200, () => ({ activate: (ctx: ModuleContext) => ctx.bind.route("view", () => <p className="slow-view">Slow module view</p>) })) },
  { manifest: manifest("late"), load: () => later(1200, () => ({ activate: () => { throw new Error("late failure"); } })) },
];

const theme = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
for (const [name, value] of cssVariables(theme)) document.documentElement.style.setProperty(name, value);
document.documentElement.dataset.theme = theme;
const fake = new AxisFakeDaemonClient(DEMO_SCENARIO);
createRoot(document.getElementById("root")!).render(<App initialHash={window.location.hash} isMac={false} client={fake} modules={[...MODULES, ...FIXTURES]} firstParty={new Set([...FIRST_PARTY_MODULES, ...FIXTURES.map((f) => (f.manifest as { readonly id: string }).id)])} />);
document.documentElement.dataset.axisShell = "mounted";
