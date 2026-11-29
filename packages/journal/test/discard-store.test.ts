// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard journal's writes (DC-4c; docs/design/discard-hunks.md sections 5, 9.4 and 10.1): the intent, each file's
// steps, the final and settling transactions, the restore's reservation, and the three-step release, each refusal with
// its closed reason and nothing changed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { D, file, newId, op, reasonOf, rig } from "./discard-rig.js";

test("a discard: intent, replacing, written, done; a terminal operation never changes again", () => {
  const { journal, workspace } = rig();
  const w = workspace();
  const f1 = file();
  const f2 = file();
  const o = op(w, { files: [f1, f2], hunkCount: 3, secretInBackup: true });
  assert.ok(journal.discards.begin(o).seq >= 1);
  for (const f of [f1, f2]) {
    journal.discards.markFile(o.id, f.fileId, "replacing");
    journal.discards.markFile(o.id, f.fileId, "written");
  }
  assert.equal(journal.discards.finish(o.id), "done");
  const d = journal.discardReads.detail(o.id);
  assert.equal(d?.operation.state, "done");
  assert.equal(d?.operation.secretInBackup, true);
  assert.deepEqual(d?.files.map((f) => f.state), ["written", "written"]);
  assert.equal(reasonOf(() => journal.discards.finish(o.id)), "not_allowed");
  assert.equal(reasonOf(() => journal.discards.markFile(o.id, f1.fileId, "replacing")), "not_allowed");
  assert.equal(journal.discards.settle(o.id, () => "after"), false, "settling a terminal operation is a no-op");
});

test("a file skipping a step, or going back, refuses not_allowed and changes nothing", () => {
  const { journal, workspace } = rig();
  const f = file();
  const o = op(workspace(), { files: [f] });
  journal.discards.begin(o);
  assert.equal(reasonOf(() => journal.discards.markFile(o.id, f.fileId, "written")), "not_allowed", "written needs replacing first");
  journal.discards.markFile(o.id, f.fileId, "replacing");
  assert.equal(reasonOf(() => journal.discards.markFile(o.id, f.fileId, "not_applied")), "not_allowed", "never back to not applied once replacing");
  assert.equal(reasonOf(() => journal.discards.finish(o.id)), "not_allowed", "an operation with a file still replacing ends only by settlement");
  journal.discards.markFile(o.id, f.fileId, "possibly_written", true);
  assert.equal(journal.discards.finish(o.id), "partial");
  assert.equal(journal.discardReads.detail(o.id)?.operation.lostChangeCount, 1);
});

test("settlement: pending is not_applied whatever its bytes, replacing is uncertain with what it was consistent with; a second settlement is a no-op", () => {
  const { journal, workspace } = rig();
  const [a, b, c] = [file(), file(), file()];
  const o = op(workspace(), { files: [a, b, c] });
  journal.discards.begin(o);
  journal.discards.markFile(o.id, b.fileId, "replacing");
  journal.discards.markFile(o.id, c.fileId, "replacing");
  const seen: string[] = [];
  assert.equal(journal.discards.settle(o.id, (id) => (seen.push(id), id === b.fileId ? "before" : "neither")), true);
  assert.deepEqual(seen.sort(), [b.fileId, c.fileId].sort(), "only replacing files are observed: a pending file is never classified by its bytes");
  const files = new Map(journal.discardReads.detail(o.id)?.files.map((f) => [f.fileId, f]));
  assert.equal(files.get(a.fileId)?.state, "not_applied");
  assert.equal(files.get(b.fileId)?.state, "uncertain");
  assert.equal(files.get(b.fileId)?.consistentWith, "before");
  assert.equal(files.get(c.fileId)?.consistentWith, "neither");
  assert.ok((files.get(b.fileId)?.observedAt ?? 0) > journal.discardReads.detail(o.id)!.operation.seq, "observed after the intent");
  assert.equal(journal.discardReads.detail(o.id)?.operation.state, "reconciled");
  assert.equal(journal.discards.settle(o.id, () => "after"), false);
});

