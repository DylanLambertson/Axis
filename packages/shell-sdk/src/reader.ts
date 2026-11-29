// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The manifest reader (shell-modules.md sections 2 and 3): one read of an untrusted manifest into a fresh, deeply frozen
// snapshot, or a closed code. Closed keys at every position, every limit at its boundary, cross references checked (a nav
// item's route without `workspace`, a tab's route with it), suffixes unique per kind and one handler per intent
// (`manifest_shape`). Nothing from
// the input appears in a result other than the snapshot.

import { CORE_ONLY_CONTRACTS, CORE_ONLY_TOPICS, EVENT_TOPICS, MODULE_CONTRACTS, SERVICE_ONLY_METHODS } from "./contracts.js";
import { COMMAND_SUFFIX, MODULE_ID, SUFFIX, type ModuleCode } from "./ids.js";
import { INTENT_NAMES, LIMITS, NAV_ICONS, type ModuleManifest } from "./manifest.js";
import { SAFE_TEXT, deepFreeze, nested, newWalk, readArray, readObject, readOnce, refuse, type Walk } from "./snapshot.js";

const VERSION = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const CHORD = /^[A-Za-z0-9+]{1,32}$/;

function str(value: unknown, max: number = LIMITS.string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max || !SAFE_TEXT.test(value)) refuse("manifest_shape");
  return value;
}
const title = (value: unknown): string => str(value, LIMITS.title);
function suffix(value: unknown): string {
  if (typeof value !== "string" || !SUFFIX.test(value)) refuse("manifest_shape");
  return value;
}
function order(value: unknown): number {
  if (value === undefined) return 50;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 100) refuse("manifest_shape");
  return value;
}
function oneOf<T extends string>(value: unknown, set: readonly T[]): T {
  if (typeof value !== "string" || !(set as readonly string[]).includes(value)) refuse("manifest_shape");
  return value as T;
}
/** Suffixes are unique per kind within a manifest (section 2.1: `manifest_shape`; ids are namespaced by the module id, so
 * they cannot collide with the core's or another module's). */
function unique(ids: readonly string[]): void {
  if (new Set(ids).size !== ids.length) refuse("manifest_shape");
}

/** A list of `cap` items at most, each read by `item` one level deeper. */
function list<T>(value: unknown, cap: number, walk: Walk, item: (v: unknown) => T): T[] {
  return nested(walk, () => readArray(value, cap, walk).map((v) => nested(walk, () => item(v))));
}

function readRequires(value: unknown, walk: Walk): ModuleManifest["requires"] {
  const r = readObject(value, ["contracts", "topics", "services"], ["contracts"], walk);
  const contracts: Record<string, readonly string[]> = {};
  nested(walk, () => {
    const c = readObject(r.contracts, Object.keys(MODULE_CONTRACTS), [], walk, "contract_unknown", LIMITS.contracts);
    const names = Object.keys(c);
    for (const name of names) {
      if (CORE_ONLY_CONTRACTS.includes(name)) refuse("contract_not_allowed");
      const methods = list(c[name], LIMITS.methods, walk, (m) => {
        if (typeof m !== "string" || !MODULE_CONTRACTS[name]!.includes(m)) refuse("contract_unknown");
        if ((SERVICE_ONLY_METHODS[name] ?? []).includes(m)) refuse("contract_not_allowed");
        return m;
      });
      if (new Set(methods).size !== methods.length) refuse("manifest_shape");
      contracts[name] = methods;
    }
  });
  const out: { contracts: Record<string, readonly string[]>; topics?: readonly string[]; services?: readonly "terminal-sessions"[] } = { contracts };
  if (Object.hasOwn(r, "topics")) {
    const topics = list(r.topics, LIMITS.topics, walk, (t) => {
      if (typeof t === "string" && CORE_ONLY_TOPICS.includes(t)) refuse("topic_not_allowed");
      return oneOf(t, EVENT_TOPICS);
    });
    if (new Set(topics).size !== topics.length) refuse("manifest_shape");
    out.topics = topics;
  }
  if (Object.hasOwn(r, "services")) {
    const services = list(r.services, 1, walk, (s) => oneOf(s, ["terminal-sessions"] as const));
    if (new Set(services).size !== services.length) refuse("manifest_shape");
    out.services = services;
  }
  return out;
}

