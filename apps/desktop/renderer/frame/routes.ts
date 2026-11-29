// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The frame's router (OS-6): a closed set of routes in the URL hash, so a reload or a shortcut lands on the same page
// and nothing outside this table can be navigated to. The navigation rail lists the destinations in `NAV_ROUTES`;
// `states` is the design-review gallery and is reached by its hash only. Module routes (OS-14a) are the one opening: a
// hash `#/m/<name>/<suffix>` (and `/<workspaceId>` for a workspace route) names a route only when the registry has that
// module route; anything else is still home.

import { AXIS_ID_PATTERN } from "@axis/shell-core";

export const NAV_ROUTES = [
  { id: "home", label: "Home", icon: "⌂" },
  { id: "workspaces", label: "Workspaces", icon: "▦" },
  { id: "agents", label: "Agents", icon: "◎" },
  { id: "tasks", label: "Tasks", icon: "☑" },
] as const;

export type NavRouteId = (typeof NAV_ROUTES)[number]["id"];
/** A module route: `m/<name>/<suffix>`, or `m/<name>/<suffix>/<workspaceId>` for a workspace route. */
export type ModuleRouteId = `m/${string}`;
export type RouteId = NavRouteId | "states" | ModuleRouteId;

/** The module routes the registry has, by `m/<name>/<suffix>` (from `moduleRouteTable`). */
export type ModuleRouteTable = ReadonlyMap<string, { readonly moduleId: string; readonly suffix: string; readonly title: string; readonly workspace: boolean }>;
const NO_MODULE_ROUTES: ModuleRouteTable = new Map();
const SEGMENT = /^[a-z][a-z0-9-]{0,30}$/;
/** Longer than any route the table can hold: `m/` + 31 + `/` + 31 + `/` + 64. */
const MAX_MODULE_ROUTE = 140;

/** A module route's parts, or undefined when `route` is not one the table has. */
export function moduleRouteOf(route: string, table: ModuleRouteTable): { readonly moduleId: string; readonly suffix: string; readonly title: string; readonly workspaceId?: string } | undefined {
  if (!route.startsWith("m/") || route.length > MAX_MODULE_ROUTE) return undefined;
  const parts = route.split("/");
  if (parts.length !== 3 && parts.length !== 4) return undefined;
  const [, name, suffix, workspaceId] = parts as [string, string, string, string | undefined];
  if (!SEGMENT.test(name) || !SEGMENT.test(suffix)) return undefined;
  const entry = table.get(`m/${name}/${suffix}`);
  if (entry === undefined) return undefined;
  if (entry.workspace !== (workspaceId !== undefined)) return undefined;
  if (workspaceId !== undefined && !AXIS_ID_PATTERN.test(workspaceId)) return undefined;
  return workspaceId === undefined ? { moduleId: entry.moduleId, suffix: entry.suffix, title: entry.title } : { moduleId: entry.moduleId, suffix: entry.suffix, title: entry.title, workspaceId };
}

/** Every route id the frame has (the module ids' reserved names cover each: apps/desktop/test/module-ids.test.tsx). */
export const ROUTES: ReadonlySet<string> = new Set<string>([...NAV_ROUTES.map((r) => r.id), "states"]);

/** The route a hash names; anything else (empty, unknown, extra segments, a query, a module route not registered) is home. */
export function routeOf(hash: string, modules: ModuleRouteTable = NO_MODULE_ROUTES): RouteId {
  const id = hash.startsWith("#/") ? hash.slice(2) : "";
  if (ROUTES.has(id)) return id as RouteId;
  return moduleRouteOf(id, modules) !== undefined ? (id as ModuleRouteId) : "home";
}

export function hashOf(route: RouteId): string {
  return `#/${route}`;
}

/** The page title spoken and shown for a route. */
export function routeTitle(route: RouteId, modules: ModuleRouteTable = NO_MODULE_ROUTES): string {
  if (route === "states") return "State gallery";
  const nav = NAV_ROUTES.find((r) => r.id === route);
  if (nav !== undefined) return nav.label;
  return moduleRouteOf(route, modules)?.title ?? "Project home";
}
