// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's messages the tests name often, and the runner for a set of fixture files (each its own file in
// the files module's src/, one Program per set).
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkModuleTyped } from "../../scripts/lint/module-typed.mjs";

export const REPO = fileURLToPath(new URL("../../", import.meta.url));
export const SRC = join(REPO, "packages/module-files/src");
export const AT = "packages/module-files/src/";

const EXACT = 'ModuleContext or Pick<ModuleContext, "daemon">';
export const OTHER = `a value whose type holds the daemon other than as ${EXACT}`;
export const PARAM = `a parameter whose type holds the daemon other than as ${EXACT}`;
export const ARG = `an argument that is not a ${EXACT} parameter of the module's own function`;
export const VAR = "a variable, field or accessor whose type holds the daemon";
export const TYPE = "a type, interface, class or type parameter in the module that holds the daemon";
export const RET = "a function that returns a value holding the daemon";
export const DAEMON = "the daemon used other than as <x>.daemon.request(<literal>, <literal>, ...)";
export const MEMBER = "a member of a holder read other than as x.daemon.request or an SDK method call";
export const ELEMENT = "an array element (only a React hook's dependency, by name)";
export const PROP = "a property that is not a ModuleContext prop of the module's own component";
export const BINDING = "a destructured binding that holds the daemon";
export const CAST = "a cast from unknown, any, object or {} to a type with a function or a request or daemon member";
export const AMBIENT = "an ambient declaration, namespace or import/export alias in a module's source";
export const PLACE = "a value that holds the daemon in a place the rule does not allow";

/** The violations of a set of files (plus `support`, which must pass), by file, without the path prefix. */
export function runSet(set, support = {}, extra = new Map()) {
  const v = checkModuleTyped(REPO, "module-files", new Map([...Object.entries({ ...set, ...support }).map(([k, t]) => [join(SRC, k), t]), ...extra]));
  const mine = (x) => Object.keys(set).some((k) => x.startsWith(`${AT}${k}:`));
  assert.deepEqual(v.filter((x) => !mine(x)), [], "only the set's own files are refused");
  return Object.fromEntries(Object.keys(set).map((k) => [k, v.filter((x) => x.startsWith(`${AT}${k}:`)).map((x) => x.slice(AT.length + k.length + 1))]));
}

/** Every file of a set with no violation. */
export const none = (set) => Object.fromEntries(Object.keys(set).map((k) => [k, []]));
