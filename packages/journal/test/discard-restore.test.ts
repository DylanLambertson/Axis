// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard journal between a restore and its source (DC-4c; docs/design/discard-hunks.md sections 10.1 and 10.2): no
// restore of a released source; a restore ends holding no reservation; what may be restored again; and the schema refusing
// the same through raw SQL, replacement included.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "@axis/audit";
import { D, file, newId, op, reasonOf, rig, T } from "./discard-rig.js";

type Val = string | number | null;
const raw = (db: DatabaseSync, sql: string, ...a: Val[]): string => (reasonOf(() => db.prepare(sql).run(...a)) === "ok" ? "ok" : "refused");
type Rig = ReturnType<typeof rig>;
/** A terminal discard whose files are written (and one left uncertain as `seen`, when asked). */
function discardOf(r: Rig, w: string, n: number, seen?: "after" | "before" | "neither"): { id: string; files: string[] } {
  const files = Array.from({ length: n }, () => file());
  const o = op(w, { files });
  r.journal.discards.begin(o);
  for (const f of files) r.journal.discards.markFile(o.id, f.fileId, "replacing");
  files.forEach((f, i) => (seen !== undefined && i === n - 1 ? undefined : r.journal.discards.markFile(o.id, f.fileId, "written")));
  if (seen === undefined) r.journal.discards.finish(o.id);
  else r.journal.discards.settle(o.id, () => seen);
  return { id: o.id, files: files.map((f) => f.fileId) };
}
const states = (r: Rig, id: string): string[] => (r.journal.discardReads.detail(id)?.files ?? []).map((f) => `${f.fileId.slice(0, 4)}:${f.state}`).sort();
const stateOf = (r: Rig, id: string, fileId: string): string | undefined => r.journal.discardReads.detail(id)?.files.find((f) => f.fileId === fileId)?.state;

test("a restore ends holding no reservation: its own outcome per file decides restored, restore_uncertain or back", () => {
  for (const end of ["settle", "finish"] as const) {
    const r = rig();
    const w = r.workspace();
    const d = discardOf(r, w, 3);
    const [a, b, c] = d.files as [string, string, string];
    const rop = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: a }), file({ fileId: b }), file({ fileId: c })] });
    r.journal.discards.begin(rop);
    r.journal.discards.reserve(rop.id, [a, b, c]);
    r.journal.discards.markFile(rop.id, a, "replacing");
    r.journal.discards.markFile(rop.id, a, "written");
    r.journal.discards.markFile(rop.id, b, "replacing");
    if (end === "finish") {
      r.journal.discards.markFile(rop.id, b, "possibly_written");
      r.journal.discards.markFile(rop.id, c, "not_applied");
      assert.equal(r.journal.discards.finish(rop.id), "partial");
    } else {
      r.journal.discards.settle(rop.id, () => "after"); // b uncertain, c not applied
    }
    assert.deepEqual([stateOf(r, d.id, a), stateOf(r, d.id, b), stateOf(r, d.id, c)], ["restored", "restore_uncertain", "written"], end);
    assert.equal(Number((r.db.prepare("SELECT count(*) AS n FROM discard_operation_files WHERE reserved_by = ?").get(rop.id) as { n: number }).n), 0, `${end}: nothing is held after the end`);
    assert.equal(r.journal.discards.releaseIntent(d.id), "pending", `${end}: the source is free to release`);
  }
});

