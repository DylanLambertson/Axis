// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The recovery reads and the file-id mapping (DC-4e, docs/design/discard-hunks.md sections 2, 5 and 9.1): the wire names a
// file by review's `fileId`, derived from the journal's stored path with the one shared function, and that is the id review
// itself gave for the same path. Linux only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AxisError } from "@axis/audit";
import { DaemonError } from "@axis/daemon";
import { fileIdOf } from "../src/handlers/review-wire.js";
import { releaseLocks } from "./backup-store-lock.js";
import { newHandlerWorld, openHandlerRig, type HandlerRig } from "./discard-handler-rig.js";
import { skip } from "./files-admission-rig.js";

after(releaseLocks);
const TEN = Array.from({ length: 20 }, (_, i) => `l${i + 1}\n`).join("");
const EDITED = TEN.replace("l2\n", "L2\n");
async function answer(p: unknown): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    assert.ok(e instanceof DaemonError, String(e));
    return String(e.details?.["reason"] ?? e.code);
  }
}
/** Review's own minting rule, written out here independently: the 64-hex SHA-256 of the path's UTF-8. */
const reviewId = (path: string): string => createHash("sha256").update(path, "utf8").digest("hex");
const PATHS = ["plain.txt", "with space/and more.txt", "ünïcødé/文件.txt", "é-nfd.txt", `${"deep/".repeat(30)}leaf.txt`];

async function discarded(paths: readonly string[]): Promise<{ r: HandlerRig; operationId: string }> {
  const spec = newHandlerWorld(Object.fromEntries(paths.map((p) => [p, TEN])));
  for (const p of paths) {
    mkdirSync(join(spec.wt, p, ".."), { recursive: true });
    writeFileSync(join(spec.wt, p), EDITED);
  }
  const r = await openHandlerRig(spec);
  await r.settlement.start();
  const sels = [];
  for (const p of paths) sels.push(await r.select(p, [0]));
  const reply = (await r.discard(sels)) as { operationId: string };
  return { r, operationId: reply.operationId };
}

test("every path form review produces round-trips through the journal, and the read names it by review's own id", { skip }, async () => {
  const { r, operationId } = await discarded(PATHS);
  const stored = r.journal.discardReads.privateFiles(operationId).map((f) => f.path).sort();
  assert.deepEqual(stored, [...PATHS].sort(), "the journal keeps each path exactly as review decoded it");
  const detail = (await r.reads.discardOperation(r.context(), { id: r.workspaceId, operationId } as never)) as { files: Array<{ fileId: string; state: string }> };
  assert.deepEqual(detail.files.map((f) => f.fileId).sort(), PATHS.map(reviewId).sort(), "review's id for each path");
  for (const p of PATHS) assert.equal(fileIdOf(p), reviewId(p), `the shared function is review's minting: ${p}`);
  assert.equal(new Set(detail.files.map((f) => f.fileId)).size, PATHS.length, "no two rows of one operation share an id");
});

test("the core refuses an ill-formed path and one path twice, so a derived id can never collide within an operation", { skip }, async () => {
  const { r } = await discarded(["a.txt"]);
  const { mintTicket } = await import("../src/gate/project-ticket.js");
  const intent = (files: Array<{ path: string }>) => ({
    ticket: mintTicket("p", r.workspaceId, 0), stillTrusted: () => true, workspaceId: r.workspaceId, hunkCount: 1, secretFindingCount: 0,
    files: files.map((f) => ({ ...f, before: Buffer.from("x"), afterDigest: `sha256:${"0".repeat(64)}` })),
  });
  for (const files of [[{ path: "lone-\uD800.txt" }], [{ path: "same.txt" }, { path: "same.txt" }]]) {
    await assert.rejects(r.core.beginDiscard(intent(files)), (e: unknown) => e instanceof AxisError && e.detail["reason"] === "not_allowed");
  }
});

test("the reads: a page and a detail of this workspace; another workspace's operation, an unknown workspace, a bad cursor, a non-user", { skip }, async () => {
  const { r, operationId } = await discarded(["a.txt"]);
  const page = (await r.reads.discardOperations(r.context(), { id: r.workspaceId } as never)) as { operations: Array<{ operationId: string; counts: Record<string, number> }> };
  assert.deepEqual(page.operations.map((o) => [o.operationId, o.counts]), [[operationId, { written: 1 }]]);
  const other = r.journal.createWorkspace({ projectId: "p", branch: "axis/other", baseRef: "main", baseSha: "b".repeat(40), createdBy: "user" }).value.id;
  assert.equal(await answer(r.reads.discardOperation(r.context(), { id: other, operationId } as never)), "operation_not_found", "another workspace's operation");
  assert.equal(await answer(r.reads.discardOperations(r.context(), { id: "nope" } as never)), "workspace_not_ready");
  assert.equal(await answer(r.reads.discardOperations(r.context(), { id: other, cursor: "AAAA" } as never)), "bad_cursor");
  assert.equal(await answer(r.reads.discardOperations(r.context(undefined, "plugin"), { id: r.workspaceId } as never)), "E_NOT_FOUND");
  // A finalised workspace's history stays readable.
  r.journal.transitionWorkspace(r.workspaceId, "FINALISED", { outcome: "merged" });
  assert.equal(await answer(r.reads.discardOperation(r.context(), { id: r.workspaceId, operationId } as never)), "ok");
});

test("the reads report what the journal holds: secretInBackup in a summary, an observation in a detail; an unknown workspace's detail is not ready", { skip }, async () => {
  const spec = newHandlerWorld({ "a.txt": TEN });
  writeFileSync(join(spec.wt, "a.txt"), EDITED);
  const r = await openHandlerRig(spec, {
    scan: async () => 1,
    wrapFs: (fs) => ({ withWorkspace: (ws, s, work) => fs.withWorkspace(ws, s, (w) => work({ intake: w.intake, replace: async () => ({ kind: "not_placed", tempLeft: false }) })) }),
  });
  await r.settlement.start();
  await answer(r.discard([await r.select("a.txt", [0])]));
  const op = r.journal.discardReads.list(r.workspaceId).items[0]?.operationId as string;
  const page = (await r.reads.discardOperations(r.context(), { id: r.workspaceId } as never)) as { operations: Array<{ secretInBackup: boolean }> };
  assert.equal(page.operations[0]?.secretInBackup, true);
  const detail = (await r.reads.discardOperation(r.context(), { id: r.workspaceId, operationId: op } as never)) as { files: Array<{ state: string; consistentWith?: string; observedAt?: number }> };
  assert.deepEqual([detail.files[0]?.state, detail.files[0]?.consistentWith, typeof detail.files[0]?.observedAt], ["uncertain", "before", "number"]);
  assert.equal(await answer(r.reads.discardOperation(r.context(), { id: "nope", operationId: op } as never)), "workspace_not_ready");
});
