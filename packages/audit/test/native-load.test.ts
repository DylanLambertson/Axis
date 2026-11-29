// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The run-time fence of src/db.ts: once @axis/audit is loaded, no database in the process can load a native library, by
// any route a static check cannot see (the class reached through an instance, Reflect.construct, the prototype's
// descriptors, a polluted Object.prototype). Pins Node's behaviour: re-run on every Node upgrade.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/index.js";

const disabled = /native extension loading is disabled/;
// The names are built at run time on purpose: that is the route a static check cannot see, and the fence must close.
const LOAD = "load" + "Extension";
const ENABLE = "enable" + "LoadExtension";
const ALLOW = "allow" + "Extension";
type Loader = Record<string, (...a: unknown[]) => unknown>;
const call = (db: unknown, name: string, ...a: unknown[]): unknown => (db as Loader)[name]?.(...a);

test("a database opened through @axis/audit refuses native loading", () => {
  const db = openDatabase(":memory:");
  assert.throws(() => call(db, LOAD, "/nonexistent/axis-probe.so"), disabled);
  assert.throws(() => call(db, ENABLE, true), disabled);
});

test("the class reached through an instance, opened WITH allowExtension, still refuses: the stubs are on its prototype", () => {
  const db = openDatabase(":memory:");
  const C = (db as unknown as Record<string, new (p: string, o: object) => unknown>)["con" + "structor"] as new (p: string, o: object) => unknown;
  const opened = new C(":memory:", { [ALLOW]: true });
  assert.throws(() => call(opened, LOAD, "/nonexistent/axis-probe.so"), disabled);
  const viaReflect = Reflect.construct(C, [":memory:", { [ALLOW]: true }]);
  assert.throws(() => call(viaReflect, LOAD, "/nonexistent/axis-probe.so"), disabled);
  const proto = Object.getPrototypeOf(db) as object;
  const fromDescriptor = (Object.getOwnPropertyDescriptor(proto, LOAD) as PropertyDescriptor).value as (p: string) => void;
  assert.throws(() => fromDescriptor.call(opened, "/nonexistent/axis-probe.so"), disabled);
  const all = Object.getOwnPropertyDescriptors(proto) as Record<string, PropertyDescriptor>;
  assert.equal(all[LOAD]?.value, fromDescriptor, "every descriptor route gives the same stub");
});

// Assignment to an instance is refused (the inherited property is non-writable). `Object.defineProperty` on one instance
// can still shadow the stub with an own property, harmlessly: the shadow can only be a function the caller already holds,
// and the originals were replaced before any module but audit/db.ts could reach them.
test("the stubs cannot be redefined or assigned, on the prototype or by assignment on an instance", () => {
  const db = openDatabase(":memory:") as unknown as Record<string, unknown>;
  const proto = Object.getPrototypeOf(db) as Record<string, unknown>;
  for (const name of [LOAD, ENABLE]) {
    assert.throws(() => Object.defineProperty(proto, name, { value: () => undefined }), TypeError, name);
    assert.throws(() => void (proto[name] = () => undefined), TypeError, name);
    assert.throws(() => void (db[name] = () => undefined), TypeError, `${name} on an instance`);
  }
});

test("on a polluted Object.prototype, a database opened through @axis/audit still refuses native loading", () => {
  const polluted = Object.prototype as Record<string, unknown>;
  polluted[ALLOW] = true;
  try {
    const db = openDatabase(":memory:");
    assert.throws(() => call(db, LOAD, "/nonexistent/axis-probe.so"), disabled);
  } finally {
    delete polluted[ALLOW];
  }
});
