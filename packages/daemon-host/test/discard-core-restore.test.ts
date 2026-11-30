// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard core's restore intent and backup read (DC-4c; docs/design/discard-hunks.md sections 10.1 and 10.2): a
// restore's rows come from the SOURCE discard, never the request; its reservation is in the same transaction; both
// uncertain states need acceptUncertain; a read is checked against the journal's digest, and a pending release explains
// a missing or zeroed blob. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AxisError } from "@axis/audit";
import { STORE_DIR } from "../src/bindings/backup-store.js";
import { cleanup, coreRig, D, type CoreRig } from "./discard-core-rig.js";
import { releaseLocks } from "./backup-store-lock.js";

const skip = process.platform === "linux" ? false : "the backup store needs /proc/self/fd (Linux)";
after(() => {
  releaseLocks();
  cleanup();
});
const reason = async (p: Promise<unknown> | (() => unknown)): Promise<string> => {
  try {
    await (typeof p === "function" ? p() : p);
    return "ok";
  } catch (e) {
    assert.ok(e instanceof AxisError, String(e));
    assert.equal(/sha256|\/|SQL|constraint/i.test(e.message), false, `fixed text: ${e.message}`);
    return String(e.detail["reason"] ?? e.code);
  }
};
/** A settled discard of two files: the first written, the second left as `second`. */
async function discarded(r: CoreRig, second: "written" | "uncertain"): Promise<{ id: string; files: readonly string[] }> {
  const { operationId, fileIds } = await r.core.beginDiscard({
    workspaceId: r.workspace, hunkCount: 2, secretFindingCount: 0,
    files: [{ path: "src/real-a.ts", before: Buffer.from("A0"), afterDigest: D("A1") }, { path: "src/real-b.ts", before: Buffer.from("B0"), afterDigest: D("B1") }],
  });
  for (const f of fileIds) r.core.mark(operationId, f, "replacing");
  r.core.mark(operationId, fileIds[0] as string, "written");
  if (second === "written") {
    r.core.mark(operationId, fileIds[1] as string, "written");
    r.core.finish(operationId);
  } else {
    r.core.settle(operationId, () => "after");
  }
  return { id: operationId, files: fileIds };
}

test("a restore's rows are the SOURCE's: its path and digests, whatever the request carries, and its reservation in the same transaction", { skip }, async () => {
  const r = await coreRig();
  const d = await discarded(r, "written");
  const forged = { workspaceId: r.workspace, sourceOperationId: d.id, fileIds: [d.files[0] as string], files: [{ fileId: d.files[0], path: "../../etc/elsewhere", beforeDigest: D("evil"), afterDigest: D("evil") }], path: "../../etc/elsewhere" };
  const { operationId } = r.core.beginRestore(forged as never);
  const own = r.journal.discardReads.privateFiles(operationId);
  assert.deepEqual(own.map((f) => [f.path, f.beforeDigest, f.afterDigest]), [["src/real-a.ts", D("A1"), D("A0")]], "the request's path and digests are ignored");
  assert.equal(r.journal.discardReads.detail(d.id)?.files.find((f) => f.fileId === d.files[0])?.state, "reserved", "reserved with the intent");
  assert.equal(r.rows().at(-1)?.action, "worktree.restore_backup");
  assert.equal(r.rows().at(-1)?.payload["phase"], "start");
});

test("both uncertain states need acceptUncertain; an unknown file, a released or foreign source refuse with closed reasons", { skip }, async () => {
  const r = await coreRig();
  const d = await discarded(r, "uncertain");
  const u = d.files[1] as string;
  assert.equal(await reason(() => r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.id, fileIds: [u] })), "uncertain_needs_decision");
  assert.equal(await reason(() => r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.id, fileIds: ["x".repeat(22)] })), "file_not_found");
  const first = r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.id, fileIds: [u], acceptUncertain: true });
  r.core.mark(first.operationId, u, "replacing");
  r.core.mark(first.operationId, u, "possibly_written");
  r.core.finish(first.operationId); // the source file is now restore_uncertain
  assert.equal(r.journal.discardReads.detail(d.id)?.files.find((f) => f.fileId === u)?.state, "restore_uncertain");
  assert.equal(await reason(() => r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.id, fileIds: [u] })), "uncertain_needs_decision", "restore_uncertain too");
  r.journal.discards.releaseIntent(d.id);
  assert.equal(await reason(() => r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.id, fileIds: [d.files[0] as string] })), "release_pending", "going: the core's word (backup_released at the wire)");
  const other = await coreRig(undefined, {});
  assert.equal(await reason(() => other.core.beginRestore({ workspaceId: other.workspace, sourceOperationId: d.id, fileIds: [d.files[0] as string] })), "operation_not_found", "another data dir's operation");
});