test("restore_uncertain may be reserved again; restored, and uncertain last seen as neither, never", () => {
  const r = rig();
  const w = r.workspace();
  const d = discardOf(r, w, 2);
  const [a, b] = d.files as [string, string];
  const r1 = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: a }), file({ fileId: b })] });
  r.journal.discards.begin(r1);
  r.journal.discards.reserve(r1.id, [a, b]);
  for (const f of [a, b]) r.journal.discards.markFile(r1.id, f, "replacing");
  r.journal.discards.markFile(r1.id, a, "written");
  r.journal.discards.markFile(r1.id, b, "possibly_written");
  r.journal.discards.finish(r1.id);
  const r2 = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: a }), file({ fileId: b })] });
  r.journal.discards.begin(r2);
  assert.equal(reasonOf(() => r.journal.discards.reserve(r2.id, [a])), "already_restored");
  r.journal.discards.reserve(r2.id, [b]);
  r.journal.discards.settle(r2.id, () => "after"); // its own file of b never left pending: not applied
  assert.equal(stateOf(r, d.id, b), "restore_uncertain", "back to where it was");
  const n = discardOf(r, w, 1, "neither");
  const r3 = op(w, { kind: "restore", sourceOperationId: n.id, files: [file({ fileId: n.files[0] as string })] });
  r.journal.discards.begin(r3);
  assert.equal(reasonOf(() => r.journal.discards.reserve(r3.id, [n.files[0] as string])), "changed", "neither is never restorable");
  assert.equal(raw(r.db, "UPDATE discard_operation_files SET state = 'reserved', reserved_from = 'uncertain', reserved_by = ? WHERE operation_id = ?", r3.id, n.id), "refused", "nor through raw SQL");
});

test("the schema refuses a restore of a released source, a restore ending with a reservation, and a forged reservation origin", () => {
  const r = rig();
  const w = r.workspace();
  const d = discardOf(r, w, 1);
  const f = d.files[0] as string;
  const rop = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: f })] });
  r.journal.discards.begin(rop);
  assert.equal(raw(r.db, "UPDATE discard_operation_files SET state = 'reserved', reserved_from = 'uncertain', reserved_by = ? WHERE operation_id = ?", rop.id, d.id), "refused", "the origin is the state it had");
  r.journal.discards.reserve(rop.id, [f]);
  assert.equal(raw(r.db, "UPDATE discard_operation_files SET state = 'not_applied' WHERE operation_id = ?", rop.id), "ok");
  assert.equal(raw(r.db, "UPDATE discard_operations SET state = 'reconciled' WHERE id = ?", rop.id), "refused", "never terminal while holding a reservation");
  r.journal.discards.finish(rop.id); // its own file not applied: the reservation goes back
  r.journal.discards.releaseIntent(d.id);
  r.journal.discards.releaseDone(d.id);
  assert.equal(reasonOf(() => r.journal.discards.begin(op(w, { kind: "restore", sourceOperationId: d.id }))), "backup_released");
  const ins = "INSERT INTO discard_operations (id, workspace_id, kind, source_operation_id, seq, state, release, secret_in_backup, file_count, hunk_count, bytes, lost_change_count, created_at, updated_at) VALUES (?, ?, 'restore', ?, (SELECT n FROM discard_sequence), 'open', 'none', 0, 1, 1, 0, 0, ?, ?)";
  r.db.exec("UPDATE discard_sequence SET n = n + 1"); // the sequence's next value, so only the released source refuses it
  assert.equal(raw(r.db, ins, newId(), w, d.id, T, T), "refused", "the schema refuses it too");
});

