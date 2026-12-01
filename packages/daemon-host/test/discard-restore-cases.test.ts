// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The restore's cases one by one (DC-4f, docs/design/discard-handler.md section 6): the compare-and-swap never widened by
// acceptUncertain, distinct files never crossed, the mutex between two restores, what a refusal inside the intent leaves,
// the bytes a restore holds and its admission, the source's identity, and the answers under a cancel. Linux only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonError } from "@axis/daemon";
import { discardError } from "../src/discard/errors.js";
import { createBackupAdmission } from "../src/discard/running.js";
import { fileIdOf } from "../src/handlers/review-wire.js";
import { releaseLocks } from "./backup-store-lock.js";
import { hooked } from "./discard-fs-rig.js";
import { newHandlerWorld, openHandlerRig, type HandlerKnobs, type HandlerRig } from "./discard-handler-rig.js";
import { skip } from "./files-admission-rig.js";

after(releaseLocks);
const text = (tag: string): string => Array.from({ length: 20 }, (_, i) => `${tag}${i + 1}\n`).join("");
const edit = (t: string): string => t.replace(/^(\D+)2\n/m, "$1-TWO\n");
async function answer(p: unknown): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    assert.ok(e instanceof DaemonError, String(e));
    return String(e.details?.["reason"] ?? e.code);
  }
}
const read = (r: HandlerRig, p: string): string => readFileSync(join(r.spec.wt, p), "utf8");
const restores = (r: HandlerRig) => r.journal.discardReads.list(r.workspaceId).items.filter((o) => o.kind === "restore");
const restoreRows = (r: HandlerRig) => r.rows().filter((x) => x.action === "worktree.restore_backup");

/** `files` (path -> base text) edited, then discarded one hunk each; the rig reopened with `knobs`. */
async function discarded(files: Record<string, string>, knobs: HandlerKnobs = {}): Promise<{ r: HandlerRig; op: string }> {
  const spec = newHandlerWorld(files);
  for (const [p, t] of Object.entries(files)) writeFileSync(join(spec.wt, p), edit(t));
  const first = await openHandlerRig(spec);
  await first.settlement.start();
  const sels = [];
  for (const p of Object.keys(files)) sels.push(await first.select(p, [0]));
  const op = ((await first.discard(sels)) as { operationId: string }).operationId;
  for (const [p, t] of Object.entries(files)) assert.equal(read(first, p), t, `${p} discarded`);
  await first.close();
  releaseLocks();
  const r = await openHandlerRig(first.spec, knobs);
  await r.settlement.start();
  return { r, op };
}
/** A discard whose write landed but was answered as not placed: settled `uncertain`, consistent with `after`. */
async function uncertainAfter(): Promise<{ r: HandlerRig; op: string }> {
  const T = text("u");
  const spec = newHandlerWorld({ "a.txt": T });
  writeFileSync(join(spec.wt, "a.txt"), edit(T));
  const u = await openHandlerRig(spec, { wrapFs: (fs) => ({
    withWorkspace: (ws, signal, work) => fs.withWorkspace(ws, signal, (w) => work({ intake: w.intake, replace: async (file, data) => (await w.replace(file, data), { kind: "not_placed", tempLeft: false }) })),
  }) });
  await u.settlement.start();
  assert.equal(await answer(u.discard([await u.select("a.txt", [0])])), "changed");
  const op = u.journal.discardReads.list(u.workspaceId).items[0]?.operationId as string;
  await u.close();
  releaseLocks();
  const r = await openHandlerRig(u.spec);
  await r.settlement.start();
  return { r, op };
}

test("acceptUncertain widens the states, never the bytes: a file the user edited after the discard is never overwritten", { skip }, async () => {
  // uncertain (after), then edited by the user: changed, the edit untouched.
  const u = await uncertainAfter();
  writeFileSync(join(u.r.spec.wt, "a.txt"), "the user's own text\n");
  assert.equal(await answer(u.r.restore(u.op, ["a.txt"], { acceptUncertain: true })), "changed");
  assert.equal(read(u.r, "a.txt"), "the user's own text\n");
  assert.equal(restores(u.r).length, 0, "nothing recorded");
  // written, then edited: changed with or without the flag.
  const w = await discarded({ "a.txt": text("w") });
  writeFileSync(join(w.r.spec.wt, "a.txt"), "edited later\n");
  for (const acceptUncertain of [undefined, true] as const) {
    assert.equal(await answer(w.r.restore(w.op, ["a.txt"], acceptUncertain ? { acceptUncertain } : {})), "changed");
    assert.equal(read(w.r, "a.txt"), "edited later\n");
  }
  // A file over the per-file bound now is not the discarded version either.
  writeFileSync(join(w.r.spec.wt, "a.txt"), Buffer.alloc(2 * 1024 * 1024, 0x61));
  assert.equal(await answer(w.r.restore(w.op, ["a.txt"])), "changed");
});