/** An open restore holding `fileId` of the discard `d`: what readBlob needs. */
const holding = (r: CoreRig, d: { id: string }, fileId: string): string => r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.id, fileIds: [fileId], acceptUncertain: true }).operationId;

test("readBlob gives an open restore the bytes of the file it holds, checked against the journal's digest", { skip }, async () => {
  const r = await coreRig();
  const d = await discarded(r, "written");
  const [a, b] = d.files as [string, string];
  const rest = r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.id, fileIds: [a, b] }).operationId;
  assert.equal(Buffer.from(await r.core.readBlob(r.workspace, rest, a)).toString(), "A0");
  writeFileSync(join(r.dir, STORE_DIR, `${d.id}.${b}.blob`), "tampered");
  assert.equal(await reason(r.core.readBlob(r.workspace, rest, b)), "backup_missing");
  writeFileSync(join(r.dir, STORE_DIR, `${d.id}.${b}.blob`), Buffer.alloc(1024 * 1024 + 1));
  assert.equal(await reason(r.core.readBlob(r.workspace, rest, b)), "backup_missing", "a blob grown past any written one is lost too");
});

test("readBlob is bound to a restore that holds the file in that workspace: anything else is not_allowed", { skip }, async () => {
  const r = await coreRig();
  const d = await discarded(r, "written");
  const [a, b] = d.files as [string, string];
  const rest = holding(r, d, a);
  assert.equal(await reason(r.core.readBlob(r.workspace, rest, b)), "not_allowed", "a file the restore does not hold");
  assert.equal(await reason(r.core.readBlob(r.workspace, d.id, a)), "not_allowed", "the discard's own id");
  assert.equal(await reason(r.core.readBlob("another-workspace", rest, a)), "not_allowed", "another workspace");
  r.core.mark(rest, a, "not_applied");
  r.core.finish(rest);
  assert.equal(await reason(r.core.readBlob(r.workspace, rest, a)), "not_allowed", "an ended restore");
  const open = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "o.ts", before: Buffer.from("o"), afterDigest: D("o") }] });
  assert.equal(await reason(r.core.readBlob(r.workspace, open.operationId, open.fileIds[0] as string)), "not_allowed", "an open discard's pending file");
});

/** A store whose read lets the restore end and the source's release begin (and maybe finish) before it answers. */
async function racing(how: "pending" | "done" | "failing"): Promise<string> {
  const base = await coreRig();
  const d = await discarded(base, "written");
  const a = d.files[0] as string;
  const rest = holding(base, d, a);
  let r: CoreRig | undefined;
  const store = { ...base.store, read: async (op: string, f: string) => {
    const bytes = how === "failing" ? undefined : await base.store.read(op, f);
    r?.core.mark(rest, a, "not_applied");
    r?.core.finish(rest);
    r?.journal.discards.releaseIntent(op);
    if (how === "done") r?.journal.discards.releaseDone(op);
    if (bytes === undefined) throw Object.assign(new Error("x"), { name: "StoreRefusal", reason: "unavailable" });
    return bytes;
  } };
  r = await coreRig(base.dir, { workspace: base.workspace, store: store as typeof base.store });
  return reason(r.core.readBlob(base.workspace, rest, a));
}

test("a release that begins or completes while the blob is read answers release_pending or backup_released, never the bytes", { skip }, async () => {
  assert.equal(await racing("pending"), "release_pending");
  assert.equal(await racing("done"), "backup_released");
  assert.equal(await racing("failing"), "release_pending", "a failing read is judged after the release state");
});

test("the reservation is atomic with the intent: a refusal on the second file leaves the first unreserved, with no operation or row", { skip }, async () => {
  const r = await coreRig();
  const { operationId, fileIds } = await r.core.beginDiscard({
    workspaceId: r.workspace, hunkCount: 2, secretFindingCount: 0,
    files: [{ path: "src/x.ts", before: Buffer.from("X0"), afterDigest: D("X1") }, { path: "src/y.ts", before: Buffer.from("Y0"), afterDigest: D("Y1") }],
  });
  for (const f of fileIds) r.core.mark(operationId, f, "replacing");
  r.core.mark(operationId, fileIds[0] as string, "written");
  r.core.settle(operationId, () => "neither"); // the second: uncertain, last observed as neither
  const rows = r.rows().length;
  assert.equal(await reason(() => r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: operationId, fileIds: [...fileIds], acceptUncertain: true })), "changed");
  assert.deepEqual(r.journal.discardReads.detail(operationId)?.files.map((f) => f.state).sort(), ["uncertain", "written"], "unchanged");
  assert.ok(!r.journal.discardReads.detail(operationId)?.files.some((f) => f.state === "reserved"), "nothing reserved");
  assert.equal(r.journal.discardReads.list(r.workspace).items.filter((o) => o.kind === "restore").length, 0);
  assert.equal(r.rows().length, rows, "no row");
});
