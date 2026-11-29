// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard journal's schema lines against a raw writer (DC-4c, schema v22): the observation a reservation ends with,
// pruning by whole units only, the sequence, the declared counts, the unresolved page and its index, and the operation
// lines a mutant could drop unseen.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "@axis/audit";
import { DISCARD_PAGE_MAX } from "../src/index.js";
import { file, op, reasonOf, rig, T } from "./discard-rig.js";

type Val = string | number | null;
type Rig = ReturnType<typeof rig>;
const raw = (db: DatabaseSync, sql: string, ...a: Val[]): string => (reasonOf(() => db.prepare(sql).run(...a)) === "ok" ? "ok" : "refused");
const fileRow = (r: Rig, opId: string, fileId: string): Record<string, Val> => ({ ...(r.db.prepare("SELECT state, consistent_with, observed_at FROM discard_operation_files WHERE operation_id = ? AND file_id = ?").get(opId, fileId) as Record<string, Val>) });
const END = "UPDATE discard_operation_files SET state = ?, reserved_from = NULL, reserved_by = NULL WHERE operation_id = ? AND file_id = ?";

/** A discard whose one file is uncertain (consistent with `after`), and an open restore holding it, its own file settled as `own`. */
function held(own: "neither" | "pending" | "written"): { r: Rig; d: string; f: string; rid: string } {
  const r = rig();
  const w = r.workspace();
  const df = file();
  const d = op(w, { files: [df] });
  r.journal.discards.begin(d);
  r.journal.discards.markFile(d.id, df.fileId, "replacing");
  r.journal.discards.settle(d.id, () => "after");
  const ro = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: df.fileId })] });
  r.journal.discards.begin(ro);
  r.journal.discards.reserve(ro.id, [df.fileId]);
  if (own !== "pending") r.journal.discards.markFile(ro.id, df.fileId, "replacing");
  if (own === "written") r.journal.discards.markFile(ro.id, df.fileId, "written");
  if (own === "neither") {
    // The restore's own file, settled uncertain as `neither`, without ending the operation (raw, as settle's first half).
    r.db.exec("UPDATE discard_sequence SET n = n + 1");
    r.db.prepare("UPDATE discard_operation_files SET state = 'uncertain', consistent_with = 'neither', observed_at = (SELECT n FROM discard_sequence) WHERE operation_id = ? AND file_id = ?").run(ro.id, df.fileId);
  }
  return { r, d: d.id, f: df.fileId, rid: ro.id };
}

test("a reservation ends with the restore's own observation, through raw SQL too: never a stale one, never a wiped one", () => {
  const n = held("neither");
  assert.equal(raw(n.r.db, END, "restore_uncertain", n.d, n.f), "refused", "a state-only end would keep the discard's old 'after'");
  assert.equal(raw(n.r.db, "UPDATE discard_operation_files SET state = 'restore_uncertain', reserved_from = NULL, reserved_by = NULL, consistent_with = 'neither', observed_at = (SELECT observed_at FROM discard_operation_files WHERE operation_id = ?) WHERE operation_id = ? AND file_id = ?", n.rid, n.d, n.f), "ok", "the restore's own observation");
  assert.deepEqual(fileRow(n.r, n.d, n.f).consistent_with, "neither");
  const w = held("written");
  assert.equal(raw(w.r.db, END, "restored", w.d, w.f), "refused", "restored would keep the discard's old observation");
  assert.equal(raw(w.r.db, "UPDATE discard_operation_files SET state = 'restored', reserved_from = NULL, reserved_by = NULL, consistent_with = NULL, observed_at = NULL WHERE operation_id = ? AND file_id = ?", w.d, w.f), "ok", "restored carries none");
  const p = held("pending");
  p.r.db.prepare("UPDATE discard_operation_files SET state = 'not_applied' WHERE operation_id = ?").run(p.rid);
  assert.equal(raw(p.r.db, "UPDATE discard_operation_files SET state = 'uncertain', reserved_from = NULL, reserved_by = NULL, consistent_with = NULL, observed_at = NULL WHERE operation_id = ? AND file_id = ?", p.d, p.f), "refused", "a back that wipes the observation");
  assert.equal(raw(p.r.db, END, "uncertain", p.d, p.f), "ok", "a back keeps it");
  assert.deepEqual(fileRow(p.r, p.d, p.f), { state: "uncertain", consistent_with: "after", observed_at: fileRow(p.r, p.d, p.f).observed_at });
  assert.equal(raw(p.r.db, "UPDATE discard_operation_files SET consistent_with = 'before' WHERE operation_id = ?", p.d), "refused", "kept otherwise");
});

test("pruning by whole units only: a restore never alone while its discard is retained, a discard only once released", () => {
  const r = rig();
  const w = r.workspace();
  const d = op(w, { files: [file({ bytes: 0 })] });
  r.journal.discards.begin(d);
  r.journal.discards.settle(d.id, () => "after");
  const ro = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: d.files[0]?.fileId as string, bytes: 3 })] });
  r.journal.discards.begin(ro);
  r.journal.discards.settle(ro.id, () => "after");
  r.journal.discards.releaseIntent(ro.id);
  r.journal.discards.releaseDone(ro.id);
  assert.equal(raw(r.db, "DELETE FROM discard_operation_files WHERE operation_id = ?", ro.id), "refused", "a released restore of a retained discard");
  assert.equal(raw(r.db, "DELETE FROM discard_operations WHERE id = ?", ro.id), "refused");
  assert.equal(raw(r.db, "DELETE FROM discard_operation_files WHERE operation_id = ?", d.id), "refused", "an unreleased discard of empty files: its blob is live");
  r.journal.discards.releaseIntent(d.id);
  r.journal.discards.releaseDone(d.id);
  assert.equal(raw(r.db, "DELETE FROM discard_operations WHERE id = ?", d.id), "refused", "the discard goes after its restores");
  assert.deepEqual(r.journal.discardReads.pruneOldestUnit(w), { operationId: d.id, operations: 2 });
});

