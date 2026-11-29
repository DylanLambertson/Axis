// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import type { Migration } from "@axis/audit";
import { CONSISTENT_WITH, FILE_STATES, FILE_TRANSITIONS, forbiddenChangeSql, OPERATION_STATES, OPERATION_TRANSITIONS, RELEASE_STATES, RELEASE_TRANSITIONS, RESERVED_RETURN, sqlIn } from "./discard-states.js";
import { SQL_RULES } from "./schema-pages.js";

/*
 * The discard journal (ticket DC-4c; docs/design/discard-hunks.md sections 5, 9 and 10): schema version 22, forward-only.
 * Rows only: the backup BYTES are blob files in the daemon's backup store, published before these rows (section 9.1).
 *
 * - `discard_operations`: one discard or restore. At most one UNRESOLVED operation per workspace (open, or its release
 *   pending), by a partial unique index. A restore names its source discard in the same workspace. The release is once and
 *   forward only, only for a terminal operation; a released operation holds no bytes.
 * - `discard_operation_files`: one file of an operation, with its JOURNAL-PRIVATE path (never on the wire, in an audit row or
 *   a log), its before and after digests, its blob size and its state. `reserved` only on a discard's file, by an open
 *   restore of that discard, and it goes back only to the state it was reserved from.
 * - `discard_sequence`: the journal sequence of operations and observations (`observedAt`), never reused after pruning.
 * - Every state change is checked by triggers built from the transition tables of `discard-states.ts`. INSERT OR REPLACE
 *   and UPDATE OR REPLACE are refused by the insert and release triggers before any conflict resolution: an existing id,
 *   sequence, file or path, or another unresolved operation of the workspace. So the partial unique index, kept as the
 *   second line, is never resolved by deleting a row, with or without foreign keys.
 * - The schema's lines guard against a buggy writer, not a hostile holder of the database handle: `DROP TRIGGER` and
 *   `PRAGMA writable_schema` work on that handle (RR-119).
 * - Every operation's sequence and every observation's `observed_at` is the sequence's current value, so a raw insert
 *   cannot take a later number and break every later `begin()`. (A raw writer can still reuse the number the sequence
 *   last gave, without advancing it: cosmetic, as nothing orders by `observed_at` across rows.) An operation takes no
 *   file row beyond the count and bytes it declared, and ends only with exactly those.
 * - A reservation ends only with its restore's own outcome for that file: `restored` when the restore wrote it,
 *   `restore_uncertain` when it possibly wrote it or was settled uncertain, back to its origin when not applied.
 * - Bounds: 200 files per operation, 16 MiB per operation, 1 MiB per file, 10,000 operations per workspace.
 */

const { time } = SQL_RULES;
const id22 = (c: string): string => `length(${c}) = 22 AND ${c} NOT GLOB '*[^A-Za-z0-9_-]*'`;
const digest = (c: string): string => `length(${c}) = 71 AND substr(${c}, 1, 7) = 'sha256:' AND substr(${c}, 8) NOT GLOB '*[^0-9a-f]*'`;
/** A fixed message, never caller data; a quote in it would end the SQL string, so none is allowed. */
const abort = (msg: string): string => {
  if (msg.includes("'")) throw new Error("a trigger message holds no quote");
  return `BEGIN SELECT RAISE(ABORT, '${msg}'); END;`;
};

export const DISCARD_LIMITS = Object.freeze({
  filesPerOperation: 200,
  operationBytes: 16 * 1024 * 1024,
  fileBytes: 1024 * 1024,
  operationsPerWorkspace: 10_000,
  hunksPerOperation: 100_000,
  pathChars: 4096,
});
const L = DISCARD_LIMITS;
/** The reserving restore's own state for the file a source row names (OLD side of an update). */
const OWN_STATE = "(SELECT own.state FROM discard_operation_files own WHERE own.operation_id = OLD.reserved_by AND own.file_id = OLD.file_id)";
/** The reserving restore's own observation of that file (OLD side of an update). */
const OWN = (col: string): string => `(SELECT own.${col} FROM discard_operation_files own WHERE own.operation_id = OLD.reserved_by AND own.file_id = OLD.file_id)`;
const SEQUENCE = "(SELECT n FROM discard_sequence WHERE id = 1)";
/**
 * 1 when the discard `d` heads a prunable UNIT (section 9.4): terminal and released, and every restore of it terminal and
 * holding no bytes (none, or released). The same rule as `DiscardReads.pruneOldestUnit`.
 */
