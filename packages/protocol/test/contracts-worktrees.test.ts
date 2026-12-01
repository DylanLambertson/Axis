// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worktreesMethods } from "../src/index.js";
import { WORKTREE_SAMPLES } from "./samples-worktrees.js";
import { accepts, errorText, parse, rejects, runSuite, schemaOf } from "./suite.js";

// Every axis.worktrees/1 schema is guarded like the newer contracts: accessors, Proxies, irregular arrays,
// forbidden keys and oversize input are refused, the result is a copy, and no error text echoes the input.
runSuite(WORKTREE_SAMPLES);

test("every worktrees method has both its schemas guarded (a bare strict schema echoes an unknown key)", () => {
  for (const [name, spec] of Object.entries(worktreesMethods)) {
    for (const side of ["request", "response"] as const) {
      const r = parse(spec[side], { CANARY_KEY_x: 1 }, `${name} ${side}`);
      assert.equal(r.success, false);
      assert.equal(errorText(r).includes("CANARY"), false, `${name} ${side} echoes an unknown key`);
    }
  }
});

test("ids start with a letter or a digit", () => {
  const status = schemaOf("axis.worktrees", "status", "request");
  const list = schemaOf("axis.worktrees", "list", "request");
  for (const id of ["-rf", "--", "-", "_x", "_", "-1"]) {
    rejects(status, { ids: [id] }, `workspace id ${id}`);
    rejects(list, { projectId: id }, `project id ${id}`);
  }
  for (const id of ["a", "0", "ws-1", "ws_1", "A".repeat(64)]) accepts(list, { projectId: id }, id);
  rejects(list, { projectId: "a".repeat(65) }, "65 characters");
  rejects(list, { projectId: "" }, "empty");
});

test("the deferred approval spend: only releaseBackup has it, served or planned, and a spec with it below tier 4 cannot be served", async () => {
  const { contracts, plannedContracts, specProblem, worktreesDiscardMethods } = await import("../src/index.js");
  const flagged: string[] = [];
  for (const table of [contracts, plannedContracts]) {
    for (const [key, methods] of Object.entries(table)) {
      for (const [name, spec] of Object.entries(methods as Record<string, object>)) {
        if (Object.hasOwn(spec, "approvalSpend")) flagged.push(`${key}.${name}=${String((spec as { approvalSpend?: unknown }).approvalSpend)}`);
      }
    }
  }
  assert.deepEqual(flagged, ["axis.worktrees/1.releaseBackup=in-handler"]);
  const release = worktreesDiscardMethods.releaseBackup;
  assert.equal(specProblem(release), null);
  assert.match(String(specProblem({ ...release, tier: 3 })), /only for a tier 4/);
  assert.match(String(specProblem({ ...release, tier: 5 })), /only for a tier 4/);
  assert.match(String(specProblem({ ...release, approvalSpend: "gate" })), /only for a tier 4/);
  assert.match(String(specProblem(Object.defineProperty({ ...release }, "approvalSpend", { get: () => "in-handler", enumerable: true }))), /only for a tier 4/);
  const { approvalSpend: _flag, ...unflagged } = release;
  assert.equal(specProblem(unflagged), null, "absent: the gate's own spend");
});

test("remove's response is a closed set of two: CLEANED (with an optional backupRef) and REMOVING with its one reason", () => {
  const r = schemaOf("axis.worktrees", "remove", "response");
  accepts(r, { id: "ws-1", state: "CLEANED" }, "cleaned");
  accepts(r, { id: "ws-1", state: "REMOVING", reason: "removal_in_progress" }, "in progress");
  rejects(r, { id: "ws-1", state: "REMOVING" }, "in progress without its reason");
  rejects(r, { id: "ws-1", state: "REMOVING", reason: "other" }, "another reason");
  rejects(r, { id: "ws-1", state: "REMOVING", reason: "removal_in_progress", backupRef: "refs/axis/backup/ws-1" }, "a backupRef while in progress");
  rejects(r, { id: "ws-1", state: "CLEANED", reason: "removal_in_progress" }, "a reason on CLEANED");
  for (const state of ["REMOVED", "READY", "FINALISED", "FAILED", ""]) rejects(r, { id: "ws-1", state }, `state ${state}`);
});

test("a spec that is not frozen is served as a frozen copy WITH its deferred-spend flag; a flag that is not plain data is refused", async () => {
  const { lookupMethodIn, worktreesDiscardMethods } = await import("../src/index.js");
  const loose = { ...worktreesDiscardMethods.releaseBackup };
  const served = lookupMethodIn({ "axis.x/1": { m: loose } } as never, "axis.x", 1, "m");
  assert.equal(served?.approvalSpend, "in-handler");
  assert.equal(Object.isFrozen(served), true);
  const { approvalSpend: _drop, ...plain } = loose;
  assert.equal(lookupMethodIn({ "axis.x/1": { m: plain } } as never, "axis.x", 1, "m")?.approvalSpend, undefined);
  let reads = 0;
  const flipping = Object.defineProperty({ ...plain }, "approvalSpend", { get: () => (++reads, "in-handler"), enumerable: true });
  assert.equal(lookupMethodIn({ "axis.x/1": { m: flipping } } as never, "axis.x", 1, "m"), undefined);
});

test("an accessor flag is refused by specProblem BEFORE the lookup could copy it (the order the copy relies on)", async () => {
  const { lookupMethodIn, specProblem, worktreesDiscardMethods } = await import("../src/index.js");
  const { approvalSpend: _drop, ...plain } = worktreesDiscardMethods.releaseBackup;
  let reads = 0;
  const accessor = Object.defineProperty({ ...plain }, "approvalSpend", { get: () => (++reads, "in-handler"), enumerable: true });
  assert.match(String(specProblem(accessor)), /only for a tier 4/, "the spec check refuses it");
  assert.equal(reads, 0, "without ever calling the getter");
  assert.equal(lookupMethodIn({ "axis.x/1": { m: accessor } } as never, "axis.x", 1, "m"), undefined, "so the lookup never serves it");
  assert.equal(reads, 0, "and the lookup never reads it either: the copy step is never reached");
});

test("a listed workspace's state is a closed set of four: a stopped removal is listed as REMOVING", () => {
  const list = schemaOf("axis.worktrees", "list", "response");
  const row = (state: unknown) => ({ worktrees: [{ ...(WORKTREE_SAMPLES.find((s) => s.method === "list" && s.side === "response")!.value as { worktrees: Array<Record<string, unknown>> }).worktrees[0], state }] });
  for (const s of ["READY", "FINALISED", "REMOVING", "CLEANED"]) accepts(list, row(s), s);
  for (const s of ["REMOVED", "CREATING", "FAILED", "removing", ""]) rejects(list, row(s), s);
});
