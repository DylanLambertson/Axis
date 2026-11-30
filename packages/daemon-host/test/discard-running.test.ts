// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The running registry and the daemon-wide backup admission (DC-4e): one per host each, counted, each release idempotent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKUP_ADMISSION_BYTES, createBackupAdmission, createRunningRegistry } from "../src/discard/running.js";

test("the registry counts calls per workspace; each leave counts once, however often it is called", () => {
  const r = createRunningRegistry();
  const a = r.enter("w1");
  const b = r.enter("w1");
  assert.deepEqual([r.has("w1"), r.has("w2")], [true, false]);
  a();
  a();
  assert.equal(r.has("w1"), true, "the second call is still running");
  b();
  assert.equal(r.has("w1"), false);
});

test("the admission holds at most 32 MiB in flight, refuses past it, and frees each grant once", () => {
  const m = createBackupAdmission();
  assert.equal(BACKUP_ADMISSION_BYTES, 32 * 1024 * 1024);
  const big = m.acquire(BACKUP_ADMISSION_BYTES - 10);
  assert.ok(big !== undefined);
  assert.equal(m.acquire(11), undefined, "one byte over");
  const small = m.acquire(10);
  assert.ok(small !== undefined, "exactly at the limit");
  big();
  big();
  assert.equal(m.inFlight, 10);
  small();
  assert.equal(m.inFlight, 0);
  for (const bad of [-1, 1.5, Number.NaN]) assert.equal(m.acquire(bad), undefined, String(bad));
});