test("a restore_uncertain file holding the restored version answers changed with acceptUncertain (it already holds its original)", { skip }, async () => {
  const { r, op } = await discarded({ "a.txt": text("q") });
  await r.close();
  releaseLocks();
  const fake = await openHandlerRig(r.spec, { wrapFs: (fs) => ({
    withWorkspace: (ws, signal, work) => fs.withWorkspace(ws, signal, (w) => work({ intake: w.intake, replace: async (file, data) => (await w.replace(file, data), { kind: "not_placed", tempLeft: false }) })),
  }) });
  await fake.settlement.start();
  assert.equal(await answer(fake.restore(op, ["a.txt"])), "changed", "the restore placed nothing it could vouch for");
  assert.deepEqual(fake.journal.discardReads.detail(op)?.files.map((f) => [f.state, f.consistentWith]), [["restore_uncertain", "after"]]);
  await fake.close();
  releaseLocks();
  const again = await openHandlerRig(r.spec);
  await again.settlement.start();
  assert.equal(await answer(again.restore(op, ["a.txt"])), "uncertain_needs_decision");
  assert.equal(await answer(again.restore(op, ["a.txt"], { acceptUncertain: true })), "changed");
  assert.equal(read(again, "a.txt"), edit(text("q")), "it holds the restored version, untouched");
});

test("distinct files are never crossed: each gets its own backup, and the reply lists them in the request's order", { skip }, async () => {
  const files = { "a.txt": text("a"), "b.txt": text("b"), "c.txt": text("c") };
  const { r, op } = await discarded(files);
  const reply = (await r.restore(op, ["c.txt", "a.txt", "b.txt"])) as { restored: string[]; lostChange: string[] };
  for (const [p, t] of Object.entries(files)) assert.equal(read(r, p), edit(t), `${p}: its own bytes back`);
  assert.deepEqual(reply.restored, ["c.txt", "a.txt", "b.txt"].map(fileIdOf));
  assert.deepEqual(reply.lostChange, []);
  // The restore rows' key set, pinned.
  for (const row of restoreRows(r)) {
    assert.ok(!("secretFindingCount" in row.payload), "no secret count on a restore row");
    for (const k of Object.keys(row.payload)) assert.ok(["fileCount", "hunkCount", "lostChangeCount", "operationId", "phase", "workspaceId", "sweptCount", "sweepLeft", "sweepFailed", "written", "possiblyWritten", "notApplied", "uncertain"].includes(k), k);
  }
  assert.equal(restoreRows(r)[0]?.payload["hunkCount"], 3, "a restore's hunk count is its file count");
});

test("two restores at once go one after the other: the same file once, another file waits for the first", { skip }, async () => {
  let release!: () => void;
  const paused = new Promise<void>((res) => (release = res));
  let first = true;
  let entered = false;
  const { r, op } = await discarded({ "a.txt": text("a"), "b.txt": text("b") }, { wrapFs: (fs) => ({
    withWorkspace: (ws, signal, work) => fs.withWorkspace(ws, signal, (w) => work({ intake: w.intake, replace: async (file, data) => {
      if (first) {
        first = false;
        entered = true;
        await paused;
      }
      return w.replace(file, data);
    } })),
  }) });
  const one = answer(r.restore(op, ["a.txt"]));
  while (!entered) await new Promise((res) => setTimeout(res, 5));
  const other = answer(r.restore(op, ["b.txt"]));
  const same = answer(r.restore(op, ["a.txt"]));
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(read(r, "b.txt"), text("b"), "the other file waits while the first is inside its replace");
  release();
  assert.deepEqual([await one, await other, await same], ["ok", "ok", "already_restored"]);
  assert.equal(restores(r).length, 2, "one operation per restore that ran");
});

test("a refusal inside the restore's intent records nothing and keeps the key free; a refusal before it too", { skip }, async () => {
  const { r, op } = await discarded({ "a.txt": text("a") }, { revokedAfter: 0 });
  assert.equal(await answer(r.restore(op, ["a.txt"])), "untrusted");
  assert.equal(r.effects.count, 0, "no effect was possible");
  assert.deepEqual([restores(r).length, restoreRows(r).length], [0, 0]);
  assert.equal(r.journal.discardReads.detail(op)?.files[0]?.state, "written", "the source not reserved");
});