function readContributes(value: unknown, walk: Walk): ModuleManifest["contributes"] {
  const c = readObject(value, ["navItems", "routes", "workspaceTabs", "projectHomeSections", "commands", "settings", "intents"], [], walk);
  const out: Record<string, unknown> = {};
  const routes = Object.hasOwn(c, "routes")
    ? list(c.routes, LIMITS.routes, walk, (v) => {
        const r = readObject(v, ["id", "title", "workspace"], ["id", "title"], walk);
        if (Object.hasOwn(r, "workspace") && typeof r.workspace !== "boolean") refuse("manifest_shape");
        return { id: suffix(r.id), title: title(r.title), ...(r.workspace === true ? { workspace: true } : {}) };
      })
    : [];
  unique(routes.map((r) => r.id));
  if (routes.length > 0) out.routes = routes;
  const route = (id: unknown, workspace: boolean): string => {
    const s = suffix(id);
    const r = routes.find((x) => x.id === s);
    if (r === undefined || (r.workspace === true) !== workspace) refuse("manifest_shape");
    return s;
  };
  const kinds: [string, number, (r: Readonly<Record<string, unknown>>) => Record<string, unknown>, readonly string[], readonly string[]][] = [
    ["navItems", LIMITS.navItems, (r) => ({ id: suffix(r.id), title: title(r.title), icon: oneOf(r.icon, NAV_ICONS), route: route(r.route, false), order: order(r.order) }), ["id", "title", "icon", "route", "order"], ["id", "title", "icon", "route"]],
    ["workspaceTabs", LIMITS.workspaceTabs, (r) => ({ id: suffix(r.id), title: title(r.title), route: route(r.route, true), order: order(r.order) }), ["id", "title", "route", "order"], ["id", "title", "route"]],
    ["projectHomeSections", LIMITS.projectHomeSections, (r) => ({ id: suffix(r.id), title: title(r.title), order: order(r.order) }), ["id", "title", "order"], ["id", "title"]],
    ["commands", LIMITS.commands, (r) => {
      if (Object.hasOwn(r, "chord") && (typeof r.chord !== "string" || !CHORD.test(r.chord))) refuse("manifest_shape");
      if (typeof r.id !== "string" || !COMMAND_SUFFIX.test(r.id)) refuse("manifest_shape");
      return { id: suffix(r.id), title: title(r.title), ...(Object.hasOwn(r, "chord") ? { chord: r.chord } : {}) };
    }, ["id", "title", "chord"], ["id", "title"]],
  ];
  for (const [kind, cap, read, allowed, required] of kinds) {
    if (!Object.hasOwn(c, kind)) continue;
    const items = list(c[kind], cap, walk, (v) => read(readObject(v, allowed, required, walk)));
    unique(items.map((i) => i.id as string));
    out[kind] = items;
  }
  if (Object.hasOwn(c, "settings")) {
    const settings = list(c.settings, LIMITS.settings, walk, (v) => {
      const s = readObject(v, ["id", "title", "type", "default", "values"], ["id", "title", "type", "default"], walk);
      const type = oneOf(s.type, ["boolean", "enum"] as const);
      if (type === "boolean") {
        if (typeof s.default !== "boolean" || Object.hasOwn(s, "values")) refuse("manifest_shape");
        return { id: suffix(s.id), title: title(s.title), type, default: s.default };
      }
      const values = list(s.values, LIMITS.enumValues, walk, suffix);
      if (values.length === 0 || new Set(values).size !== values.length || typeof s.default !== "string" || !values.includes(s.default)) refuse("manifest_shape");
      return { id: suffix(s.id), title: title(s.title), type, default: s.default, values };
    });
    unique(settings.map((s) => s.id));
    out.settings = settings;
  }
  if (Object.hasOwn(c, "intents")) {
    const intents = list(c.intents, LIMITS.intents, walk, (v) => {
      const h = readObject(v, ["intent", "priority"], ["intent", "priority"], walk);
      const priority = h.priority;
      if (typeof priority !== "number" || !Number.isSafeInteger(priority) || priority < 0 || priority > 100) refuse("manifest_shape");
      return { intent: oneOf(h.intent, INTENT_NAMES), priority };
    });
    unique(intents.map((i) => i.intent));
    out.intents = intents;
  }
  return out;
}

/** Reads one manifest: its frozen snapshot, or the code of the first rule it breaks. */
export function readManifest(value: unknown): { readonly ok: true; readonly manifest: ModuleManifest } | { readonly ok: false; readonly code: ModuleCode } {
  const result = readOnce(() => {
    const walk = newWalk(LIMITS.depth);
    const m = readObject(value, ["manifestVersion", "id", "version", "title", "requires", "contributes"], ["manifestVersion", "id", "version", "title", "requires", "contributes"], walk);
    if (m.manifestVersion !== 1) refuse("version_unsupported");
    if (typeof m.id !== "string" || !MODULE_ID.test(m.id)) refuse("id_invalid");
    if (typeof m.version !== "string" || !VERSION.test(m.version)) refuse("manifest_shape");
    const manifest = {
      manifestVersion: 1 as const,
      id: m.id,
      version: m.version,
      title: title(m.title),
      requires: nested(walk, () => readRequires(m.requires, walk)),
      contributes: nested(walk, () => readContributes(m.contributes, walk)),
    };
    return deepFreeze(manifest as ModuleManifest);
  });
  return result.ok ? { ok: true, manifest: result.value } : result;
}
