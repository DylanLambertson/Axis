// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard methods at the daemon (DC-4d; docs/design/discard-hunks.md sections 2 and 10.4): every core reason maps to
// exactly one wire answer, each method answers only its own reasons, the answer reaches a client through the daemon's
// real pipeline with its reason and a fixed message, the reply schema accepts every state the real journal produces,
// the policy rows are pinned, and none of the methods is served yet (DC-4f serves them together).
import { test } from "node:test";
import assert from "node:assert/strict";
import { AxisError } from "@axis/audit";
import { Daemon, MemoryIdempotencyStore, memoryPair, protocolRegistry, type ContractRegistry } from "@axis/daemon";
import { OPERATION_ID } from "@axis/journal";
import { DISCARD_HUNKS_REASONS, DISCARD_OPERATION_REASONS, DISCARD_OPERATIONS_REASONS, discardOperationIdSchema, discardOperationResponseSchema, lookupMethodIn, plannedContracts, RELEASE_BACKUP_REASONS, RESTORE_BACKUP_REASONS } from "@axis/protocol";
import { discardError } from "../src/discard/errors.js";
import { CORE_REASONS, CORE_TO_WIRE, toWire } from "../src/discard/wire.js";
import { PLUGIN_DENY_METHODS } from "../src/policy/plugin-rules.js";
import { WEB_ALLOWED } from "../src/policy/rule-table-policy.js";
import { InMemoryTrustRegistry, RuleTablePolicy } from "../src/index.js";
import { PLANNED_RULES } from "../src/policy/index.js";
import { Client } from "./approvals-rig.js";
import { C as FILES, setup, verifier } from "./files-pipeline-rig.js";
import { skip } from "./files-admission-rig.js";
import { coreRig, D } from "./discard-core-rig.js";

const METHODS = ["discardHunks", "restoreBackup", "releaseBackup", "discardOperations", "discardOperation"] as const;
const WIRE = [DISCARD_HUNKS_REASONS, RESTORE_BACKUP_REASONS, RELEASE_BACKUP_REASONS, DISCARD_OPERATIONS_REASONS, DISCARD_OPERATION_REASONS];
const wireReasons = new Set(WIRE.flatMap((t) => Object.values(t).flat() as string[]));
/** Wire reasons no core reason produces: DC-4e's and DC-4f's handlers answer them from the review, the path adapter, the scanner and the runs. */
const HANDLER_ONLY = ["head_moved", "not_head", "selection_stale", "not_hunk_discardable", "unsupported_conversion", "unsafe_path", "filtered_path", "symlink", "alias", "hard_link", "not_owned", "not_writable", "truncated_hunk", "run_active", "backup_refused", "no_hunks"];

test("every core reason maps to exactly one wire answer, and every wire reason is the core's or a named handler's", () => {
  for (const r of CORE_REASONS) {
    const w = CORE_TO_WIRE[r];
    assert.ok(w !== undefined, r);
    if (w.code === "E_INTERNAL") assert.equal(w.reason, undefined, `${r}: a defect is bare`);
    else assert.ok(wireReasons.has(w.reason as string), `${r} -> ${w.reason}: a reason the protocol names`);
  }
  assert.deepEqual([CORE_TO_WIRE.journal_refused.code, CORE_TO_WIRE.not_allowed.code], ["E_INTERNAL", "E_INTERNAL"]);
  assert.deepEqual(CORE_TO_WIRE.release_pending, { code: "E_CONFLICT", reason: "backup_released" }, "gone or going is one answer");
  const fromCore = new Set(Object.values(CORE_TO_WIRE).flatMap((w) => (w.reason === undefined ? [] : [w.reason])));
  for (const r of wireReasons) assert.ok(fromCore.has(r) || HANDLER_ONLY.includes(r), `${r}: from the core or a named handler`);
});