test("observations, lost changes and the sequence cannot be rewritten; replacement is refused like an insert", () => {
  const r = rig();
  const w = r.workspace();
  const d = discardOf(r, w, 2, "neither");
  assert.equal(raw(r.db, "UPDATE discard_operation_files SET consistent_with = 'after' WHERE operation_id = ? AND consistent_with = 'neither'", d.id), "refused");
  assert.equal(raw(r.db, "UPDATE discard_operation_files SET consistent_with = 'after', observed_at = 9 WHERE operation_id = ? AND state = 'written'", d.id), "refused");
  assert.equal(raw(r.db, "INSERT OR REPLACE INTO discard_sequence (id, n) VALUES (1, 0)"), "refused");
  const row = r.db.prepare("SELECT * FROM discard_operations WHERE id = ?").get(d.id) as Record<string, Val>;
  const cols = Object.keys(row);
  assert.equal(raw(r.db, `INSERT OR REPLACE INTO discard_operations (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => (c === "state" ? "open" : row[c] ?? null))), "refused");
  const frow = r.db.prepare("SELECT * FROM discard_operation_files WHERE operation_id = ? LIMIT 1").get(d.id) as Record<string, Val>;
  const fcols = Object.keys(frow);
  assert.equal(raw(r.db, `INSERT OR REPLACE INTO discard_operation_files (${fcols.join(", ")}) VALUES (${fcols.map(() => "?").join(", ")})`, ...fcols.map((c) => frow[c] ?? null)), "refused");
  const o = op(r.workspace(), { files: [file(), file()] });
  r.journal.discards.begin(o);
  const [f1, f2] = o.files.map((f) => f.fileId) as [string, string];
  assert.equal(reasonOf(() => r.journal.discards.markFile(o.id, f1, "replacing", true)), "E_INVALID_ARGUMENT", "a lost change only with the last step");
  r.journal.discards.markFile(o.id, f1, "replacing");
  r.journal.discards.markFile(o.id, f1, "written", true);
  r.journal.discards.markFile(o.id, f2, "replacing");
  r.journal.discards.markFile(o.id, f2, "possibly_written", true);
  assert.equal(r.journal.discardReads.detail(o.id)?.operation.lostChangeCount, 2);
  assert.equal(raw(r.db, "UPDATE discard_operations SET lost_change_count = 1 WHERE id = ?", o.id), "refused", "never counted down");
  assert.equal(raw(r.db, "UPDATE discard_operations SET lost_change_count = 3 WHERE id = ?", o.id), "refused", "at most once per file");
});

test("one operation names each file and each path once", () => {
  const r = rig();
  const w = r.workspace();
  const f = file();
  assert.equal(reasonOf(() => r.journal.discards.begin(op(w, { files: [f, { ...file(), fileId: f.fileId }] }))), "E_INVALID_ARGUMENT");
  assert.equal(reasonOf(() => r.journal.discards.begin(op(w, { files: [f, { ...file(), path: f.path }] }))), "E_INVALID_ARGUMENT");
  r.journal.discards.begin(op(w, { files: [f, file({ beforeDigest: D("3") })] }));
  assert.deepEqual(states(r, r.journal.discardReads.list(w).items[0]?.operationId as string).length, 2);
});

test("an open operation's file cannot be reset by replacement: a replacing file never becomes pending again", () => {
  const r = rig();
  const o = op(r.workspace());
  r.journal.discards.begin(o);
  const f = o.files[0]?.fileId as string;
  r.journal.discards.markFile(o.id, f, "replacing");
  const row = r.db.prepare("SELECT * FROM discard_operation_files WHERE operation_id = ?").get(o.id) as Record<string, Val>;
  const cols = Object.keys(row);
  assert.equal(raw(r.db, `INSERT OR REPLACE INTO discard_operation_files (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => (c === "state" ? "pending" : row[c] ?? null))), "refused");
  assert.equal(stateOf(r, o.id, f), "replacing");
});

test("a restore_uncertain file carries the restore's own observation; seen as neither, it is never restored again", () => {
  const r = rig();
  const w = r.workspace();
  const d = discardOf(r, w, 2, "after"); // a written, u uncertain (after)
  const [a, u] = d.files as [string, string];
  const r1 = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: a }), file({ fileId: u })] });
  r.journal.discards.begin(r1);
  r.journal.discards.reserve(r1.id, [a, u]);
  r.journal.discards.markFile(r1.id, a, "replacing");
  r.journal.discards.markFile(r1.id, u, "replacing");
  r.journal.discards.settle(r1.id, () => "neither");
  const own = new Map(r.journal.discardReads.detail(r1.id)?.files.map((f) => [f.fileId, f]));
  for (const id of [a, u]) {
    const f = r.journal.discardReads.detail(d.id)?.files.find((x) => x.fileId === id);
    assert.deepEqual([f?.state, f?.consistentWith, f?.observedAt], ["restore_uncertain", "neither", own.get(id)?.observedAt], "the restore's observation, not the discard's");
  }
  const r2 = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: u })] });
  r.journal.discards.begin(r2);
  assert.equal(reasonOf(() => r.journal.discards.reserve(r2.id, [u])), "changed");
  assert.equal(raw(r.db, "UPDATE discard_operation_files SET state = 'reserved', reserved_from = 'restore_uncertain', reserved_by = ? WHERE operation_id = ? AND file_id = ?", r2.id, d.id, u), "refused");
});