test("the sequence binds every operation and observation; an operation ends only with the files and bytes it declared", () => {
  const r = rig();
  const w = r.workspace();
  const o = op(w, { files: [file({ bytes: 5 })] });
  r.journal.discards.begin(o);
  r.journal.discards.markFile(o.id, o.files[0]?.fileId as string, "replacing");
  assert.equal(raw(r.db, "UPDATE discard_operation_files SET state = 'uncertain', consistent_with = 'after', observed_at = 999 WHERE operation_id = ?", o.id), "refused", "an observation at a number the sequence did not give");
  r.journal.discards.settle(o.id, () => "after");
  r.journal.discards.begin(op(r.workspace()));
  assert.equal(r.journal.discardReads.list(w).items[0]?.seq, 1);
});

test("the operation lines a mutant could drop unseen: pending files, done with a possibly written one, an own not_applied, lost changes after the end", () => {
  const r = rig();
  const w = r.workspace();
  const [a, b] = [file(), file()];
  const o = op(w, { files: [a, b] });
  r.journal.discards.begin(o);
  assert.equal(raw(r.db, "UPDATE discard_operations SET state = 'partial' WHERE id = ?", o.id), "refused", "terminal with a pending file");
  r.journal.discards.markFile(o.id, a.fileId, "replacing");
  r.journal.discards.markFile(o.id, a.fileId, "written");
  r.journal.discards.markFile(o.id, b.fileId, "replacing");
  r.journal.discards.markFile(o.id, b.fileId, "possibly_written");
  assert.equal(raw(r.db, "UPDATE discard_operations SET state = 'done' WHERE id = ?", o.id), "refused", "done with a possibly written file");
  assert.equal(r.journal.discards.finish(o.id), "partial");
  assert.equal(raw(r.db, "UPDATE discard_operations SET lost_change_count = 1 WHERE id = ?", o.id), "refused", "lost changes after the end");
  const p = held("pending");
  p.r.db.prepare("UPDATE discard_operation_files SET state = 'not_applied' WHERE operation_id = ?").run(p.rid);
  assert.equal(raw(p.r.db, "UPDATE discard_operation_files SET state = 'restore_uncertain', reserved_from = NULL, reserved_by = NULL WHERE operation_id = ?", p.d), "refused", "the restore never touched it");
});

test("unresolved: oldest first, 50 a page after a sequence, through its partial index", () => {
  const r = rig();
  const open = Array.from({ length: 60 }, () => {
    const o = op(r.workspace());
    r.journal.discards.begin(o);
    return o.id;
  });
  const first = r.journal.discardReads.unresolved();
  assert.equal(first.length, DISCARD_PAGE_MAX);
  const rest = r.journal.discardReads.unresolved({ afterSeq: first[first.length - 1]?.seq ?? 0 });
  assert.deepEqual([...first, ...rest].map((u) => u.operationId), open);
  for (const limit of [0, 51]) assert.equal(reasonOf(() => r.journal.discardReads.unresolved({ limit })), "E_INVALID_ARGUMENT");
  const plan = (r.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM discard_operations WHERE (state = 'open' OR release = 'pending') AND seq > ? ORDER BY seq LIMIT ?").all(0, 50) as { detail: string }[]).map((p) => p.detail).join("; ");
  assert.match(plan, /discard_unresolved_by_seq/, plan);
});

test("an open operation takes no file row beyond the count and bytes it declared, so it can always end", () => {
  const r = rig();
  const o = op(r.workspace(), { files: [file({ bytes: 5 })] });
  r.journal.discards.begin(o);
  const ins = "INSERT INTO discard_operation_files (operation_id, file_id, path, before_digest, after_digest, bytes, state) VALUES (?, ?, ?, ?, ?, ?, 'pending')";
  const extra = file({ bytes: 0 });
  assert.equal(raw(r.db, ins, o.id, extra.fileId, extra.path, extra.beforeDigest, extra.afterDigest, 0), "refused", "a file beyond the declared count");
  r.journal.discards.settle(o.id, () => "after");
  assert.equal(r.journal.discardReads.detail(o.id)?.operation.state, "reconciled", "it still ends");
  // Room in the count but not in the bytes (a raw operation declaring 2 files and 5 bytes).
  const w = r.workspace();
  r.db.exec("UPDATE discard_sequence SET n = n + 1");
  const id = file().fileId;
  r.db.prepare("INSERT INTO discard_operations (id, workspace_id, kind, source_operation_id, seq, state, release, secret_in_backup, file_count, hunk_count, bytes, lost_change_count, created_at, updated_at) VALUES (?, ?, 'discard', NULL, (SELECT n FROM discard_sequence), 'open', 'none', 0, 2, 1, 5, 0, ?, ?)").run(id, w, T, T);
  const [f1, f2] = [file(), file()];
  assert.equal(raw(r.db, ins, id, f1.fileId, f1.path, f1.beforeDigest, f1.afterDigest, 5), "ok");
  assert.equal(raw(r.db, ins, id, f2.fileId, f2.path, f2.beforeDigest, f2.afterDigest, 1), "refused", "a file beyond the declared bytes");
});
