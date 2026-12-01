// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `axis.worktrees/1`'s discard methods (DC-4d; docs/design/discard-hunks.md section 2): each request schema at its bounds
// and refusals, the largest replies through the client's own validation (the envelope, then the method's response) and one
// value over refused, the closed reasons pinned.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DISCARD_HUNKS_REASONS, DISCARD_OPERATION_REASONS, DISCARD_OPERATIONS_REASONS, lookupMethod, lookupMethodIn, plannedContracts, RELEASE_BACKUP_REASONS, RESTORE_BACKUP_REASONS,
  responseEnvelopeSchema,
} from "../src/index.js";

const hex = (n: number, w = 64): string => n.toString(16).padStart(w, "0");
const FILE = (n: number): string => hex(n);
const HUNK = (i: number): string => `${i}:${hex(i, 16)}`;
const OP = "AAAAAAAAAAAAAAAAAAAAAA";
const HEAD = "a".repeat(40);
const spec = (m: string) => {
  const s = lookupMethod("axis.worktrees", 1, m);
  assert.ok(s !== undefined, m);
  return s;
};
const accepts = (m: string, v: unknown): boolean => spec(m).request.safeParse(v).success;
/** As the client checks an answer: the envelope, then the method's response schema. */
const answers = (m: string, result: unknown): boolean => responseEnvelopeSchema.safeParse({ v: 1, id: "r", ok: true, result }).success && spec(m).response.safeParse(result).success;

test("discardHunks: 1..200 files, 1..200 unique hunks each, at most 2,000 ids, acknowledged ones selected", () => {
  const item = (f: number, hunks: number, ack: string[] = []) => ({ fileId: FILE(f), versionId: hex(f + 1), hunkIds: Array.from({ length: hunks }, (_, i) => HUNK(i)), ...(ack.length ? { acknowledgedHunkIds: ack } : {}) });
  const req = (selection: unknown[]) => ({ id: "w1", head: HEAD, selection });
  assert.equal(accepts("discardHunks", req([item(1, 1)])), true);
  assert.equal(accepts("discardHunks", req([item(1, 2, [HUNK(1)])])), true, "an acknowledged hunk among the selected");
  assert.equal(accepts("discardHunks", req(Array.from({ length: 10 }, (_, f) => item(f, 200)))), true, "2,000 ids");
  for (const [label, sel] of [
    ["no file", []],
    ["201 files", Array.from({ length: 201 }, (_, f) => item(f, 1))],
    ["no hunk", [item(1, 0)]],
    ["201 hunks", [item(1, 201)]],
    ["2,001 ids", [...Array.from({ length: 10 }, (_, f) => item(f, 200)), item(10, 1)]],
    ["a file twice", [item(1, 1), item(1, 1)]],
    ["a hunk twice", [{ ...item(1, 1), hunkIds: [HUNK(0), HUNK(0)] }]],
    ["an acknowledged hunk not selected", [item(1, 1, [HUNK(5)])]],
    ["a path in place of an id", [{ ...item(1, 1), fileId: "src/a.ts" }]],
    ["an unknown key", [{ ...item(1, 1), path: "src/a.ts" }]],
  ] as const) {
    assert.equal(accepts("discardHunks", req(sel as unknown as unknown[])), false, label);
  }
  assert.equal(accepts("discardHunks", { ...req([item(1, 1)]), whole: true }), false, "no extra top-level key");
  const full = Array.from({ length: 10 }, (_, f) => item(f, 200));
  assert.equal(accepts("discardHunks", req([...full.slice(0, 9), item(9, 200, [HUNK(0)])])), false, "an acknowledgement counts toward the 2,000 ids");
});