test("a restore restored from an uncertain file clears the old observation: restored carries none", () => {
  const r = rig();
  const w = r.workspace();
  const d = discardOf(r, w, 1, "before");
  const u = d.files[0] as string;
  const rop = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: u })] });
  r.journal.discards.begin(rop);
  r.journal.discards.reserve(rop.id, [u]);
  r.journal.discards.markFile(rop.id, u, "replacing");
  r.journal.discards.markFile(rop.id, u, "written");
  r.journal.discards.finish(rop.id);
  const f = r.journal.discardReads.detail(d.id)?.files[0];
  assert.deepEqual([f?.state, f?.consistentWith, f?.observedAt], ["restored", null, null]);
});

test("a reservation and the restore's own files match: no reserving a file it has not, no writing a file it did not reserve", () => {
  const r = rig();
  const w = r.workspace();
  const d = discardOf(r, w, 3);
  const [a, b, c] = d.files as [string, string, string];
  const rop = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: a }), file({ fileId: b })] });
  r.journal.discards.begin(rop);
  assert.equal(reasonOf(() => r.journal.discards.reserve(rop.id, [newId()])), "file_not_found", "not a file of the discard");
  assert.equal(reasonOf(() => r.journal.discards.reserve(rop.id, [c])), "file_not_found", "a file of the discard the restore does not hold");
  assert.equal(raw(r.db, "UPDATE discard_operation_files SET state = 'reserved', reserved_from = 'written', reserved_by = ? WHERE operation_id = ? AND file_id = ?", rop.id, d.id, c), "refused");
  assert.equal(reasonOf(() => r.journal.discards.reserve(rop.id, [a, a])), "E_INVALID_ARGUMENT", "a file named twice");
  r.journal.discards.reserve(rop.id, [b]);
  assert.equal(reasonOf(() => r.journal.discards.markFile(rop.id, a, "replacing")), "not_allowed", "a is not reserved");
  assert.equal(raw(r.db, "UPDATE discard_operation_files SET state = 'replacing' WHERE operation_id = ? AND file_id = ?", rop.id, a), "refused");
  r.journal.discards.markFile(rop.id, b, "replacing");
  r.journal.discards.markFile(rop.id, b, "written");
  r.journal.discards.markFile(rop.id, a, "not_applied");
  assert.equal(r.journal.discards.finish(rop.id), "partial");
  assert.equal(stateOf(r, d.id, a), "written", "untouched, still restorable");
  assert.equal(stateOf(r, d.id, b), "restored");
});

