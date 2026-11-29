// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard journal schema (DC-4c, schema version 22): a populated version 21 journal migrates with its rows kept; the
// tables refuse what the store refuses even when the store is bypassed; and the partial unique index holds against a real
// second connection.
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AuditLog, openDatabase, runMigrations, schemaVersion, type DatabaseSync } from "@axis/audit";
import { DISCARD_MIGRATION, JOURNAL_MIGRATIONS, JOURNAL_SCHEMA_VERSION, Journal } from "../src/index.js";
import { D, file, newId, op, reasonOf, rig, T } from "./discard-rig.js";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
type Val = string | number | null;
const one = (db: DatabaseSync, sql: string, ...a: Val[]): Val => Object.values(db.prepare(sql).get(...a) as Record<string, Val>)[0] as Val;
/** A raw statement past the store: "ok", or "refused" with the database's own error. */
const raw = (db: DatabaseSync, sql: string, ...a: Val[]): string => {
  const r = reasonOf(() => db.prepare(sql).run(...a));
  return r === "ok" ? "ok" : r === "ERR_SQLITE_ERROR" || r === "refused" ? "refused" : r;
};
const OPS = "INSERT INTO discard_operations (id, workspace_id, kind, source_operation_id, seq, state, release, secret_in_backup, file_count, hunk_count, bytes, lost_change_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, 1, ?, 0, ?, ?)";

test("a populated version 21 journal gains the empty tables, its rows kept", () => {
  const db = openDatabase(":memory:");
  new AuditLog(db);
  runMigrations(db, "journal", JOURNAL_MIGRATIONS.slice(0, DISCARD_MIGRATION.version - 1));
  assert.equal(schemaVersion(db, "journal"), 21);
  db.prepare("INSERT INTO projects (id, path, display_name, trusted, created_at, updated_at) VALUES ('p9', '/r9', 'Nine', 0, ?, ?)").run(T, T);
  db.prepare("INSERT INTO index_locks (path, dev, ino, ctime_ns, recorded_at) VALUES ('/r9/.git/index.lock', '1', '2', '3', ?)").run(T);
  const journal = Journal.open(db, { audit: new AuditLog(db) });
  assert.equal(schemaVersion(db, "journal"), JOURNAL_SCHEMA_VERSION);
  assert.equal(JOURNAL_SCHEMA_VERSION, DISCARD_MIGRATION.version);
  assert.equal(one(db, "SELECT count(*) FROM projects"), 1);
  assert.equal(journal.indexLocks.list().length, 1);
  assert.equal(one(db, "SELECT count(*) FROM discard_operations"), 0);
  assert.equal(one(db, "SELECT n FROM discard_sequence"), 0);
});

test("the tables refuse a bypassing writer: a new operation not open, a terminal state changed, a file inserted later, bytes kept after release", () => {
  const { db, journal, workspace } = rig();
  const w = workspace();
  assert.equal(raw(db, OPS, newId(), w, "discard", null, 90, "done", "none", 0, T, T), "refused", "a new operation is open");
  assert.equal(raw(db, OPS, newId(), w, "restore", null, 91, "open", "none", 0, T, T), "refused", "a restore names its source");
  assert.equal(raw(db, OPS, "x/../y", w, "discard", null, 92, "open", "none", 0, T, T), "refused", "an id of its pattern");
  const o = op(w);
  journal.discards.begin(o);
  assert.equal(raw(db, "UPDATE discard_operations SET state = 'done' WHERE id = ?", o.id), "refused", "done needs every file written");
  assert.equal(raw(db, "UPDATE discard_operations SET workspace_id = 'other' WHERE id = ?", o.id), "refused");
  journal.discards.settle(o.id, () => "after");
  assert.equal(raw(db, "UPDATE discard_operations SET state = 'open' WHERE id = ?", o.id), "refused", "terminal is terminal");
  assert.equal(raw(db, "UPDATE discard_operation_files SET state = 'pending' WHERE operation_id = ?", o.id), "refused");
  assert.equal(raw(db, "UPDATE discard_operation_files SET path = 'elsewhere' WHERE operation_id = ?", o.id), "refused", "the path is fixed");
  assert.equal(raw(db, "INSERT INTO discard_operation_files (operation_id, file_id, path, before_digest, after_digest, bytes, state) VALUES (?, ?, 'late', ?, ?, 1, 'pending')", o.id, newId(), D("a"), D("b")), "refused", "no file joins a terminal operation");
  assert.equal(raw(db, "UPDATE discard_operations SET bytes = 0 WHERE id = ?", o.id), "refused", "bytes leave only at the release");
  assert.equal(raw(db, "UPDATE discard_operations SET release = 'done' WHERE id = ?", o.id), "refused", "the release is never skipped");
  assert.equal(raw(db, "DELETE FROM discard_operations WHERE id = ?", o.id), "refused", "an operation with bytes is never pruned");
  assert.equal(raw(db, "DELETE FROM discard_operation_files WHERE operation_id = ?", o.id), "refused");
  assert.equal(raw(db, "UPDATE discard_sequence SET n = 0"), "refused", "the sequence never goes back");
  journal.discards.releaseIntent(o.id);
  assert.throws(() => db.prepare(OPS).run(newId(), w, "discard", null, 93, "open", "none", 0, T, T), /a new operation is new, open and unreleased/, "a pending release is unresolved for the insert guard");
  assert.equal(raw(db, "UPDATE discard_operations SET release = 'none' WHERE id = ?", o.id), "refused");
  journal.discards.releaseDone(o.id);
  assert.equal(raw(db, "UPDATE discard_operations SET bytes = 5 WHERE id = ?", o.id), "refused");
});