test("the bytes a restore holds: its files and the backups it reads, admitted together and kept to the end of the call", { skip }, async () => {
  const admission = createBackupAdmission();
  let atRename = -1;
  const T = text("a");
  const { r, op } = await discarded({ "a.txt": T }, { admission, brokerFs: hooked({ beforeRename: () => void (atRename = admission.inFlight) }) });
  const blob = r.journal.discardReads.privateFiles(op)[0]?.bytes as number;
  assert.equal(await answer(r.restore(op, ["a.txt"])), "ok");
  assert.equal(atRename, Buffer.byteLength(T) + blob, "the file read plus the backup held, still admitted while it writes");
  assert.equal(admission.inFlight, 0, "given back at the end");
  // Backups past the operation's 16 MiB: refused before any read.
  const big = await discarded({ "a.txt": text("b") });
  const reads = big.r.journal.discardReads as unknown as { privateFiles: (id: string) => Array<{ bytes: number }> };
  const real = reads.privateFiles.bind(reads);
  reads.privateFiles = (id) => real(id).map((f) => ({ ...f, bytes: 17 * 1024 * 1024 }));
  assert.equal(await answer(big.r.restore(big.op, ["a.txt"])), "backup_quota");
  assert.equal(restores(big.r).length, 0);
});

test("the source must be a discard of THIS workspace: another workspace of the same data directory, or a restore, is not found", { skip }, async () => {
  const { r, op } = await discarded({ "a.txt": text("a") });
  const other = r.journal.createWorkspace({ projectId: "p", branch: "axis/ws2", baseRef: "main", baseSha: "a".repeat(40), createdBy: "user" }).value.id;
  r.journal.setWorktreePath(other, join(r.spec.root, "ws2"), "user");
  r.journal.transitionWorkspace(other, "READY");
  assert.equal(await answer(r.restoreHandler(r.context(), { id: other, operationId: op, fileIds: [fileIdOf("a.txt")] } as never)), "operation_not_found");
  assert.equal(await answer(r.restore(op, ["a.txt"])), "ok");
  const restoreOp = restores(r)[0]?.operationId as string;
  assert.equal(await answer(r.restore(restoreOp, ["a.txt"])), "operation_not_found", "a restore is not a source");
});

test("a possibly written restore is recorded so; the call's own leftover is swept; a cancel during the gate records nothing", { skip }, async () => {
  const pw = await discarded({ "a.txt": text("a") }, { brokerFs: hooked({ failDirSync: true }) });
  await answer(pw.r.restore(pw.op, ["a.txt"]));
  const rop = restores(pw.r)[0]?.operationId as string;
  assert.deepEqual(pw.r.journal.discardReads.detail(rop)?.files.map((f) => f.state), ["possibly_written"]);
  const left = await discarded({ "a.txt": text("b") }, { brokerFs: hooked({ failTemp: "sync", failTempRemovalOnce: true }) });
  assert.equal(await answer(left.r.restore(left.op, ["a.txt"])), "changed");
  assert.deepEqual(readdirSync(left.r.spec.wt).filter((n) => n.startsWith(".axis-swap-")), []);
  assert.equal(restoreRows(left.r).at(-1)?.payload["sweptCount"], 1);
  const ac = new AbortController();
  const gated = await discarded({ "a.txt": text("c") }, { onAdmit: () => ac.abort() });
  assert.equal(await answer(gated.r.restore(gated.op, ["a.txt"], { signal: ac.signal })), "E_CANCELLED");
  assert.equal(restores(gated.r).length, 0);
});

test("a refusal that happens while the call is cancelled keeps its own answer (a missing backup is not a cancel)", { skip }, async () => {
  const ac = new AbortController();
  const { r, op } = await discarded({ "a.txt": text("a") }, { wrapRestoreCore: (c) => ({ ...c, readBlob: async () => {
    ac.abort();
    throw discardError("backup_missing");
  } }) });
  assert.equal(await answer(r.restore(op, ["a.txt"], { signal: ac.signal })), "backup_missing");
});

test("a restore of a workspace being removed is refused before anything is read (workspace_not_ready)", { skip }, async () => {
  const { r, op } = await discarded({ "a.txt": text("a") });
  r.journal.transitionWorkspace(r.workspaceId, "REMOVING");
  assert.equal(await answer(r.restore(op, ["a.txt"])), "workspace_not_ready");
  assert.equal(restores(r).length, 0);
});