test("each method answers only its own reasons with a fixed message; a defect is bare and counted once; codes are read once", () => {
  const defects: string[] = [];
  const onDefect = (k: string): void => void defects.push(k);
  const w = toWire("restoreBackup", discardError("release_pending"), onDefect);
  assert.deepEqual([w.code, w.message, w.details], ["E_CONFLICT", "The discard was refused", { reason: "backup_released" }]);
  assert.equal(toWire("restoreBackup", new AxisError("E_CONFLICT", "x", { reason: "head_moved" }), onDefect).code, "E_INTERNAL", "head_moved is not a restore's reason");
  assert.equal(toWire("discardHunks", new AxisError("E_CONFLICT", "a handler's own words /home/u/secret", { reason: "head_moved" })).message, "The discard was refused", "a handler's own message never passes");
  assert.equal(toWire("restoreBackup", discardError("backup_quota")).details?.["reason"], "backup_quota", "a restore at the history bound");
  assert.equal(toWire("discardOperations", discardError("backup_quota"), onDefect).code, "E_INTERNAL", "a core reason that is not this method's is a defect");
  assert.equal(toWire("releaseBackup", discardError("backup_released")).code, "E_INTERNAL", "the release answers its own table, not the restore's");
  assert.deepEqual(toWire("releaseBackup", discardError("operation_busy")).details, { reason: "operation_busy" });
  assert.equal(toWire("discardHunks", new AxisError("E_NOT_FOUND", "x", { reason: "head_moved" })).code, "E_INTERNAL", "a handler reason under the wrong code is a defect");
  assert.deepEqual(toWire("discardHunks", new AxisError("E_CONFLICT", "x", { reason: "head_moved" })).details, { reason: "head_moved" }, "and under its own code it passes");
  for (const r of ["journal_refused", "not_allowed"] as const) {
    const d = toWire("discardHunks", discardError(r), onDefect);
    assert.deepEqual([d.code, d.message, d.details], ["E_INTERNAL", "The discard could not be completed", undefined]);
  }
  let reads = 0;
  const shifty = Object.defineProperty(new AxisError("E_CONFLICT", "x", { reason: "operation_busy" }), "code", { get: () => (++reads === 1 ? "E_CONFLICT" : "/home/u/secret/path") });
  assert.deepEqual([toWire("discardHunks", shifty).code, reads], ["E_CONFLICT", 1], "the code read once");
  let handlerReads = 0;
  const shiftyHandler = Object.defineProperty(new AxisError("E_CONFLICT", "x", { reason: "head_moved" }), "code", { get: () => (++handlerReads === 1 ? "E_CONFLICT" : "/home/u/secret/path") });
  const h = toWire("discardHunks", shiftyHandler);
  assert.deepEqual([h.code, h.details, handlerReads], ["E_CONFLICT", { reason: "head_moved" }, 1], "the code read once on the handler path too");
  assert.equal(toWire("discardHunks", Object.defineProperty(new AxisError("E_CONFLICT", "x", { reason: "operation_busy" }), "code", { get: () => "/home/u/secret" })).code, "E_INTERNAL", "a code outside the closed list");
  for (const code of ["E_CANCELLED", "E_UNAVAILABLE"] as const) {
    for (const m of ["discardHunks", "restoreBackup", "releaseBackup"] as const) {
      const b = toWire(m, new AxisError(code, "x", { reason: "changed" }));
      assert.deepEqual([b.code, b.details], [code, undefined], `${m}: ${code} carrying a core reason is still bare`);
    }
  }
  assert.deepEqual([toWire("discardHunks", new AxisError("E_CANCELLED", "x", { reason: "x", at: "/secret" })).code, toWire("discardHunks", new AxisError("E_CANCELLED", "x", { reason: "x" })).details], ["E_CANCELLED", undefined], "a cancel is bare, its detail dropped");
  assert.deepEqual([toWire("discardHunks", new AxisError("E_CANCELLED", "x")).code, toWire("discardHunks", new AxisError("E_UNAVAILABLE", "lock lost at /secret")).message], ["E_CANCELLED", "The discard is unavailable now"]);
  let calls = 0;
  const bad = toWire("discardHunks", new Error("x"), () => {
    calls++;
    throw new Error("the counter failed");
  });
  assert.deepEqual([bad.code, calls], ["E_INTERNAL", 1]);
  assert.deepEqual(defects.slice(0, 4), ["internal", "internal", "journal_refused", "not_allowed"]);
});

test("through the daemon's real pipeline, a refusal reaches the client with its reason and a fixed message", async (t) => {
  const served: ContractRegistry = {
    lookup: (c, v, m) => (c === "axis.worktrees" && m === "discardOperation" ? lookupMethodIn(plannedContracts, c, v, m) : protocolRegistry.lookup(c, v, m)),
    versions: (c) => protocolRegistry.versions(c),
  };
  const trust = new InMemoryTrustRegistry();
  trust.set({ windowId: "win-1" }, true);
  const rules = { "axis.worktrees/1.discardOperation": PLANNED_RULES["axis.worktrees/1.discardOperation"] as never };
  const daemon = new Daemon({ identity: verifier, audit: { append: () => undefined }, registry: served, idempotency: new MemoryIdempotencyStore(), policy: new RuleTablePolicy(trust, rules) });
  let next: unknown = discardError("operation_not_found");
  daemon.register("axis.worktrees", 1, { discardOperation: () => { throw toWire("discardOperation", next); } });
  const { client, server } = memoryPair();
  t.after(() => {
    daemon.stop();
    client.close();
  });
  const c = new Client(client);
  daemon.accept(server, "user#conn-1#desktop");
  client.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: "axis.worktrees", versions: [1] }] });
  await c.until((m) => m.type !== undefined);
  const call = async (): Promise<{ code?: string; message?: string; details?: Record<string, unknown> }> =>
    ((await c.call("axis.worktrees", "discardOperation", { id: "w1", operationId: "A".repeat(22) })) as { error?: { code?: string; message?: string; details?: Record<string, unknown> } }).error ?? {};
  assert.deepEqual(await call().then((e) => [e.code, e.message, e.details]), ["E_NOT_FOUND", "Not found", { reason: "operation_not_found" }]);
  next = discardError("journal_refused");
  assert.deepEqual(await call().then((e) => [e.code, e.details]), ["E_INTERNAL", undefined]);
  next = new AxisError("E_CONFLICT", "x", { reason: "workspace_not_ready" });
  assert.deepEqual(await call().then((e) => [e.code, e.details]), ["E_CONFLICT", { reason: "workspace_not_ready" }]);
});