test("one unresolved operation per workspace: a second intent refuses operation_busy until the first is terminal", () => {
  const { journal, workspace } = rig();
  const w = workspace();
  const first = op(w);
  journal.discards.begin(first);
  assert.equal(reasonOf(() => journal.discards.begin(op(w))), "operation_busy");
  journal.discards.begin(op(workspace()));
  journal.discards.settle(first.id, () => "after");
  journal.discards.begin(op(w));
});

test("a restore reserves its source's files and its own outcomes resolve each: restored, restore_uncertain, or back", () => {
  const { journal, workspace } = rig();
  const w = workspace();
  const [a, b, c, n] = [file(), file(), file(), file()];
  const d = op(w, { files: [a, b, c, n] });
  journal.discards.begin(d);
  for (const f of [a, b, c]) journal.discards.markFile(d.id, f.fileId, "replacing");
  journal.discards.markFile(d.id, a.fileId, "written");
  journal.discards.markFile(d.id, b.fileId, "possibly_written");
  journal.discards.settle(d.id, () => "after"); // c: uncertain, n: not_applied
  const r = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: a.fileId }), file({ fileId: b.fileId }), file({ fileId: c.fileId }), file({ fileId: n.fileId })] });
  journal.discards.begin(r);
  assert.equal(reasonOf(() => journal.discards.reserve(r.id, [n.fileId])), "not_applied", "nothing of the discard's to restore");
  journal.discards.reserve(r.id, [a.fileId, b.fileId, c.fileId]);
  assert.equal(reasonOf(() => journal.discards.reserve(r.id, [a.fileId])), "operation_busy", "already reserved");
  assert.equal(reasonOf(() => journal.discards.releaseIntent(d.id)), "operation_busy", "a source with reserved files is not released");
  // The restore's own outcome per file ends each reservation, at its final transaction.
  journal.discards.markFile(r.id, a.fileId, "replacing");
  journal.discards.markFile(r.id, a.fileId, "written");
  journal.discards.markFile(r.id, b.fileId, "replacing");
  journal.discards.markFile(r.id, b.fileId, "possibly_written");
  journal.discards.markFile(r.id, c.fileId, "not_applied");
  journal.discards.markFile(r.id, n.fileId, "not_applied");
  assert.equal(journal.discards.finish(r.id), "partial");
  const files = new Map(journal.discardReads.detail(d.id)?.files.map((f) => [f.fileId, f.state]));
  assert.deepEqual([files.get(a.fileId), files.get(b.fileId), files.get(c.fileId), files.get(n.fileId)], ["restored", "restore_uncertain", "uncertain", "not_applied"]);
  const again = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: a.fileId })] });
  journal.discards.begin(again);
  assert.equal(reasonOf(() => journal.discards.reserve(again.id, [a.fileId])), "already_restored");
});

test("a restore names a discard of its own workspace, never a restore or another workspace's operation", () => {
  const { journal, workspace } = rig();
  const [w1, w2] = [workspace(), workspace()];
  const d = op(w1);
  journal.discards.begin(d);
  journal.discards.settle(d.id, () => "after");
  assert.equal(reasonOf(() => journal.discards.begin(op(w2, { kind: "restore", sourceOperationId: d.id }))), "operation_not_found");
  assert.equal(reasonOf(() => journal.discards.begin(op(w1, { kind: "restore", sourceOperationId: newId() }))), "operation_not_found");
  assert.equal(reasonOf(() => journal.discards.begin(op(w1, { kind: "discard", sourceOperationId: d.id }))), "E_INVALID_ARGUMENT");
});

