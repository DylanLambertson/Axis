// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard core's publication order (DC-4c; docs/design/discard-hunks.md sections 9.1, 9.3 and 10.4): quotas before any
// effect, the blobs before the journal, and ONE transaction holding the operation, its files and the start audit row, so
// a sealed or failing audit records nothing; ids and counts only in the audit. Linux only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AxisError } from "@axis/audit";
import { createAuditSeal } from "../src/compose-parts.js";
import { STORE_DIR } from "../src/bindings/backup-store.js";
import { cleanup, coreRig, D, newDir, ticketed } from "./discard-core-rig.js";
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
    return String(e.detail["reason"] ?? e.code);
  }
};
const blobs = (dir: string): string[] => readdirSync(join(dir, STORE_DIR)).filter((n) => n.endsWith(".blob")).sort();
const PRIVATE = "src/PRIVATE-MARKER.ts";

test("a discard: the blobs, then one transaction with the operation, its files and a start row of ids and counts only", { skip }, async () => {
  const r = await coreRig();
  const { operationId, fileIds } = await r.core.beginDiscard({
    workspaceId: r.workspace, hunkCount: 3, secretFindingCount: 2,
    files: [{ path: PRIVATE, before: Buffer.from("the original"), afterDigest: D("discarded") }, { path: "b.ts", before: Buffer.from("b"), afterDigest: D("b2") }],
  });
  assert.deepEqual(blobs(r.dir), fileIds.map((f) => `${operationId}.${f}.blob`).sort());
  const d = r.journal.discardReads.detail(operationId);
  assert.deepEqual([d?.operation.state, d?.operation.secretInBackup, d?.files.length], ["open", true, 2]);
  const [row] = r.rows();
  assert.equal(row?.action, "worktree.discard_hunks");
  assert.deepEqual(row?.payload, { workspaceId: r.workspace, operationId, fileCount: 2, hunkCount: 3, phase: "start", lostChangeCount: 0, secretFindingCount: 2 });
  for (const f of fileIds) {
    r.core.mark(operationId, f, "replacing");
    r.core.mark(operationId, f, "written");
  }
  assert.equal(r.core.finish(operationId), "done");
  assert.deepEqual(r.rows()[1]?.payload, { workspaceId: r.workspace, operationId, fileCount: 2, hunkCount: 3, phase: "done", written: 2, lostChangeCount: 0 }, "the finding count on the start row only");
  const text = JSON.stringify(r.db.prepare("SELECT payload, target FROM audit_events").all());
  assert.equal(/PRIVATE-MARKER|sha256:|the original/.test(text), false, "no path, digest or content in any audit row");
  const rest = r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: operationId, fileIds: [fileIds[0] as string] }).operationId;
  assert.equal(Buffer.from(await r.core.readBlob(r.workspace, rest, fileIds[0] as string)).toString(), "the original");
});

test("the audit allowlist keeps only section 10.4's keys: a path, a hunk id, content or a digest is never stored", { skip }, async () => {
  const r = await coreRig();
  r.log.append({ actor: "user", action: "worktree.discard_hunks", target: "workspace:w", outcome: "success", payload: { workspaceId: "w", operationId: "o", phase: "start", path: "a.ts", hunkId: "h1", content: "secret", beforeDigest: D("x") } });
  const stored = JSON.parse(String((r.db.prepare("SELECT payload FROM audit_events ORDER BY seq DESC LIMIT 1").get() as { payload: string }).payload)) as Record<string, unknown>;
  for (const k of ["path", "hunkId", "content", "beforeDigest"]) assert.equal(k in stored, false, k);
  assert.equal(stored["workspaceId"], "w");
});

