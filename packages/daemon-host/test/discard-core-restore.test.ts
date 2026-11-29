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
  assert.equal(await reason(() => r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.id, fileIds: [d.files[0] as string] })), "backup_released");
  const other = await coreRig(undefined, {});
  assert.equal(await reason(() => other.core.beginRestore({ workspaceId: other.workspace, sourceOperationId: d.id, fileIds: [d.files[0] as string] })), "operation_not_found", "another data dir's operation");
});

test("readBlob checks the journal's digest: a changed blob is backup_missing, a pending release is release_pending", { skip }, async () => {
  const r = await coreRig();
  const d = await discarded(r, "written");
  const [a, b] = d.files as [string, string];
  assert.equal(Buffer.from(await r.core.readBlob(d.id, a)).toString(), "A0");
  writeFileSync(join(r.dir, STORE_DIR, `${d.id}.${b}.blob`), "tampered");
  assert.equal(await reason(r.core.readBlob(d.id, b)), "backup_missing");
  r.journal.discards.releaseIntent(d.id);
  await r.store.remove(d.id, a); // the release's deletion, interrupted after one file
  assert.equal(await reason(r.core.readBlob(d.id, a)), "release_pending", "a removed blob under a pending release");
  assert.equal(await reason(r.core.readBlob(d.id, b)), "release_pending");
  r.journal.discards.releaseDone(d.id);
  assert.equal(await reason(r.core.readBlob(d.id, a)), "backup_released");
});

test("a zero-filled blob after an interrupted overwrite reads release_pending, never the zeroes", { skip }, async () => {
  const r = await coreRig();
  const d = await discarded(r, "written");
  const a = d.files[0] as string;
  r.journal.discards.releaseIntent(d.id);
  writeFileSync(join(r.dir, STORE_DIR, `${d.id}.${a}.blob`), Buffer.alloc(2)); // overwritten, not yet unlinked
  assert.equal(await reason(r.core.readBlob(d.id, a)), "release_pending");
});

test("a release that begins while the blob is being read answers release_pending, not the bytes", { skip }, async () => {
  const base = await coreRig();
  const d = await discarded(base, "written");
  await base.store.close();
  releaseLocks();
  const { openBackupStore } = await import("../src/bindings/backup-store.js");
  const { lockFor } = await import("./backup-store-lock.js");
  const real = await openBackupStore(base.dir, { lock: lockFor(base.dir), uid: process.getuid?.(), platform: "linux" });
  let journal: CoreRig["journal"] | undefined;
  const store = { ...real, read: async (op: string, f: string) => {
    const bytes = await real.read(op, f);
    journal?.discards.releaseIntent(op); // the release's intent commits between the read and the answer
    return bytes;
  } };
  const r = await coreRig(base.dir, { workspace: base.workspace, store: store as typeof real });
  journal = r.journal;
  assert.equal(await reason(r.core.readBlob(d.id, d.files[0] as string)), "release_pending");
});

test("a release that completes while the blob is being read answers backup_released", { skip }, async () => {
  const base = await coreRig();
  const d = await discarded(base, "written");
  await base.store.close();
  releaseLocks();
  const { openBackupStore } = await import("../src/bindings/backup-store.js");
  const { lockFor } = await import("./backup-store-lock.js");
  const real = await openBackupStore(base.dir, { lock: lockFor(base.dir), uid: process.getuid?.(), platform: "linux" });
  let journal: CoreRig["journal"] | undefined;
  const store = { ...real, read: async (op: string, f: string) => {
    const bytes = await real.read(op, f);
    journal?.discards.releaseIntent(op);
    journal?.discards.releaseDone(op);
    return bytes;
  } };
  const r = await coreRig(base.dir, { workspace: base.workspace, store: store as typeof real });
  journal = r.journal;
  assert.equal(await reason(r.core.readBlob(d.id, d.files[0] as string)), "backup_released");
});

test("a release that begins while a failing read runs answers release_pending, not unavailable", { skip }, async () => {
  const base = await coreRig();
  const d = await discarded(base, "written");
  let journal: CoreRig["journal"] | undefined;
  const store = { ...base.store, read: async (op: string) => {
    journal?.discards.releaseIntent(op);
    throw Object.assign(new Error("x"), { name: "StoreRefusal", reason: "unavailable" });
  } };
  const r = await coreRig(base.dir, { workspace: base.workspace, store: store as typeof base.store });
  journal = r.journal;
  assert.equal(await reason(r.core.readBlob(d.id, d.files[0] as string)), "release_pending");
});