test("the reply schema accepts every file state the real journal produces, with its observation as the journal keeps it", { skip }, async () => {
  const r = await coreRig();
  const { operationId, fileIds } = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: ["a", "b", "c"].map((n) => ({ path: n, before: Buffer.from(n), afterDigest: D(n) })) });
  const [a, b] = fileIds as [string, string];
  r.core.mark(operationId, a, "replacing");
  r.core.mark(operationId, a, "written");
  r.core.mark(operationId, b, "replacing");
  r.core.settle(operationId, () => "after"); // a written, b uncertain (after), c not applied
  const rest = r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: operationId, fileIds: [a, b], acceptUncertain: true });
  const wireDetail = (opId: string): unknown => {
    const d = r.journal.discardReads.detail(opId);
    assert.ok(d !== undefined);
    const counts: Record<string, number> = {};
    for (const f of d.files) counts[f.state] = (counts[f.state] ?? 0) + 1;
    return {
      summary: { operationId: d.operation.operationId, kind: d.operation.kind, state: d.operation.state, ...(d.operation.sourceOperationId === null ? {} : { sourceOperationId: d.operation.sourceOperationId }), fileCount: d.operation.fileCount, counts, secretInBackup: d.operation.secretInBackup, release: d.operation.release },
      files: d.files.map((f, i) => ({ fileId: "f".repeat(63) + String(i), state: f.state, ...(f.consistentWith === null ? {} : { consistentWith: f.consistentWith, observedAt: f.observedAt }) })),
    };
  };
  const ok = (opId: string, label: string): void => assert.equal(discardOperationResponseSchema.safeParse(wireDetail(opId)).success, true, label);
  ok(operationId, "written, reserved (kept its observation), not applied");
  ok(rest.operationId, "a restore's own pending files");
  r.core.mark(rest.operationId, a, "replacing");
  r.core.mark(rest.operationId, a, "written");
  r.core.mark(rest.operationId, b, "replacing");
  r.core.settle(rest.operationId, () => "neither");
  ok(operationId, "restored, restore_uncertain (the restore's observation), not applied");
  ok(rest.operationId, "a restore's own written and uncertain files");
});

test("the protocol's operation id is the journal's OPERATION_ID", () => {
  for (const v of ["A".repeat(22), "abc_DEF-1234567890123", "A".repeat(21), "A".repeat(23), "a/b".padEnd(22, "x"), "Zz09_-".repeat(3) + "abcd", "é".repeat(22)]) {
    assert.equal(discardOperationIdSchema.safeParse(v).success, OPERATION_ID.test(v), v);
  }
});

test("the planned policy rows: user only, the discard and restore at 2 with project trust, the release at 4, the reads at 0; never plugin or web", () => {
  const row = (m: string) => PLANNED_RULES[`axis.worktrees/1.${m}`];
  assert.deepEqual([row("discardHunks")?.tier, row("restoreBackup")?.tier, row("releaseBackup")?.tier, row("discardOperations")?.tier, row("discardOperation")?.tier], [2, 2, 4, 0, 0]);
  assert.deepEqual([row("discardHunks")?.trust, row("restoreBackup")?.trust], ["project", "project"]);
  for (const m of METHODS) {
    assert.ok(PLUGIN_DENY_METHODS.has(`axis.worktrees/1.${m}`), `${m}: plugins denied`);
    assert.equal(WEB_ALLOWED.has(`axis.worktrees/1.${m}`), false, `${m}: never from the web`);
  }
});

test("none of the methods is served yet: each answers E_METHOD_NOT_FOUND through a real host, and the session goes on", { skip }, async (t) => {
  const s = setup(t);
  const user = await s.connect("user#conn-1#desktop", ["axis.worktrees", FILES]);
  for (const m of METHODS) assert.equal((await user.call("axis.worktrees", m, { id: "w1" })).error?.code, "E_METHOD_NOT_FOUND", m);
  assert.notEqual((await user.call("axis.worktrees", "list", {})).error?.code, "E_METHOD_NOT_FOUND", "the served methods still answer");
});