test("a sealed audit writer and a throwing one each roll the whole intent back: no journal row, a closed answer, no blob left", { skip }, async () => {
  for (const kind of ["sealed", "throwing"] as const) {
    const dir = newDir();
    const seal = createAuditSeal();
    const r = await coreRig(dir, {
      audit: (log) => ({
        append: (e) => {
          if (kind === "throwing") throw new Error("disk full at /secret/path");
          seal.guard();
          return log.append(e);
        },
      }),
    });
    seal.seal();
    const answer = await reason(r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a.ts", before: Buffer.from("x"), afterDigest: D("y") }] }));
    assert.equal(answer, kind === "sealed" ? "E_UNAVAILABLE" : "E_INTERNAL", kind);
    assert.equal(r.journal.discardReads.list(r.workspace).items.length, 0, `${kind}: nothing recorded`);
    assert.equal(blobs(dir).length, 0, `${kind}: the refused intent removed its blob`);
    await r.store.close();
    releaseLocks();
    await coreRig(dir, { workspace: r.workspace }); // the next start (its sweep included)
    assert.deepEqual(blobs(dir), [], `${kind}: nothing left after the next start`);
  }
});

test("quotas before any effect: 16 MiB an operation, and a workspace's retained bytes counting orphan blobs", { skip }, async () => {
  const r = await coreRig();
  const big = (n: number): { path: string; before: Uint8Array; afterDigest: string }[] => Array.from({ length: n }, (_, i) => ({ path: `f${i}`, before: new Uint8Array(1024 * 1024), afterDigest: D(String(i)) }));
  assert.equal(await reason(r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: big(17) })), "backup_quota");
  assert.deepEqual(blobs(r.dir), [], "refused before any blob");
  // Orphans: blobs with no journal row, 250 MiB of them, count against the workspace's 256 MiB.
  for (let i = 0; i < 250; i++) await r.store.put("ORPHAN" + "x".repeat(16), `F${String(i).padStart(21, "0")}`, new Uint8Array(1024 * 1024));
  assert.equal(await reason(r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: big(8) })), "backup_quota");
  assert.equal(r.journal.discardReads.list(r.workspace).items.length, 0);
  assert.equal(await reason(r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: big(5) })), "ok", "within the quota with the orphans counted");
});

test("a workspace not READY refuses before any effect", { skip }, async () => {
  const r = await coreRig();
  r.journal.transitionWorkspace(r.workspace, "REMOVING");
  assert.equal(await reason(r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("x"), afterDigest: D("y") }] })), "workspace_not_ready");
  assert.equal(await reason(r.core.beginDiscard({ workspaceId: "no-such", hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("x"), afterDigest: D("y") }] })), "workspace_not_ready");
  assert.deepEqual(blobs(r.dir), []);
});

test("every argument is checked before any blob: a bad digest, path or hunk count, a non-byte backup, a file over 1 MiB", { skip }, async () => {
  const r = await coreRig();
  const one = (over: Record<string, unknown>, top: Record<string, unknown> = {}): Promise<unknown> =>
    r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a.ts", before: Buffer.from("x"), afterDigest: D("y"), ...over }], ...top } as never);
  for (const [over, top] of [[{ afterDigest: "nope" }, {}], [{ path: "" }, {}], [{ path: "a\0b" }, {}], [{ before: "secret text" }, {}], [{ before: [1, 2] }, {}], [{ before: new Uint16Array(2) }, {}], [{}, { hunkCount: 0 }], [{}, { secretFindingCount: -1 }]] as const) {
    assert.equal(await reason(one(over, top)), "not_allowed", JSON.stringify([over, top]));
  }
  assert.equal(await reason(r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("x"), afterDigest: D("y") }, { path: "a", before: Buffer.from("z"), afterDigest: D("y") }] })), "not_allowed", "one path twice");
  assert.equal(await reason(r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("x"), afterDigest: D("y") }, { path: "b", before: new Uint8Array(1024 * 1024 + 1), afterDigest: D("y") }] })), "backup_quota", "a file over 1 MiB");
  assert.deepEqual(blobs(r.dir), [], "nothing reached the store");
});

test("a refusal or failure after some blobs removes them: the store failing midway, a busy workspace, a workspace leaving READY", { skip }, async () => {
  const dir = newDir();
  const base = await coreRig(dir);
  let fail = 0;
  let onPut = (): void => undefined;
  const store = { ...base.store, put: async (...a: Parameters<typeof base.store.put>) => {
    if (fail > 0 && --fail === 0) throw Object.assign(new Error("EIO"), { name: "StoreRefusal" });
    const p = await base.store.put(...a);
    onPut();
    return p;
  } };
  const r = await coreRig(dir, { workspace: base.workspace, store: store as typeof base.store });
  const two = (): Promise<unknown> => r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("aaaa"), afterDigest: D("y") }, { path: "b", before: Buffer.from("bbbb"), afterDigest: D("y") }] });
  fail = 2;
  assert.equal(await reason(two()), "E_UNAVAILABLE");
  assert.deepEqual(blobs(dir), [], "the first blob was removed");
  const first = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "z", before: Buffer.from("z"), afterDigest: D("z") }] });
  assert.equal(await reason(two()), "operation_busy");
  assert.equal(blobs(dir).length, 1, "only the open operation's blob");
  r.core.settle(first.operationId, () => "after");
  onPut = () => {
    onPut = () => undefined; // once: the workspace leaves READY after the first blob
    r.journal.transitionWorkspace(r.workspace, "REMOVING");
  };
  assert.equal(await reason(two()), "workspace_not_ready", "checked again in the transaction");
  assert.equal(blobs(dir).length, 1);
});