test("raw SQL cannot settle a file uncertain without an observation, nor replace an open workspace's operation", () => {
  const r = rig();
  const w = r.workspace();
  const o = op(w);
  r.journal.discards.begin(o);
  const f = o.files[0]?.fileId as string;
  r.journal.discards.markFile(o.id, f, "replacing");
  assert.equal(raw(r.db, "UPDATE discard_operation_files SET state = 'uncertain' WHERE operation_id = ?", o.id), "refused");
  const row = r.db.prepare("SELECT * FROM discard_operations WHERE id = ?").get(o.id) as Record<string, Val>;
  const cols = Object.keys(row);
  const values = cols.map((c) => (c === "id" ? newId() : c === "seq" ? 777 : row[c] ?? null));
  assert.equal(raw(r.db, `INSERT OR REPLACE INTO discard_operations (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...values), "refused", "the open operation's files keep it (foreign keys are always on)");
  assert.equal(r.journal.discardReads.detail(o.id)?.operation.state, "open");
});

test("a reservation ends only with the restore's own outcome: raw SQL cannot end it early or as anything else", () => {
  const r = rig();
  const w = r.workspace();
  const d = discardOf(r, w, 1);
  const f = d.files[0] as string;
  const rop = op(w, { kind: "restore", sourceOperationId: d.id, files: [file({ fileId: f })] });
  r.journal.discards.begin(rop);
  r.journal.discards.reserve(rop.id, [f]);
  const end = (to: string): string => raw(r.db, "UPDATE discard_operation_files SET state = ?, reserved_from = NULL, reserved_by = NULL WHERE operation_id = ? AND file_id = ?", to, d.id, f);
  for (const to of ["restored", "restore_uncertain", "written"]) assert.equal(end(to), "refused", `${to} while the restore's own file is pending`);
  r.journal.discards.markFile(rop.id, f, "replacing");
  for (const to of ["restored", "restore_uncertain", "written"]) assert.equal(end(to), "refused", `${to} while replacing`);
  r.journal.discards.markFile(rop.id, f, "written");
  assert.equal(end("written"), "refused", "back is refused once the restore wrote it");
  assert.equal(end("restore_uncertain"), "refused", "and uncertain too");
  r.journal.discards.finish(rop.id);
  assert.equal(stateOf(r, d.id, f), "restored");
});

test("the insert guard refuses replacing an open workspace's operation even with foreign keys off or before its files", () => {
  const r = rig();
  const w = r.workspace();
  const OPS = "INSERT INTO discard_operations (id, workspace_id, kind, source_operation_id, seq, state, release, secret_in_backup, file_count, hunk_count, bytes, lost_change_count, created_at, updated_at) VALUES (?, ?, 'discard', NULL, ?, 'open', 'none', 0, 1, 1, 0, 0, ?, ?)";
  const bare = newId();
  /** The sequence's next value, taken as the store takes it. */
  const next = (): number => (r.db.exec("UPDATE discard_sequence SET n = n + 1"), Number((r.db.prepare("SELECT n FROM discard_sequence").get() as { n: number }).n));
  assert.equal(raw(r.db, OPS, newId(), w, 999_999, T, T), "refused", "a sequence number not the sequence's own");
  assert.equal(raw(r.db, OPS, bare, w, next(), T, T), "ok", "an open operation with no files yet (raw only)");
  assert.equal(raw(r.db, OPS.replace("INSERT", "INSERT OR REPLACE"), newId(), w, next(), T, T), "refused");
  r.db.exec("PRAGMA foreign_keys = OFF");
  try {
    assert.equal(raw(r.db, OPS.replace("INSERT", "INSERT OR REPLACE"), newId(), w, next(), T, T), "refused");
  } finally {
    r.db.exec("PRAGMA foreign_keys = ON");
  }
  assert.ok(r.db.prepare("SELECT 1 FROM discard_operations WHERE id = ?").get(bare) !== undefined, "the open operation is kept");
  assert.equal(raw(r.db, "UPDATE discard_operations SET state = 'reconciled' WHERE id = ?", bare), "refused", "it cannot end without the file rows it declared");
});

test("UPDATE OR REPLACE of a release cannot delete the workspace's open operation; the index holds behind the guard", () => {
  const r = rig();
  const w = r.workspace();
  const d1 = discardOf(r, w, 1);
  const open = op(w);
  r.journal.discards.begin(open);
  assert.equal(reasonOf(() => r.journal.discards.releaseIntent(d1.id)), "operation_busy", "another unresolved operation of the workspace");
  for (const fk of ["ON", "OFF"]) {
    r.db.exec(`PRAGMA foreign_keys = ${fk}`);
    try {
      assert.equal(raw(r.db, "UPDATE OR REPLACE discard_operations SET release = 'pending' WHERE id = ?", d1.id), "refused", `foreign keys ${fk}`);
    } finally {
      r.db.exec("PRAGMA foreign_keys = ON");
    }
  }
  assert.equal(r.journal.discardReads.detail(open.id)?.operation.state, "open", "the open operation is kept");
  r.db.exec("DROP TRIGGER discard_operation_release");
  assert.throws(() => r.db.prepare("UPDATE discard_operations SET release = 'pending' WHERE id = ?").run(d1.id), /UNIQUE constraint failed: discard_operations\.workspace_id/, "the second line");
});
