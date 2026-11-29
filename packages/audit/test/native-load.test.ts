// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The run-time fence of src/db.ts: once @axis/audit is loaded, no database in the process can load a native library, by
// any route a static check cannot see (the class reached through an instance, Reflect.construct, the prototype's
// descriptors, a polluted Object.prototype). Pins Node's behaviour: re-run on every Node upgrade.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/index.js";

const disabled = /native extension loading is disabled/;
type Loader = { loadExtension(p: string): void; enableLoadExtension(on: boolean): void };

test("a database opened through @axis/audit refuses native loading", () => {
  const db = openDatabase(":memory:") as unknown as Loader;
  assert.throws(() => db.loadExtension("/nonexistent/axis-probe.so"), disabled);
  assert.throws(() => db.enableLoadExtension(true), disabled);
});

test("the class reached through an instance, opened WITH allowExtension, still refuses: the stubs are on its prototype", () => {
  const db = openDatabase(":memory:");
  const C = (db as unknown as { constructor: new (p: string, o: object) => Loader }).constructor;
  const opened = new C(":memory:", { allowExtension: true });
  assert.throws(() => opened.loadExtension("/nonexistent/axis-probe.so"), disabled);
  const viaReflect = Reflect.construct(C, [":memory:", { allowExtension: true }]) as Loader;
  assert.throws(() => viaReflect.loadExtension("/nonexistent/axis-probe.so"), disabled);
  const proto = Object.getPrototypeOf(db) as object;
  const fromDescriptor = (Object.getOwnPropertyDescriptor(proto, "loadExtension") as PropertyDescriptor).value as (p: string) => void;
  assert.throws(() => fromDescriptor.call(opened, "/nonexistent/axis-probe.so"), disabled);
  const all = Object.getOwnPropertyDescriptors(proto) as Record<string, PropertyDescriptor>;
  assert.equal(all["loadExtension"]?.value, fromDescriptor, "every descriptor route gives the same stub");
});

test("the stubs cannot be replaced, and the prototype takes no new member", () => {
  const db = openDatabase(":memory:");
  const proto = Object.getPrototypeOf(db) as Record<string, unknown>;
  assert.equal(Object.isFrozen(proto), true);
  assert.throws(() => Object.defineProperty(proto, "loadExtension", { value: () => undefined }), TypeError);
  assert.throws(() => {
    "use strict";
    proto["loadExtension"] = () => undefined;
  }, TypeError);
  assert.throws(() => Object.defineProperty(proto, "x", { value: 1 }), TypeError);
});

test("on a polluted Object.prototype, a database opened through @axis/audit still refuses native loading", () => {
  const polluted = Object.prototype as Record<string, unknown>;
  polluted["allowExtension"] = true;
  try {
    const db = openDatabase(":memory:") as unknown as Loader;
    assert.throws(() => db.loadExtension("/nonexistent/axis-probe.so"), disabled);
  } finally {
    delete polluted["allowExtension"];
  }
});
