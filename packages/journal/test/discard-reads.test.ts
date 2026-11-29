// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard journal's reads and history pruning (DC-4c; docs/design/discard-hunks.md sections 9.4 and 10): bounded,
// cursor-paged lists; a forged cursor refused; no journal-private path or digest in any summary or detail; and pruning
// by units on seeded random histories.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DISCARD_PAGE_MAX, encodeCursor } from "../src/index.js";
import { file, op, reasonOf, rig } from "./discard-rig.js";

type Rig = ReturnType<typeof rig>;
/** A terminal discard (settled), its files' bytes as given. */
const discard = (r: Rig, w: string, bytes = 10): string => {
  const o = op(w, { files: [file({ bytes })] });
  r.journal.discards.begin(o);
  r.journal.discards.settle(o.id, () => "after");
  return o.id;
};

test("lists are newest first, at most 50 a page, and the cursor walks every operation exactly once", () => {
  const r = rig();
  const w = r.workspace();
  const ids = Array.from({ length: 123 }, () => discard(r, w));
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const p = r.journal.discardReads.list(w, cursor === undefined ? {} : { cursor });
    assert.ok(p.items.length <= DISCARD_PAGE_MAX);
    seen.push(...p.items.map((i) => i.operationId));
    if (p.next === null) break;
    cursor = p.next;
  }
  assert.deepEqual(seen, [...ids].reverse());
  assert.equal(r.journal.discardReads.list(w, { limit: 1 }).items.length, 1);
  for (const limit of [0, 51, 1.5, -1]) assert.equal(reasonOf(() => r.journal.discardReads.list(w, { limit })), "E_INVALID_ARGUMENT", String(limit));
});

test("a forged cursor refuses bad_cursor: another workspace's, a malformed one, another spelling of a position", () => {
  const r = rig();
  const [w, other] = [r.workspace(), r.workspace()];
  discard(r, w);
  const good = encodeCursor(w, 5);
  assert.equal(reasonOf(() => r.journal.discardReads.list(w, { cursor: good })), "ok");
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
  for (const bad of [
    encodeCursor(other, 5), "", "!!", "x".repeat(600), b64({ w, s: 0 }), b64({ w, s: 1.5 }), b64({ w, s: "5" }), b64({ s: 5, w }),
    b64({ w, s: 5, x: 1 }), b64([w, 5]), b64(null), Buffer.from("not json").toString("base64url"), `${good}=`,
  ]) {
    assert.equal(reasonOf(() => r.journal.discardReads.list(w, { cursor: bad })), "bad_cursor", bad.slice(0, 40));
  }
  assert.equal(reasonOf(() => r.journal.discardReads.list(w, { cursor: 5 as never })), "bad_cursor");
});

test("no summary, detail, unresolved list or retained count carries a journal-private path or a digest", () => {
  const r = rig();
  const w = r.workspace();
  const secretPath = "src/PRIVATE-PATH-MARKER.ts";
  const f = file({ path: secretPath, beforeDigest: `sha256:${"1".repeat(64)}`, afterDigest: `sha256:${"2".repeat(64)}` });
  const o = op(w, { files: [f, file()] });
  r.journal.discards.begin(o);
  const reads = [r.journal.discardReads.list(w), r.journal.discardReads.detail(o.id), r.journal.discardReads.unresolved(), r.journal.discardReads.retained(w)];
  for (const v of reads) {
    const text = JSON.stringify(v);
    assert.equal(text.includes("PRIVATE-PATH-MARKER"), false, text.slice(0, 80));
    assert.equal(/sha256:|1111111111|2222222222/.test(text), false, "no digest");
    assert.equal(/"path"|Digest/.test(text), false, "no path or digest field");
  }
  const priv = r.journal.discardReads.privateFiles(o.id);
  assert.ok(priv.some((p) => p.path === secretPath), "the daemon's own restore reads it back");
  assert.equal(r.journal.discardReads.detail(o.id)?.operation.secretInBackup, false);
});

/** A seeded generator (mulberry32): the same histories every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("pruning by units on seeded random histories: a discard goes only with all its restores, and nothing with bytes ever goes", () => {
  for (let seed = 1; seed <= 25; seed++) {
    const rand = rng(seed);
    const r = rig();
    const w = r.workspace();
    const units: { id: string; released: boolean; restores: { id: string; bytes: number; released: boolean }[] }[] = [];
    for (let u = 0; u < 6; u++) {
      const id = discard(r, w);
      const restores: { id: string; bytes: number; released: boolean }[] = [];
      for (let k = Math.floor(rand() * 3); k > 0; k--) {
        const bytes = rand() < 0.5 ? 0 : 7;
        const rop = op(w, { kind: "restore", sourceOperationId: id, files: [file({ bytes })] });
        r.journal.discards.begin(rop);
        r.journal.discards.settle(rop.id, () => "after");
        const released = bytes > 0 && rand() < 0.5;
        if (released) {
          r.journal.discards.releaseIntent(rop.id);
          r.journal.discards.releaseDone(rop.id);
        }
        restores.push({ id: rop.id, bytes, released });
      }
      const released = rand() < 0.6;
      if (released) {
        r.journal.discards.releaseIntent(id);
        r.journal.discards.releaseDone(id);
      }
      units.push({ id, released, restores });
    }
    const prunable = (u: (typeof units)[number]): boolean => u.released && u.restores.every((x) => x.bytes === 0 || x.released);
    const pruned: string[] = [];
    for (let p = r.journal.discardReads.pruneOldestUnit(w); p !== undefined; p = r.journal.discardReads.pruneOldestUnit(w)) {
      const unit = units.find((u) => u.id === p.operationId);
      assert.ok(unit !== undefined && prunable(unit), `seed ${seed}: only a prunable unit`);
      assert.equal(p.operations, 1 + (unit?.restores.length ?? 0), `seed ${seed}: the discard with all its restores`);
      pruned.push(p.operationId);
    }
    assert.deepEqual(pruned, units.filter(prunable).map((u) => u.id), `seed ${seed}: every prunable unit, oldest first`);
    const left = new Set(r.journal.discardReads.list(w).items.map((i) => i.operationId));
    for (const u of units) {
      const kept = !prunable(u);
      assert.equal(left.has(u.id), kept, `seed ${seed}: the discard`);
      for (const x of u.restores) assert.equal(left.has(x.id), kept, `seed ${seed}: a restore goes only with its discard`);
    }
  }
});

test("an unresolved restore keeps its unit; the history bound refuses with nothing prunable", () => {
  const r = rig();
  const w = r.workspace();
  const id = discard(r, w);
  const rop = op(w, { kind: "restore", sourceOperationId: id, files: [file({ bytes: 0 })] });
  r.journal.discards.begin(rop);
  assert.equal(reasonOf(() => r.journal.discards.releaseIntent(id)), "operation_busy", "an open restore keeps its source unreleased");
  assert.equal(r.journal.discardReads.pruneOldestUnit(w), undefined);
  r.journal.discards.settle(rop.id, () => "after");
  r.journal.discards.releaseIntent(id);
  r.journal.discards.releaseDone(id);
  assert.equal(reasonOf(() => r.journal.discards.begin(op(w, { kind: "restore", sourceOperationId: id }))), "backup_released", "no restore of a released source");
  assert.deepEqual(r.journal.discardReads.pruneOldestUnit(w), { operationId: id, operations: 2 });
});
