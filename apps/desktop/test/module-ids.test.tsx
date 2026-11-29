// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-7: the core's reserved module ids cover the frame (shell-modules.md section 3). Every command the frame registers
// sits in a reserved namespace, every route has its `axis.<route>` reserved, and a new registration site fails here until
// it is listed, so a module id can never shadow a core command or route.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { CORE_IDS } from "@axis/shell-sdk";
import { CommandRegistry } from "@axis/ui";
import { PALETTE_COMMAND } from "../renderer/App.js";
import { installKeyboard } from "../renderer/frame/keyboard.js";
import { NAV_ROUTES, ROUTES } from "../renderer/frame/routes.js";

const RENDERER = new URL("../../../renderer/", import.meta.url);
const namespace = (id: string) => id.split(".").slice(0, 2).join(".");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : /\.tsx?$/.test(name) ? [path] : [];
  });
}

test("every command the frame registers is in a reserved namespace", () => {
  const registry = new CommandRegistry("other");
  const fakeWindow = { addEventListener() {}, removeEventListener() {}, document: {}, navigator: { platform: "" } } as unknown as Window;
  const remove = installKeyboard(fakeWindow, registry, "other");
  const ids = [...registry.list().map((c) => c.id), PALETTE_COMMAND, ...NAV_ROUTES.map((r) => `axis.go.${r.id}`)];
  remove();
  assert.ok(ids.length >= 7);
  for (const id of ids) assert.ok(CORE_IDS.includes(namespace(id)), id);
});

test("the registration sites are exactly the ones above (a new one must be added to this test)", () => {
  const sites = sources(RENDERER.pathname).flatMap((file) => {
    const text = readFileSync(file, "utf8");
    return [...text.matchAll(/registry\.register\(\{ id: ([^,]+),/g)].map((m) => `${file.slice(RENDERER.pathname.length)} ${m[1]}`);
  });
  assert.deepEqual(sites.sort(), ['App.tsx PALETTE_COMMAND', 'App.tsx `axis.go.${r.id}`', 'frame/keyboard.ts "axis.region.next"', 'frame/keyboard.ts "axis.region.previous"']);
  // The one other site is the module host's port: it registers a module's command under `<moduleId>.<suffix>`, and every
  // module id is outside CORE_IDS (registry refusal), so no module command can take a core namespace.
  assert.match(readFileSync(join(RENDERER.pathname, "modules", "useModules.ts"), "utf8"), /commands\.register\(\{ id, title,/);
  const any = sources(RENDERER.pathname).reduce((n, file) => n + (readFileSync(file, "utf8").match(/\.register\(/g)?.length ?? 0), 0);
  assert.equal(any, 5, "no other register call");
});

test("every frame route has its axis.<route> id reserved", () => {
  assert.ok(ROUTES.size >= NAV_ROUTES.length + 1, "the frame's route set, the nav routes and the gallery");
  for (const route of ROUTES) assert.ok(CORE_IDS.includes(`axis.${route}`), route);
});