test("release: intent once, deletion outside the journal, finalisation refunds the bytes; replays answer without change", () => {
  const { journal, workspace } = rig();
  const w = workspace();
  const o = op(w, { files: [file({ bytes: 700 }), file({ bytes: 300 })] });
  assert.equal(reasonOf(() => journal.discards.releaseIntent(newId())), "operation_not_found");
  journal.discards.begin(o);
  assert.equal(reasonOf(() => journal.discards.releaseIntent(o.id)), "operation_busy", "an open operation is not released");
  journal.discards.settle(o.id, () => "after");
  assert.deepEqual(journal.discardReads.retained(w), { operations: 1, bytes: 1000 });
  assert.equal(journal.discards.releaseIntent(o.id), "pending");
  assert.equal(journal.discards.releaseIntent(o.id), "already_pending");
  assert.equal(journal.discardReads.isLive(o.id), true, "the blobs stay live until the finalisation, so settlement can delete them");
  assert.equal(reasonOf(() => journal.discards.begin(op(w))), "operation_busy", "a pending release is unresolved");
  assert.deepEqual(journal.discardReads.unresolved().map((u) => u.operationId), [o.id]);
  journal.discards.releaseDone(o.id);
  assert.equal(reasonOf(() => journal.discards.releaseDone(o.id)), "not_allowed");
  assert.equal(journal.discards.releaseIntent(o.id), "already_done");
  assert.deepEqual(journal.discardReads.retained(w), { operations: 0, bytes: 0 });
  assert.equal(journal.discardReads.isLive(o.id), false);
  journal.discards.begin(op(w));
});

test("arguments: ids only as primitive strings of their pattern, digests, sizes and counts within their bounds", () => {
  const { journal, workspace } = rig();
  const w = workspace();
  const tricky = { toString: () => newId() };
  for (const bad of [
    op(w, { id: "short" }), op(w, { id: tricky as never }), op(w, { files: [] }), op(w, { hunkCount: 0 }),
    op(w, { files: [file({ fileId: "../x" })] }), op(w, { files: [file({ beforeDigest: "sha256:XYZ" })] }), op(w, { files: [file({ bytes: 1024 * 1024 + 1 })] }),
    op(w, { files: [file({ bytes: -1 })] }), op(w, { secretInBackup: 1 as never }), op(w, { kind: "other" as never }),
  ]) {
    assert.notEqual(reasonOf(() => journal.discards.begin(bad)), "ok");
  }
  assert.equal(reasonOf(() => journal.discards.begin(op(w, { files: Array.from({ length: 17 }, () => file({ bytes: 1024 * 1024 })) }))), "backup_quota", "16 MiB per operation");
  assert.equal(reasonOf(() => journal.discards.begin(op(w, { files: [file({ path: "a\0b" })] }))), "E_INVALID_ARGUMENT");
  assert.equal(journal.discardReads.list(w).items.length, 0, "nothing was written");
  assert.equal(reasonOf(() => journal.discards.begin(op("no-such-workspace"))), "E_NOT_FOUND");
  journal.discards.begin(op(w, { files: [file({ beforeDigest: D("0"), afterDigest: D("f") })] }));
});

test("every statement is a fixed string: no SQL in the discard journal is built from a value", () => {
  for (const name of ["discard-store.ts", "discard-reads.ts"]) {
    const src = readFileSync(new URL(`../../src/${name}`, import.meta.url), "utf8");
    const calls = [...src.matchAll(/\.prepare\(\s*([`"'])/g)];
    assert.ok(calls.length > 5, name);
    for (const m of src.matchAll(/\.prepare\(\s*`([^`]*)`/g)) {
      // The one template is the summary column list, a module constant; no other interpolation is allowed.
      for (const sub of (m[1] ?? "").matchAll(/\$\{([^}]*)\}/g)) assert.ok(sub[1] === "SUMMARY" || sub[1]?.startsWith("SUMMARY.replace("), `${name}: \${${sub[1]}}`);
    }
    assert.equal(/\.(exec)\(/.test(src), false, `${name}: no exec`);
  }
});
