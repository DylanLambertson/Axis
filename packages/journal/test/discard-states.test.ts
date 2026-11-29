// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard journal's state machines (DC-4c; docs/design/discard-hunks.md sections 5, 9.4 and 10.1) are data: this file
// pins every state and every allowed change, so a state or a transition added without a decision here fails, and it
// checks that the schema's generated triggers allow exactly the table's changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "@axis/audit";
import { allowed, forbiddenChangeSql } from "../src/discard-states.js";
import { DISCARD_MIGRATION, FILE_STATES, FILE_TRANSITIONS, OPERATION_STATES, OPERATION_TRANSITIONS, RELEASE_STATES, RELEASE_TRANSITIONS, RESERVED_RETURN } from "../src/index.js";

test("every state and every allowed change is pinned: a new one needs a decision here", () => {
  assert.deepEqual([...OPERATION_STATES], ["open", "done", "partial", "reconciled"]);
  assert.deepEqual([...FILE_STATES], ["pending", "replacing", "written", "possibly_written", "not_applied", "uncertain", "reserved", "restored", "restore_uncertain"]);
  assert.deepEqual([...RELEASE_STATES], ["none", "pending", "done"]);
  assert.deepEqual(JSON.parse(JSON.stringify(OPERATION_TRANSITIONS)), { open: ["done", "partial", "reconciled"], done: [], partial: [], reconciled: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(FILE_TRANSITIONS)), {
    pending: ["replacing", "not_applied"],
    replacing: ["written", "possibly_written", "uncertain"],
    written: ["reserved"],
    possibly_written: ["reserved"],
    uncertain: ["reserved"],
    not_applied: [],
    reserved: ["restored", "restore_uncertain", "written", "possibly_written", "uncertain"],
    restored: [],
    restore_uncertain: ["reserved"], // section 10.2: restorable again with acceptUncertain
  });
  assert.deepEqual(JSON.parse(JSON.stringify(RELEASE_TRANSITIONS)), { none: ["pending"], pending: ["done"], done: [] });
  assert.deepEqual([...RESERVED_RETURN], ["written", "possibly_written", "uncertain", "restore_uncertain"]);
  // Every table names exactly its states as keys, and only its states as targets.
  for (const [table, states] of [[OPERATION_TRANSITIONS, OPERATION_STATES], [FILE_TRANSITIONS, FILE_STATES], [RELEASE_TRANSITIONS, RELEASE_STATES]] as const) {
    assert.deepEqual(Object.keys(table).sort(), [...states].sort());
    for (const to of Object.values(table).flat()) assert.ok((states as readonly string[]).includes(to as string));
  }
  assert.ok(Object.isFrozen(FILE_TRANSITIONS) && Object.values(FILE_TRANSITIONS).every((v) => Object.isFrozen(v)), "the tables cannot be changed at run time");
});

test("the generated trigger allows exactly the table's changes, for every pair of every table", () => {
  for (const [name, table, states] of [["operation", OPERATION_TRANSITIONS, OPERATION_STATES], ["file", FILE_TRANSITIONS, FILE_STATES], ["release", RELEASE_TRANSITIONS, RELEASE_STATES]] as const) {
    const db = openDatabase(":memory:");
    db.exec(`CREATE TABLE t (k INTEGER PRIMARY KEY, s TEXT NOT NULL);
      CREATE TRIGGER t_s BEFORE UPDATE OF s ON t WHEN ${forbiddenChangeSql(table as never, "s")} BEGIN SELECT RAISE(ABORT, 'no'); END;`);
    for (const from of states) {
      for (const to of states) {
        db.exec("DELETE FROM t");
        db.prepare("INSERT INTO t (k, s) VALUES (1, ?)").run(from);
        let ok = true;
        try {
          db.prepare("UPDATE t SET s = ? WHERE k = 1").run(to);
        } catch {
          ok = false;
        }
        assert.equal(ok, from === to || allowed(table as never, from as never, to as never), `${name}: ${from} -> ${to}`);
      }
    }
    db.close();
  }
});

test("the schema's triggers are built from the tables (the shipped SQL holds the generated conditions)", () => {
  const db = openDatabase(":memory:");
  db.exec("CREATE TABLE agent_workspaces (id TEXT PRIMARY KEY)");
  db.exec(DISCARD_MIGRATION.sql);
  const sql = (n: string): string => String((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(n) as { sql: string }).sql);
  assert.ok(sql("discard_operation_state").includes(forbiddenChangeSql(OPERATION_TRANSITIONS, "state")));
  assert.ok(sql("discard_file_state").includes(forbiddenChangeSql(FILE_TRANSITIONS, "state")));
  assert.ok(sql("discard_operation_release").includes(forbiddenChangeSql(RELEASE_TRANSITIONS, "release")));
  db.close();
});