test("a store that cannot read is unavailable, not a lost backup", { skip }, async () => {
  const dir = newDir();
  const base = await coreRig(dir);
  const { operationId, fileIds } = await base.core.beginDiscard({ workspaceId: base.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("x"), afterDigest: D("y") }] });
  const store = { ...base.store, read: () => Promise.reject(Object.assign(new Error("x"), { name: "StoreRefusal", reason: "unavailable" })) };
  const r = await coreRig(dir, { workspace: base.workspace, store: store as typeof base.store });
  base.core.mark(operationId, fileIds[0] as string, "replacing");
  base.core.mark(operationId, fileIds[0] as string, "written");
  base.core.finish(operationId);
  const rest = base.core.beginRestore({ workspaceId: base.workspace, sourceOperationId: operationId, fileIds: [fileIds[0] as string], acceptUncertain: true }).operationId;
  assert.equal(await reason(r.core.readBlob(r.workspace, rest, fileIds[0] as string)), "E_UNAVAILABLE");
});

test("the journal's side of the quota is checked again in the transaction: another call's commit during the blobs counts", { skip }, async () => {
  const dir = newDir();
  const base = await coreRig(dir);
  let crowded = false;
  const journal = new Proxy(base.journal, {
    get(t, k) {
      if (k !== "discardReads") {
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v; // the journal's private fields need the real `this`
      }
      const reads = t.discardReads;
      return new Proxy(reads, { get: (rt, rk) => (rk === "retained" ? (w: string) => (crowded ? { operations: 1_000, bytes: 0 } : rt.retained(w)) : Reflect.get(rt, rk).bind?.(rt) ?? Reflect.get(rt, rk)) });
    },
  });
  const store = { ...base.store, put: async (...a: Parameters<typeof base.store.put>) => {
    const p = await base.store.put(...a);
    crowded = true; // another call's operations committed while this one wrote its blobs
    return p;
  } };
  const { createDiscardCore } = await import("../src/discard/core.js");
  const { withTransaction } = await import("@axis/audit");
  const core = ticketed(createDiscardCore({ journal, audit: { append: (e) => base.log.append(e) }, transact: (fn) => withTransaction(base.db, fn), store: store as typeof base.store, now: () => 0 }), base.journal);
  assert.equal(await reason(core.beginDiscard({ workspaceId: base.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("x"), afterDigest: D("y") }] })), "backup_quota");
  assert.deepEqual(blobs(dir), []);
});

test("a backup is a real Uint8Array read once: a spoofed tag, a lying subclass and a two-faced getter are refused or copied truly", { skip }, async () => {
  const r = await coreRig();
  const with_ = (before: unknown): Promise<unknown> => r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a.ts", before, afterDigest: D("y") }] } as never);
  assert.equal(await reason(with_({ [Symbol.toStringTag]: "Uint8Array", byteLength: 4 })), "not_allowed", "a spoofed tag");
  assert.equal(await reason(r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [null] } as never)), "not_allowed", "a null file");
  class Lying extends Uint8Array {
    override get byteLength(): number {
      return 8;
    }
  }
  const lying = new Lying([104, 105]);
  const a = (await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "l.ts", before: lying, afterDigest: D("y") }] })) as { operationId: string; fileIds: string[] };
  r.core.mark(a.operationId, a.fileIds[0] as string, "replacing");
  r.core.mark(a.operationId, a.fileIds[0] as string, "written");
  r.core.finish(a.operationId);
  const ra = r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: a.operationId, fileIds: [a.fileIds[0] as string], acceptUncertain: true }).operationId;
  assert.equal(Buffer.from(await r.core.readBlob(r.workspace, ra, a.fileIds[0] as string)).toString("hex"), "6869", "its real two bytes");
  r.core.mark(ra, a.fileIds[0] as string, "not_applied");
  r.core.finish(ra);
  let reads = 0;
  const twoFaced = { path: "t.ts", afterDigest: D("y"), get before() {
    reads++;
    return reads === 1 ? Buffer.from("abc") : { byteLength: 3 };
  } };
  const b = (await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [twoFaced as never] })) as { operationId: string; fileIds: string[] };
  assert.equal(reads, 1, "read once");
  r.core.mark(b.operationId, b.fileIds[0] as string, "replacing");
  r.core.mark(b.operationId, b.fileIds[0] as string, "written");
  r.core.finish(b.operationId);
  const rb = r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: b.operationId, fileIds: [b.fileIds[0] as string], acceptUncertain: true }).operationId;
  assert.equal(Buffer.from(await r.core.readBlob(r.workspace, rb, b.fileIds[0] as string)).toString(), "abc");
});