test("restoreBackup, releaseBackup and the reads: ids of their exact form, acceptUncertain only true, a cursor opaque and bounded", () => {
  assert.equal(accepts("restoreBackup", { id: "w1", operationId: OP, fileIds: [FILE(1)] }), true);
  assert.equal(accepts("restoreBackup", { id: "w1", operationId: OP, fileIds: [FILE(1)], acceptUncertain: true }), true);
  assert.equal(accepts("restoreBackup", { id: "w1", operationId: OP, fileIds: [FILE(1)], path: "src/a.ts" }), false, "no extra key on a restore");
  for (const bad of [{ acceptUncertain: false }, { acceptUncertain: "true" }, { fileIds: [] }, { fileIds: [FILE(1), FILE(1)] }, { fileIds: Array.from({ length: 201 }, (_, i) => FILE(i)) }, { operationId: "../x" }, { operationId: "A".repeat(23) }]) {
    assert.equal(accepts("restoreBackup", { id: "w1", operationId: OP, fileIds: [FILE(1)], ...bad }), false, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(accepts("releaseBackup", { id: "w1", operationId: OP }), true);
  assert.equal(accepts("releaseBackup", { id: "w1", operationId: OP, force: true }), false);
  assert.equal(accepts("discardOperations", { id: "w1" }), true);
  assert.equal(accepts("discardOperations", { id: "w1", cursor: "eyJ3IjoidzEiLCJzIjo1fQ" }), true);
  for (const c of ["", "has space", "x".repeat(513), "a/b", "a=b"]) assert.equal(accepts("discardOperations", { id: "w1", cursor: c }), false, c.slice(0, 20));
  assert.equal(accepts("discardOperation", { id: "w1", operationId: OP }), true);
  assert.equal(accepts("discardOperation", { id: "w1", operationId: "x" }), false);
});

const summary = (n: number) => ({
  operationId: `${"B".repeat(20)}${String(n).padStart(2, "0")}`, kind: "discard" as const, state: "partial" as const, fileCount: 200,
  counts: { written: 100, possibly_written: 50, not_applied: 25, uncertain: 25 }, secretInBackup: true, release: "pending" as const,
});

test("the largest page and the largest detail pass the client's own validation; one value over is refused", () => {
  const page = { operations: Array.from({ length: 50 }, (_, i) => summary(i)), nextCursor: "x".repeat(512) };
  assert.equal(answers("discardOperations", page), true, "50 summaries and a cursor");
  assert.equal(answers("discardOperations", { ...page, operations: [...page.operations, summary(50)] }), false, "51 summaries");
  assert.equal(answers("discardOperations", { ...page, nextCursor: "x".repeat(513) }), false, "a cursor past 512");
  const files = Array.from({ length: 200 }, (_, i) => ({ fileId: FILE(i), state: "uncertain" as const, consistentWith: "neither" as const, observedAt: 1_000_000 + i }));
  const detail = { summary: { ...summary(1), counts: { uncertain: 200 } }, files };
  assert.equal(answers("discardOperation", detail), true, "200 files at 5 values each");
  assert.equal(answers("discardOperation", { ...detail, files: [...files, files[0]] }), false, "201 files");
  assert.equal(answers("discardOperation", { ...detail, files: [{ ...files[0], path: "src/a.ts" }] }), false, "no path in a detail");
  assert.equal(answers("discardOperation", { ...detail, summary: { ...summary(1), counts: { written: -1 } } }), false, "a count is non-negative");
  assert.equal(answers("discardOperation", { ...detail, summary: { ...summary(1), counts: { mystery: 1 } } }), false, "only the file states");
  const discarded = Array.from({ length: 200 }, (_, i) => ({ fileId: FILE(i), hunkIds: Array.from({ length: 10 }, (_, h) => HUNK(h)) }));
  assert.equal(answers("discardHunks", { operationId: OP, discarded, lostChange: discarded.map((d) => d.fileId), secretInBackup: false }), true);
  assert.equal(answers("discardHunks", { operationId: OP, discarded: [...discarded, discarded[0]], lostChange: [], secretInBackup: false }), false, "201 entries");
  // Two equal deep copies, not one object (or one array) twice: an aliased value is refused before the uniqueness check runs.
  assert.equal(answers("discardHunks", { operationId: OP, discarded: [discarded[0], { fileId: discarded[0]!.fileId, hunkIds: [...discarded[0]!.hunkIds] }], lostChange: [], secretInBackup: false }), false, "one file twice, within the size limit");
  assert.equal(answers("discardHunks", { operationId: OP, discarded: [discarded[0], { ...discarded[1] }], lostChange: [], secretInBackup: false }), true, "two files, each once");
  const over = discarded.map((d, i) => (i === 0 ? { ...d, hunkIds: [...d.hunkIds, HUNK(10)] } : d));
  assert.equal(answers("discardHunks", { operationId: OP, discarded: over, lostChange: [], secretInBackup: false }), false, "2,001 hunk ids discarded");
  assert.equal(answers("restoreBackup", { operationId: OP, restored: [FILE(1)], lostChange: [] }), true);
  assert.equal(answers("releaseBackup", { released: true }), true);
  assert.equal(answers("releaseBackup", { released: false }), false);
});

test("the closed reasons are pinned: a pending release is backup_released, workspace_not_ready is new, no core-only reason is on the wire", () => {
  assert.deepEqual(DISCARD_HUNKS_REASONS, {
    E_CONFLICT: ["head_moved", "not_head", "selection_stale", "changed", "not_hunk_discardable", "unsupported_conversion", "unsafe_path", "filtered_path", "symlink", "alias", "hard_link", "not_owned", "not_writable", "truncated_hunk", "run_active", "backup_refused", "backup_quota", "operation_busy", "workspace_not_ready", "untrusted"],
    E_NOT_FOUND: ["file_not_found"],
    E_INVALID_ARGUMENT: ["no_hunks"],
  });
  assert.deepEqual(RESTORE_BACKUP_REASONS, {
    E_CONFLICT: ["changed", "unsafe_path", "symlink", "alias", "hard_link", "not_owned", "not_writable", "run_active", "backup_missing", "backup_released", "already_restored", "not_applied", "uncertain_needs_decision", "operation_busy", "backup_quota", "workspace_not_ready", "untrusted"],
    E_NOT_FOUND: ["file_not_found", "operation_not_found"],
  });
  assert.deepEqual(RELEASE_BACKUP_REASONS, { E_CONFLICT: ["operation_busy", "workspace_not_ready"], E_NOT_FOUND: ["operation_not_found"] });
  assert.deepEqual(DISCARD_OPERATIONS_REASONS, { E_CONFLICT: ["workspace_not_ready"], E_INVALID_ARGUMENT: ["bad_cursor"] });
  assert.deepEqual(DISCARD_OPERATION_REASONS, { E_CONFLICT: ["workspace_not_ready"], E_NOT_FOUND: ["operation_not_found"] });
  const all = [DISCARD_HUNKS_REASONS, RESTORE_BACKUP_REASONS, RELEASE_BACKUP_REASONS, DISCARD_OPERATIONS_REASONS, DISCARD_OPERATION_REASONS].flatMap((t) => Object.values(t).flat());
  for (const coreOnly of ["journal_refused", "not_allowed", "release_pending"]) assert.equal(all.includes(coreOnly as never), false, coreOnly);
});

test("served, no longer planned, and their rows are pinned (lowering the release's tier fails here)", () => {
  const rows = ["discardHunks", "restoreBackup", "releaseBackup", "discardOperations", "discardOperation"].map((m) => {
    assert.equal(lookupMethodIn(plannedContracts, "axis.worktrees", 1, m), undefined, `${m}: not in the planned table`);
    const s = spec(m);
    return [m, s.sideEffect, s.tier, s.idempotency, s.timeoutMs];
  });
  assert.deepEqual(rows, [
    ["discardHunks", "write", 2, "required", 30_000],
    ["restoreBackup", "write", 2, "required", 30_000],
    ["releaseBackup", "destructive", 4, "required", 30_000],
    ["discardOperations", "read", 0, "none", 10_000],
    ["discardOperation", "read", 0, "none", 10_000],
  ]);
  assert.equal(typeof (spec("releaseBackup").request as { shape?: Record<string, unknown> }).shape?.["approval"], "object", "the release declares its approval reference");
  assert.notEqual(lookupMethod("axis.worktrees", 1, "finalise"), undefined, "the other methods stay served");
  assert.equal(spec("releaseBackup").approvalSpend, "in-handler", "the release spends its approval in its handler");
});

test("a reply is consistent: unique ids, counts that are the files, a restore naming its source, an observation only of an uncertain file", () => {
  const detail = (over: Record<string, unknown> = {}, files: unknown[] = [{ fileId: FILE(1), state: "written" }]) => ({ summary: { ...summary(1), fileCount: 1, counts: { written: 1 }, ...over }, files });
  assert.equal(answers("discardOperation", detail()), true);
  for (const [label, d] of [
    ["counts that are not the files", detail({ counts: { written: 2 } })],
    ["no file", detail({ fileCount: 0, counts: {} })],
    ["a discard naming a source", detail({ sourceOperationId: OP })],
    ["a restore naming none", detail({ kind: "restore" })],
    ["a restore's own file restored", detail({ kind: "restore", sourceOperationId: OP, counts: { restored: 1 } })],
    ["an observation of a written file", detail({}, [{ fileId: FILE(1), state: "written", consistentWith: "after", observedAt: 3 }])],
    ["half an observation", detail({}, [{ fileId: FILE(1), state: "uncertain", consistentWith: "after" }])],
    ["a file twice", detail({ fileCount: 2, counts: { written: 2 } }, [{ fileId: FILE(1), state: "written" }, { fileId: FILE(1), state: "written" }])],
  ] as const) {
    assert.equal(answers("discardOperation", d), false, label);
  }
  const one = [{ fileId: FILE(1), hunkIds: [HUNK(1)] }];
  assert.equal(answers("discardHunks", { operationId: OP, discarded: one, lostChange: [FILE(1)], secretInBackup: false }), true, "a lost change of a discarded file");
  assert.equal(answers("discardHunks", { operationId: OP, discarded: one, lostChange: [FILE(1), FILE(1)], secretInBackup: false }), false, "a lost change twice");
  assert.equal(answers("discardHunks", { operationId: OP, discarded: one, lostChange: [FILE(2)], secretInBackup: false }), false, "a lost change outside the discarded files");
  assert.equal(answers("discardHunks", { operationId: OP, discarded: [], lostChange: [], secretInBackup: false }), false, "nothing discarded");
  assert.equal(answers("restoreBackup", { operationId: OP, restored: [FILE(1)], lostChange: [FILE(1)] }), true, "a lost change of a restored file");
  assert.equal(answers("restoreBackup", { operationId: OP, restored: [FILE(1)], lostChange: [FILE(2)] }), false, "a lost change outside the restored files");
  assert.equal(answers("restoreBackup", { operationId: OP, restored: [], lostChange: [] }), false, "nothing restored");
  const ops = { operations: [summary(1), summary(2)] };
  assert.equal(answers("discardOperations", ops), true);
  assert.equal(answers("discardOperations", { operations: [summary(1), summary(1)] }), false, "one operation twice in a page");
  assert.equal(answers("discardOperations", { operations: [{ ...summary(1), fileCount: 199 }] }), false, "a summary whose counts are not its files");
  assert.equal(answers("discardOperation", detail({ kind: "restore", sourceOperationId: OP })), true, "a restore of another operation");
  assert.equal(answers("discardOperation", detail({ kind: "restore", sourceOperationId: summary(1).operationId })), false, "a restore that is its own source");
  assert.equal(answers("discardOperation", detail({ fileCount: 2, counts: { written: 2 } })), false, "fewer files than the summary counts");
  assert.equal(answers("discardOperation", detail({ counts: { uncertain: 1 } })), false, "a file listed in a state the counts do not have");
  assert.equal(answers("restoreBackup", { operationId: OP, restored: [FILE(1), FILE(1)], lostChange: [] }), false, "a file restored twice");
  assert.equal(answers("discardOperation", detail({ fileCount: 1, counts: { reserved: 1 } }, [{ fileId: FILE(1), state: "reserved", consistentWith: "after", observedAt: 3 }])), true, "a reserved file keeps its observation");
  // The observed set, both ways, for every state: only the journal's three keep an observation.
  for (const state of ["pending", "replacing", "written", "possibly_written", "not_applied", "uncertain", "reserved", "restored", "restore_uncertain"]) {
    const observed = ["uncertain", "reserved", "restore_uncertain"].includes(state);
    assert.equal(answers("discardOperation", detail({ fileCount: 1, counts: { [state]: 1 } }, [{ fileId: FILE(1), state, consistentWith: "after", observedAt: 3 }])), observed, `${state} observed`);
    assert.equal(answers("discardOperation", detail({ fileCount: 1, counts: { [state]: 1 } }, [{ fileId: FILE(1), state }])), true, `${state} without an observation`);
  }
});