const UNIT = (d: string): string =>
  `(${d}.kind = 'discard' AND ${d}.state <> 'open' AND ${d}.release = 'done'
     AND NOT EXISTS (SELECT 1 FROM discard_operations r WHERE r.source_operation_id = ${d}.id
                       AND (r.state = 'open' OR r.release = 'pending' OR (r.bytes > 0 AND r.release <> 'done'))))`;
/**
 * 1 when the row `o` may be deleted: a restore only while its source heads a prunable unit, a discard only as the head of
 * one with its restores already gone. Pruning deletes a unit's restores first, then its discard, in one transaction.
 * Compared with `IS NOT 1`, so a missing source (NULL) never allows a delete.
 */
const PRUNABLE = (o: string): string =>
  `(CASE WHEN ${o}.kind = 'discard' THEN ${UNIT(o)} AND NOT EXISTS (SELECT 1 FROM discard_operations r WHERE r.source_operation_id = ${o}.id)
         ELSE (SELECT ${UNIT("s")} FROM discard_operations s WHERE s.id = ${o}.source_operation_id) END)`;

export const DISCARD_MIGRATION: Migration = {
  version: 22,
  sql: `
    CREATE TABLE discard_sequence (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      n  INTEGER NOT NULL CHECK (n >= 0)
    ) STRICT;
    INSERT INTO discard_sequence (id, n) VALUES (1, 0);
    CREATE TRIGGER discard_sequence_forward BEFORE UPDATE ON discard_sequence WHEN NEW.n <= OLD.n OR NEW.id <> OLD.id
      ${abort("the discard sequence only moves forward")}
    CREATE TRIGGER discard_sequence_kept BEFORE DELETE ON discard_sequence ${abort("the discard sequence is kept")}
    CREATE TRIGGER discard_sequence_once BEFORE INSERT ON discard_sequence ${abort("the discard sequence has one row")}

    CREATE TABLE discard_operations (
      id                  TEXT PRIMARY KEY CHECK (${id22("id")}),
      workspace_id        TEXT NOT NULL REFERENCES agent_workspaces(id),
      kind                TEXT NOT NULL CHECK (kind IN ('discard', 'restore')),
      source_operation_id TEXT REFERENCES discard_operations(id),
      seq                 INTEGER NOT NULL UNIQUE CHECK (seq >= 1),
      state               TEXT NOT NULL CHECK (state IN ${sqlIn(OPERATION_STATES)}),
      release             TEXT NOT NULL CHECK (release IN ${sqlIn(RELEASE_STATES)}),
      secret_in_backup    INTEGER NOT NULL CHECK (secret_in_backup IN (0, 1)),
      file_count          INTEGER NOT NULL CHECK (file_count BETWEEN 1 AND ${L.filesPerOperation}),
      hunk_count          INTEGER NOT NULL CHECK (hunk_count BETWEEN 1 AND ${L.hunksPerOperation}),
      bytes               INTEGER NOT NULL CHECK (bytes BETWEEN 0 AND ${L.operationBytes}),
      lost_change_count   INTEGER NOT NULL CHECK (lost_change_count BETWEEN 0 AND ${L.filesPerOperation}),
      created_at          TEXT NOT NULL CHECK (${time("created_at")}),
      updated_at          TEXT NOT NULL CHECK (${time("updated_at")}),
      CHECK ((kind = 'restore') = (source_operation_id IS NOT NULL)),
      CHECK (release = 'none' OR state <> 'open'),
      CHECK (release <> 'done' OR bytes = 0)
    ) STRICT;
    CREATE UNIQUE INDEX discard_one_unresolved ON discard_operations (workspace_id) WHERE state = 'open' OR release = 'pending';
    CREATE INDEX discard_by_workspace ON discard_operations (workspace_id, seq);
    CREATE INDEX discard_by_source ON discard_operations (source_operation_id) WHERE source_operation_id IS NOT NULL;
    CREATE INDEX discard_unresolved_by_seq ON discard_operations (seq) WHERE state = 'open' OR release = 'pending';

    CREATE TRIGGER discard_operation_new BEFORE INSERT ON discard_operations
      WHEN NEW.state <> 'open' OR NEW.release <> 'none' OR NEW.lost_change_count <> 0 OR NEW.seq IS NOT ${SEQUENCE}
        OR EXISTS (SELECT 1 FROM discard_operations WHERE id = NEW.id OR seq = NEW.seq
                     OR (workspace_id = NEW.workspace_id AND (state = 'open' OR release = 'pending')))
        OR (SELECT count(*) FROM discard_operations WHERE workspace_id = NEW.workspace_id) >= ${L.operationsPerWorkspace}
        OR (NEW.kind = 'restore' AND NOT EXISTS (SELECT 1 FROM discard_operations s
              WHERE s.id = NEW.source_operation_id AND s.kind = 'discard' AND s.workspace_id = NEW.workspace_id AND s.release = 'none'))
      ${abort("a new operation is new, open and unreleased, within the history bound, and a restore names an unreleased discard of its workspace")}
    CREATE TRIGGER discard_operation_fixed BEFORE UPDATE OF id, workspace_id, kind, source_operation_id, seq, secret_in_backup, file_count, hunk_count, created_at ON discard_operations
      ${abort("the operation identity and counts are fixed")}
    CREATE TRIGGER discard_operation_state BEFORE UPDATE OF state ON discard_operations
      WHEN ${forbiddenChangeSql(OPERATION_TRANSITIONS, "state")}
        OR (NEW.state <> OLD.state AND EXISTS (SELECT 1 FROM discard_operation_files WHERE operation_id = NEW.id AND state IN ('pending', 'replacing')))
        OR (NEW.state = 'done' AND OLD.state <> 'done' AND EXISTS (SELECT 1 FROM discard_operation_files WHERE operation_id = NEW.id AND state <> 'written'))
        OR (NEW.state <> 'open' AND EXISTS (SELECT 1 FROM discard_operation_files WHERE reserved_by = NEW.id))
        OR (OLD.state = 'open' AND NEW.state <> 'open' AND (
              (SELECT count(*) FROM discard_operation_files WHERE operation_id = NEW.id) <> NEW.file_count
           OR (SELECT coalesce(sum(bytes), 0) FROM discard_operation_files WHERE operation_id = NEW.id) <> NEW.bytes))
      ${abort("the operation state change is not allowed")}
    CREATE TRIGGER discard_operation_release BEFORE UPDATE OF release ON discard_operations
      WHEN ${forbiddenChangeSql(RELEASE_TRANSITIONS, "release")}
        OR (NEW.release = 'pending' AND OLD.release = 'none' AND (
              EXISTS (SELECT 1 FROM discard_operation_files WHERE operation_id = NEW.id AND state = 'reserved')
           OR EXISTS (SELECT 1 FROM discard_operations r WHERE r.source_operation_id = NEW.id AND r.state = 'open')
           OR EXISTS (SELECT 1 FROM discard_operations x WHERE x.workspace_id = NEW.workspace_id AND x.id <> NEW.id AND (x.state = 'open' OR x.release = 'pending'))))
      ${abort("a release is not allowed")}
    CREATE TRIGGER discard_operation_lost BEFORE UPDATE OF lost_change_count ON discard_operations
      WHEN NEW.lost_change_count < OLD.lost_change_count OR NEW.lost_change_count > NEW.file_count OR OLD.state <> 'open'
      ${abort("lost changes are only counted up, once per file, while the operation is open")}
    CREATE TRIGGER discard_operation_bytes BEFORE UPDATE OF bytes ON discard_operations
      WHEN NEW.bytes <> OLD.bytes AND NOT (NEW.bytes = 0 AND NEW.release = 'done' AND OLD.release = 'pending')
      ${abort("the operation bytes leave only at its release")}

    CREATE TRIGGER discard_operation_pruned BEFORE DELETE ON discard_operations
      WHEN ${PRUNABLE("OLD")} IS NOT 1
      ${abort("only a prunable unit is pruned, its restores first")}

    CREATE TABLE discard_operation_files (
      operation_id    TEXT NOT NULL REFERENCES discard_operations(id),
      file_id         TEXT NOT NULL CHECK (${id22("file_id")}),
      path            TEXT NOT NULL CHECK (instr(path, char(0)) = 0 AND length(path) BETWEEN 1 AND ${L.pathChars}),
      before_digest   TEXT NOT NULL CHECK (${digest("before_digest")}),
      after_digest    TEXT NOT NULL CHECK (${digest("after_digest")}),
      bytes           INTEGER NOT NULL CHECK (bytes BETWEEN 0 AND ${L.fileBytes}),
      state           TEXT NOT NULL CHECK (state IN ${sqlIn(FILE_STATES)}),
      reserved_from   TEXT CHECK (reserved_from IS NULL OR reserved_from IN ${sqlIn(RESERVED_RETURN)}),
      reserved_by     TEXT REFERENCES discard_operations(id),
      consistent_with TEXT CHECK (consistent_with IS NULL OR consistent_with IN ${sqlIn(CONSISTENT_WITH)}),
      observed_at     INTEGER CHECK (observed_at IS NULL OR observed_at >= 1),
      CHECK ((state = 'reserved') = (reserved_from IS NOT NULL AND reserved_by IS NOT NULL)),
      CHECK ((consistent_with IS NULL) = (observed_at IS NULL)),
      PRIMARY KEY (operation_id, file_id),
      UNIQUE (operation_id, path)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX discard_files_by_reserver ON discard_operation_files (reserved_by) WHERE reserved_by IS NOT NULL;

    CREATE TRIGGER discard_file_new BEFORE INSERT ON discard_operation_files
      WHEN NEW.state <> 'pending' OR NEW.reserved_by IS NOT NULL OR NEW.consistent_with IS NOT NULL
        OR EXISTS (SELECT 1 FROM discard_operation_files WHERE operation_id = NEW.operation_id AND (file_id = NEW.file_id OR path = NEW.path))
        OR NOT EXISTS (SELECT 1 FROM discard_operations WHERE id = NEW.operation_id AND state = 'open')
        OR (SELECT count(*) FROM discard_operation_files WHERE operation_id = NEW.operation_id) >= ${L.filesPerOperation}
        OR (SELECT count(*) FROM discard_operation_files WHERE operation_id = NEW.operation_id) + 1 > (SELECT file_count FROM discard_operations WHERE id = NEW.operation_id)
        OR (SELECT coalesce(sum(bytes), 0) FROM discard_operation_files WHERE operation_id = NEW.operation_id) + NEW.bytes > (SELECT bytes FROM discard_operations WHERE id = NEW.operation_id)
      ${abort("a new file is pending, of an open operation, within its bound")}
    CREATE TRIGGER discard_file_pruned BEFORE DELETE ON discard_operation_files
      WHEN (SELECT ${PRUNABLE("o")} FROM discard_operations o WHERE o.id = OLD.operation_id) IS NOT 1
      ${abort("a file row leaves only with its prunable operation")}
    CREATE TRIGGER discard_file_fixed BEFORE UPDATE OF operation_id, file_id, path, before_digest, after_digest, bytes ON discard_operation_files
      ${abort("the file identity, path, digests and size are fixed")}
    CREATE TRIGGER discard_file_state BEFORE UPDATE OF state ON discard_operation_files
      WHEN ${forbiddenChangeSql(FILE_TRANSITIONS, "state")}
        OR (OLD.state = 'reserved' AND NEW.state IN ${sqlIn(RESERVED_RETURN)} AND NEW.state <> 'restore_uncertain' AND NEW.state <> OLD.reserved_from)
        OR (NEW.state = 'reserved' AND (NEW.reserved_from IS NOT OLD.state OR OLD.consistent_with IS 'neither'
              OR NOT EXISTS (SELECT 1 FROM discard_operation_files own WHERE own.operation_id = NEW.reserved_by AND own.file_id = NEW.file_id)))
        OR (NEW.state = 'replacing' AND (SELECT kind FROM discard_operations WHERE id = NEW.operation_id) = 'restore'
              AND NOT EXISTS (SELECT 1 FROM discard_operation_files src WHERE src.reserved_by = NEW.operation_id AND src.file_id = NEW.file_id AND src.state = 'reserved'))
        OR (OLD.state = 'replacing' AND NEW.state = 'uncertain' AND NEW.consistent_with IS NULL)
        OR (NEW.state = 'reserved' AND NOT EXISTS (SELECT 1 FROM discard_operations o JOIN discard_operations r ON r.id = NEW.reserved_by
              WHERE o.id = NEW.operation_id AND o.kind = 'discard' AND o.state <> 'open' AND o.release = 'none'
                AND r.kind = 'restore' AND r.state = 'open' AND r.source_operation_id = o.id))
        OR (OLD.state = 'reserved' AND NOT EXISTS (SELECT 1 FROM discard_operations r WHERE r.id = OLD.reserved_by AND r.state = 'open'))
        OR (OLD.state = 'reserved' AND NEW.state <> 'reserved' AND NOT (
              (NEW.state = 'restored' AND ${OWN_STATE} = 'written')
           OR (NEW.state = 'restore_uncertain' AND ${OWN_STATE} IN ('possibly_written', 'uncertain'))
           OR (NEW.state = OLD.reserved_from AND ${OWN_STATE} = 'not_applied')))
      ${abort("the file state change is not allowed")}
    CREATE TRIGGER discard_file_reservation BEFORE UPDATE OF reserved_from, reserved_by ON discard_operation_files
      WHEN NOT ((NEW.state = 'reserved' AND OLD.state <> 'reserved') OR (OLD.state = 'reserved' AND NEW.state <> 'reserved'))
      ${abort("a reservation is set and cleared only with the state")}
    CREATE TRIGGER discard_file_observation BEFORE UPDATE OF state, consistent_with, observed_at ON discard_operation_files
      WHEN CASE
        WHEN OLD.state = 'replacing' AND NEW.state = 'uncertain'
          THEN NOT (OLD.consistent_with IS NULL AND NEW.consistent_with IS NOT NULL AND NEW.observed_at IS ${SEQUENCE})
        WHEN OLD.state = 'reserved' AND NEW.state <> 'reserved' AND ${OWN_STATE} = 'not_applied'
          THEN NOT (NEW.consistent_with IS OLD.consistent_with AND NEW.observed_at IS OLD.observed_at)
        WHEN OLD.state = 'reserved' AND NEW.state <> 'reserved'
          THEN NOT (NEW.consistent_with IS ${OWN("consistent_with")} AND NEW.observed_at IS ${OWN("observed_at")})
        ELSE NOT (NEW.consistent_with IS OLD.consistent_with AND NEW.observed_at IS OLD.observed_at)
      END
      ${abort("an observation is set when a file is settled uncertain, taken from the restore that ends its reservation, and otherwise kept")}
  `,
};