test("the history bound: at 10,000 operations a workspace refuses a new one (the store answers backup_quota)", () => {
  const { db, journal, workspace } = rig();
  const w = workspace();
  db.exec("DROP TRIGGER discard_operation_new"); // seeding only: the bound is then checked with the trigger back
  const ins = db.prepare(OPS);
  db.exec("BEGIN");
  for (let i = 1; i <= 10_000; i++) ins.run(newId(), w, "discard", null, i, "reconciled", "none", 0, T, T);
  db.exec("UPDATE discard_sequence SET n = 10000");
  db.exec("COMMIT");
  db.exec(String(DISCARD_MIGRATION.sql.match(/CREATE TRIGGER discard_operation_new[\s\S]*?END;/)?.[0]));
  assert.equal(reasonOf(() => journal.discards.begin(op(w))), "backup_quota");
  assert.equal(raw(db, OPS, newId(), w, "discard", null, 10_001, "open", "none", 0, T, T), "refused", "the trigger holds without the store");
  journal.discards.begin(op(workspace()));
});

test("one unresolved operation per workspace holds against a second connection: its stale write and its fresh insert both refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "axis-discard-race-"));
  dirs.push(dir);
  const path = join(dir, "axis.db");
  const a = rig(openDatabase(path));
  const w = a.workspace();
  const second = openDatabase(path);
  const b = Journal.open(second, { audit: new AuditLog(second), now: () => new Date(T) });
  const bdb = openDatabase(path);
  // b reads first (no unresolved operation), then a commits one, then b writes past the store's own check.
  bdb.exec("BEGIN");
  assert.equal(one(bdb, "SELECT count(*) FROM discard_operations WHERE workspace_id = ? AND state = 'open'", w), 0);
  a.journal.discards.begin(op(w));
  const late = raw(bdb, OPS, newId(), w, "discard", null, 99, "open", "none", 0, T, T);
  bdb.exec("ROLLBACK");
  assert.notEqual(late, "ok", "a write from a stale snapshot is refused (by SQLite's snapshot rule, before the index is reached)");
  assert.throws(() => bdb.prepare(OPS).run(newId(), w, "discard", null, 100, "open", "none", 0, T, T), /a new operation is new, open and unreleased/, "a fresh insert meets the insert guard first");
  // The second line: with the insert guard gone, the partial unique index alone refuses it (and a pending release too).
  bdb.exec("DROP TRIGGER discard_operation_new");
  assert.throws(() => bdb.prepare(OPS).run(newId(), w, "discard", null, 101, "open", "none", 0, T, T), /UNIQUE constraint failed: discard_operations\.workspace_id/, "the partial unique index");
  const w3 = a.workspace();
  const released = op(w3);
  a.journal.discards.begin(released);
  a.journal.discards.settle(released.id, () => "after");
  a.journal.discards.releaseIntent(released.id);
  assert.throws(() => bdb.prepare(OPS).run(newId(), w3, "discard", null, 102, "open", "none", 0, T, T), /UNIQUE constraint failed: discard_operations\.workspace_id/, "the index holds a pending release unresolved too");
  assert.equal(reasonOf(() => b.discards.begin(op(w))), "operation_busy", "the other connection's store answers operation_busy");
  assert.equal(one(a.db, "SELECT count(*) FROM discard_operations WHERE workspace_id = ? AND (state = 'open' OR release = 'pending')", w), 1);
  b.discards.begin(op(a.workspace()));
});

test("a file row: pending at insert, its digests of the pattern, reserved only with both reservation columns", () => {
  const { db, journal, workspace } = rig();
  const o = op(workspace(), { files: [file()] });
  journal.discards.begin(o);
  const ins = "INSERT INTO discard_operation_files (operation_id, file_id, path, before_digest, after_digest, bytes, state) VALUES (?, ?, ?, ?, ?, ?, ?)";
  for (const [label, args] of [
    ["not pending", [o.id, newId(), "p1", D("a"), D("b"), 1, "written"]],
    ["a bad digest", [o.id, newId(), "p2", "sha256:" + "A".repeat(64), D("b"), 1, "pending"]],
    ["over 1 MiB", [o.id, newId(), "p3", D("a"), D("b"), 1024 * 1024 + 1, "pending"]],
    ["a NUL in the path", [o.id, newId(), "p\u0000", D("a"), D("b"), 1, "pending"]],
    ["a second row for one path", [o.id, newId(), String(one(db, "SELECT path FROM discard_operation_files")), D("a"), D("b"), 1, "pending"]],
  ] as const) {
    assert.equal(raw(db, ins, ...(args as unknown as Val[])), "refused", label);
  }
  assert.equal(raw(db, "UPDATE discard_operation_files SET reserved_by = ? WHERE operation_id = ?", o.id, o.id), "refused", "a reservation only with the state");
});
