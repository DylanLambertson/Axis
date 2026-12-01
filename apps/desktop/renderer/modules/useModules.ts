// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The modules in the window (OS-14a; shell-modules.md sections 4 to 9): the module table read once into a registration, the
// module host with the core's ports, the module routes the router may name, and the rail items. A module reaches the
// daemon only through the core's table (@axis/shell-core createModuleSend), intersected with its own manifest's pairs.

import { useEffect, useMemo } from "react";
import { cleanDisplayText, createModuleSend, createModulesBudget, type IAxisDaemonClient } from "@axis/shell-core";
import { ModuleHost, registerModules, type HostPorts, type ModuleEntry, type NavIcon, type Registration, type SendResult } from "@axis/shell-sdk";
import type { CommandRegistry } from "@axis/ui";
import type { ModuleRouteId, ModuleRouteTable } from "../frame/routes.js";
import { FIRST_PARTY_MODULES } from "./firstParty.js";

/** A module's switch (`modules.<id>.enabled`): on for every module until the settings store (OS-4) holds it. */
export const moduleEnabled = (_moduleId: string): boolean => true;

/** The rail's glyph for each closed nav icon. */
export const NAV_GLYPHS: Readonly<Record<NavIcon, string>> = Object.freeze({ files: "▤", changes: "±", terminal: "›", diff: "≠", code: "{}", generic: "◇" });

export interface IModuleNavItem {
  readonly id: ModuleRouteId;
  readonly label: string;
  readonly icon: string;
}

/** A manifest title, cleaned again for display (the reader already refused control and format characters). */
const titleOf = (title: string): string => cleanDisplayText(title, 48);

/** The module routes of a registration, by `m/<name>/<suffix>`. */
export function moduleRouteTable(registration: Registration): ModuleRouteTable {
  const table = new Map<string, { readonly moduleId: string; readonly suffix: string; readonly title: string; readonly workspace: boolean }>();
  for (const { manifest } of registration.modules) {
    const name = manifest.id.slice("axis.".length);
    for (const r of manifest.contributes.routes ?? []) table.set(`m/${name}/${r.id}`, Object.freeze({ moduleId: manifest.id, suffix: r.id, title: titleOf(r.title), workspace: r.workspace === true }));
  }
  return table;
}

/** The rail items of a registration, in manifest order then by `order`. */
export function moduleNavItems(registration: Registration): readonly IModuleNavItem[] {
  return registration.modules
    .flatMap(({ manifest }) => (manifest.contributes.navItems ?? []).map((n) => ({ order: n.order ?? 50, item: Object.freeze({ id: `m/${manifest.id.slice("axis.".length)}/${n.route}` as ModuleRouteId, label: titleOf(n.title), icon: NAV_GLYPHS[n.icon] }) })))
    .sort((a, b) => a.order - b.order)
    .map((x) => x.item);
}

/**
 * The core's ports for the host: the daemon through the core's table, commands in the window's registry, the hash, and the
 * switch. `now`: the budgets' clock (a monotonic one by default; a test passes its own, so a loaded machine changes nothing).
 */
export function modulePorts(registration: Registration, client: IAxisDaemonClient | undefined, commands: CommandRegistry, navigate: (path: string) => void, report: (code: string, index: number) => void, now?: () => number): HostPorts {
  // One message budget all of this window's modules share, besides each module's own (axisRateBudget.ts).
  const shared = createModulesBudget(now);
  const sends = new Map(
    registration.modules.map(({ manifest }) => [
      manifest.id,
      client === undefined ? undefined : createModuleSend(client, new Set(Object.entries(manifest.requires.contracts).flatMap(([c, methods]) => methods.map((m) => `${c} ${m}`))), { shared, ...(now === undefined ? {} : { now }) }),
    ]),
  );
  return {
    send: (contract, method, params, signal, moduleId): Promise<SendResult> => {
      const send = sends.get(moduleId);
      return send === undefined ? Promise.resolve({ ok: false, code: "unavailable" }) : send(contract, method, params, signal); // no client: not connected
    },
    registerCommand: (id, title, chord, run) => {
      const remove = commands.register({ id, title, ...(chord === undefined ? {} : { chord }), run });
      return { dispose: remove };
    },
    navigate,
    enabled: moduleEnabled,
    report: (d) => report(d.code, d.index),
    ui: Object.freeze({}),
  };
}

export interface IModules {
  readonly registration: Registration;
  readonly host: ModuleHost;
  readonly routes: ModuleRouteTable;
  readonly navItems: readonly IModuleNavItem[];
}

/**
 * The window's modules: one registration of the table (first-party ids only: `firstParty`, which only tests and the
 * dev-only smoke pages widen), and one host per daemon client (disposed when it changes).
 */
export function useModules(entries: readonly ModuleEntry[], client: IAxisDaemonClient | undefined, commands: CommandRegistry, navigate: (path: string) => void, firstParty: ReadonlySet<string> = FIRST_PARTY_MODULES): IModules {
  const registration = useMemo(() => registerModules(entries, firstParty), [entries, firstParty]);
  const routes = useMemo(() => moduleRouteTable(registration), [registration]);
  const navItems = useMemo(() => moduleNavItems(registration), [registration]);
  const host = useMemo(
    // A diagnostic is a closed code and the module's table index only.
    () => new ModuleHost(registration.modules, modulePorts(registration, client, commands, navigate, (code, index) => console.warn(`module ${index}: ${code}`))),
    // `navigate` is stable for the window (App passes a function of the hash only).
    [registration, client, commands],
  );
  // A replaced host (another client) is disposed. Under React StrictMode's double effect this would switch every module off
  // for good in development; the app does not use StrictMode, and turning it on needs this revisited.
  useEffect(() => () => host.dispose(), [host]);
  return { registration, host, routes, navItems };
}
