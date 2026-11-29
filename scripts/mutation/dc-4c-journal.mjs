// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the discard journal (DC-4c, schema v22): the state tables, the generated schema lines, the store's writes
// and the reads, over the compiled files of @axis/journal.
//
//   npm run build && node scripts/mutation/dc-4c-journal.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
// The migration hash pin (test/migration-pins.test.ts) is NOT in the lists: it catches any edit to the SQL and so proves
// nothing about behaviour. Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const J = `${root}/packages/journal/dist`;
const F = { st: `${J}/src/discard-states.js`, s: `${J}/src/schema-discard.js`, w: `${J}/src/discard-store.js`, r: `${J}/src/discard-reads.js` };
const ALL = ["discard-states", "discard-store", "discard-reads", "discard-restore", "discard-schema-lines", "migration-discard"].map((n) => `${J}/test/${n}.test.js`);
const T = { st: ALL, s: ALL, w: ALL, r: ALL };
const OWN = (c) => `\${OWN("${c}")}`;
const M = [
  // The state tables.
  ["st", "an extra transition out of not_applied", 'not_applied: Object.freeze([]),', 'not_applied: Object.freeze(["reserved"]),'],
  ["st", "restore_uncertain made terminal", 'restore_uncertain: Object.freeze(["reserved"]),', "restore_uncertain: Object.freeze([]),"],
  // The schema's lines.
  ["s", "the partial index without the pending release", "WHERE state = 'open' OR release = 'pending';\n    CREATE INDEX discard_by_workspace", "WHERE state = 'open';\n    CREATE INDEX discard_by_workspace"],
  ["s", "the insert guard without the unresolved workspace", "\n                     OR (workspace_id = NEW.workspace_id AND (state = 'open' OR release = 'pending')))", ")"],
  ["s", "the sequence not bound", " OR NEW.seq IS NOT ${SEQUENCE}", ""],
  ["s", "a restore of a released source", "AND s.workspace_id = NEW.workspace_id AND s.release = 'none'))", "AND s.workspace_id = NEW.workspace_id))"],
  ["s", "terminal with a pending or replacing file", "        OR (NEW.state <> OLD.state AND EXISTS (SELECT 1 FROM discard_operation_files WHERE operation_id = NEW.id AND state IN ('pending', 'replacing')))\n", ""],
  ["s", "done with a file not written", "        OR (NEW.state = 'done' AND OLD.state <> 'done' AND EXISTS (SELECT 1 FROM discard_operation_files WHERE operation_id = NEW.id AND state <> 'written'))\n", ""],
  ["s", "terminal while holding a reservation", "        OR (NEW.state <> 'open' AND EXISTS (SELECT 1 FROM discard_operation_files WHERE reserved_by = NEW.id))\n", ""],
  ["s", "a file row beyond the declared count", "\n        OR (SELECT count(*) FROM discard_operation_files WHERE operation_id = NEW.operation_id) + 1 > (SELECT file_count FROM discard_operations WHERE id = NEW.operation_id)", ""],
  ["s", "a file row beyond the declared bytes", "\n        OR (SELECT coalesce(sum(bytes), 0) FROM discard_operation_files WHERE operation_id = NEW.operation_id) + NEW.bytes > (SELECT bytes FROM discard_operations WHERE id = NEW.operation_id)", ""],
  ["s", "ending without the declared file rows", "(SELECT count(*) FROM discard_operation_files WHERE operation_id = NEW.id) <> NEW.file_count", "0"],
  ["s", "a release beside another unresolved operation", "\n           OR EXISTS (SELECT 1 FROM discard_operations x WHERE x.workspace_id = NEW.workspace_id AND x.id <> NEW.id AND (x.state = 'open' OR x.release = 'pending'))", ""],
  ["s", "lost changes after the end", " OR OLD.state <> 'open'\n", "\n"],
  ["s", "a restore of a retained discard pruned alone", "ELSE (SELECT ${UNIT(\"s\")} FROM discard_operations s WHERE s.id = ${o}.source_operation_id) END", "ELSE 1 END"],
  ["s", "an unreleased discard pruned", "AND ${d}.release = 'done'\n", "AND (${d}.release = 'done' OR ${d}.bytes = 0)\n"],
  ["s", "a reservation from another origin", "NEW.reserved_from IS NOT OLD.state OR ", ""],
  ["s", "neither reserved", " OR OLD.consistent_with IS 'neither'", ""],
  ["s", "a reservation of a file the restore does not hold", "\n              OR NOT EXISTS (SELECT 1 FROM discard_operation_files own WHERE own.operation_id = NEW.reserved_by AND own.file_id = NEW.file_id)", ""],
  ["s", "a restore writing a file it did not reserve", "AND NOT EXISTS (SELECT 1 FROM discard_operation_files src WHERE src.reserved_by = NEW.operation_id AND src.file_id = NEW.file_id AND src.state = 'reserved'))", "AND 0)"],
  ["s", "restored without the restore having written it", "(NEW.state = 'restored' AND ${OWN_STATE} = 'written')", "(NEW.state = 'restored')"],
  ["s", "restore_uncertain from an own not_applied", "(NEW.state = 'restore_uncertain' AND ${OWN_STATE} IN ('possibly_written', 'uncertain'))", "(NEW.state = 'restore_uncertain')"],
  ["s", "the observation trigger on its columns only", "BEFORE UPDATE OF state, consistent_with, observed_at ON discard_operation_files", "BEFORE UPDATE OF consistent_with, observed_at ON discard_operation_files"],
  ["s", "an end without the restore's own observation", `THEN NOT (NEW.consistent_with IS ${OWN("consistent_with")} AND NEW.observed_at IS ${OWN("observed_at")})`, "THEN 0"],
  ["s", "a back that changes the observation", "AND ${OWN_STATE} = 'not_applied'\n          THEN NOT (NEW.consistent_with IS OLD.consistent_with AND NEW.observed_at IS OLD.observed_at)", "AND ${OWN_STATE} = 'not_applied'\n          THEN 0"],
  ["s", "an observation at any number", "AND NEW.observed_at IS ${SEQUENCE})", ")"],
  // The store.
  ["w", "settle classifies a pending file by observing it", 'if (f.state === "pending") {', "if (false) {"],
  ["w", "done whatever the files", 'const to = unwritten === 0 ? "done" : "partial";', 'const to = "done";'],
  ["w", "reserve of a not_applied file", 'if (from === "not_applied")\n                    throw conflict("not_applied");', ""],
  ["w", "reserve of neither", 'if (seen.c === "neither")', "if (false)"],
  ["w", "a lost change at any step", 'if (lostChange === true && to !== "written" && to !== "possibly_written")', "if (false)"],
  ["w", "duplicate files in one operation", "if (new Set(files.map((f) => f[0])).size !== files.length || new Set(files.map((f) => f[1])).size !== files.length)", "if (false)"],
  ["w", "an end that keeps the old observation", "reserved_by = NULL, consistent_with = ?, observed_at = ? WHERE operation_id = ? AND file_id = ? AND reserved_by = ?\").run(outcome, r.cw, r.oa,", "reserved_by = NULL WHERE operation_id = ? AND file_id = ? AND reserved_by = ?\").run(outcome,"],
  ["w", "the store's own busy check", "if (this.#db.prepare(\"SELECT 1 FROM discard_operations WHERE workspace_id = ? AND (state = 'open' OR release = 'pending')\").get(op.workspaceId) !== undefined)\n                throw conflict(\"operation_busy\");", ""],
  // The reads.
  ["r", "a dead blob counted live", "WHERE id = ? AND release <> 'done'\").get(opId)", "WHERE id = ?\").get(opId)"],
  ["r", "a cursor in another spelling", "if (encodeCursor(workspaceId, s) !== cursor)\n        throw badCursor();", ""],
  ["r", "a cursor of another workspace", "if (w !== workspaceId || ", "if (", "equivalent: the canonical-spelling check re-encodes under the caller's workspace and refuses any other w"],
  ["r", "no page bound on a list", "if (!Number.isSafeInteger(limit) || limit < 1 || limit > DISCARD_PAGE_MAX)\n", "if (!Number.isSafeInteger(limit) || limit < 1)\n"],
  ["r", "no page bound on the unresolved list", "limit < 1 || limit > DISCARD_PAGE_MAX || !Number.isSafeInteger(after)", "limit < 1 || !Number.isSafeInteger(after)"],
  ["r", "a unit pruned with a restore holding bytes", "AND (r.state = 'open' OR r.release = 'pending' OR (r.bytes > 0 AND r.release <> 'done')))", "AND 0)"],
];
runMutants({ root, files: F, tests: T, mutants: M });
