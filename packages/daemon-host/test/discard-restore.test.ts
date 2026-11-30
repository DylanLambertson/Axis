// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `restoreBackup` over real pieces (DC-4f, docs/design/discard-hunks.md section 10.2): a discarded file comes back byte for
// byte, its source is marked restored, and every refusal before the intent writes nothing. Linux only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonError } from "@axis/daemon";
import { releaseLocks } from "./backup-store-lock.js";
import { newHandlerWorld, openHandlerRig, type HandlerKnobs, type HandlerRig } from "./discard-handler-rig.js";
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
/** A workspace where `paths` were edited and then discarded (one hunk each); the discard's operation id. */
async function discarded(paths: readonly string[] = ["a.txt"], knobs: HandlerKnobs = {}): Promise<{ r: HandlerRig; op: string }> {
  const spec = newHandlerWorld(Object.fromEntries(paths.map((p) => [p, TEN])));
  for (const p of paths) writeFileSync(join(spec.wt, p), EDITED);
  const r = await openHandlerRig(spec, knobs);
  await r.settlement.start();
  const sels = [];
  for (const p of paths) sels.push(await r.select(p, [0]));
  const reply = (await r.discard(sels)) as { operationId: string };
  for (const p of paths) assert.equal(readFileSync(join(spec.wt, p), "utf8"), TEN, "discarded");
  return { r, op: reply.operationId };
}
const restoreRows = (r: HandlerRig): unknown[] => r.rows().filter((x) => x.action === "worktree.restore_backup").map((x) => x.payload["phase"]);

test("a discarded file comes back byte for byte; the source is marked restored; the restore is its own audited operation", { skip }, async () => {
  const { r, op } = await discarded(["a.txt", "b.txt"]);
  const reply = (await r.restore(op, ["a.txt"])) as { operationId: string; restored: string[]; lostChange: string[] };
  assert.equal(readFileSync(join(r.spec.wt, "a.txt"), "utf8"), EDITED, "the discarded change is back");
  assert.equal(readFileSync(join(r.spec.wt, "b.txt"), "utf8"), TEN, "the file not named stays discarded");
  const { fileIdOf } = await import("../src/handlers/review-wire.js");
  assert.deepEqual([reply.restored, reply.lostChange], [[fileIdOf("a.txt")], []]);
  assert.notEqual(reply.operationId, op);
  const source = r.journal.discardReads.detail(op);
  assert.deepEqual(source?.files.map((f) => f.state).sort(), ["restored", "written"]);
  assert.deepEqual(r.journal.discardReads.detail(reply.operationId)?.operation.state, "done");
  assert.deepEqual(restoreRows(r), ["start", "done"]);
  assert.equal(await answer(r.restore(op, ["a.txt"])), "already_restored", "a second restore of the same file");
  assert.equal(r.running.has(r.workspaceId), false);
});

test("refused before the intent, nothing written: a non-user, another operation, a file not in it, a changed file, a run, the gate", { skip }, async () => {
  const { r, op } = await discarded(["a.txt"]);
  const untouched = (label: string): void => {
    assert.equal(readFileSync(join(r.spec.wt, "a.txt"), "utf8"), TEN, `${label}: untouched`);
    assert.deepEqual(restoreRows(r), [], `${label}: no restore recorded`);
  };
  assert.equal(await answer(r.restore(op, ["a.txt"], { actor: "plugin" })), "E_NOT_FOUND");
  untouched("non-user");
  assert.equal(await answer(r.restore("Z".repeat(22), ["a.txt"])), "operation_not_found");
  untouched("unknown operation");
  assert.equal(await answer(r.restore(op, ["b.txt"])), "file_not_found");
  untouched("a file not in the operation");
  writeFileSync(join(r.spec.wt, "a.txt"), "edited since\n");
  assert.equal(await answer(r.restore(op, ["a.txt"])), "changed");
  assert.equal(readFileSync(join(r.spec.wt, "a.txt"), "utf8"), "edited since\n");
  writeFileSync(join(r.spec.wt, "a.txt"), TEN);
  await r.close();
  releaseLocks();
  const run = await openHandlerRig(r.spec, { runActive: true });
  await run.settlement.start();
  assert.equal(await answer(run.restore(op, ["a.txt"])), "run_active");
  await run.close();
  releaseLocks();
  const gate = await openHandlerRig(r.spec, { untrusted: true });
  await gate.settlement.start();
  assert.equal(await answer(gate.restore(op, ["a.txt"])), "untrusted");
  assert.equal(readFileSync(join(r.spec.wt, "a.txt"), "utf8"), TEN);
  assert.deepEqual(restoreRows(gate), []);
});

test("by the source's state: a released backup, a file never applied, an uncertain file only with acceptUncertain", { skip }, async () => {
  const released = await discarded(["a.txt"]);
  await released.r.release.releaseBackup(released.op, { consume: () => true });
  assert.equal(await answer(released.r.restore(released.op, ["a.txt"])), "backup_released");
  // A file whose write landed but whose call could not tell (here: a replace that wrote and answered not placed) settles
  // uncertain, consistent with the discarded version: restorable only with acceptUncertain.
  const spec = newHandlerWorld({ "a.txt": TEN });
  writeFileSync(join(spec.wt, "a.txt"), EDITED);
  const u = await openHandlerRig(spec, { wrapFs: (fs) => ({
    withWorkspace: (ws, signal, work) => fs.withWorkspace(ws, signal, (w) => work({ intake: w.intake, replace: async (file, data) => {
      await w.replace(file, data);
      return { kind: "not_placed", tempLeft: false };
    } })),
  }) });
  await u.settlement.start();
  assert.equal(await answer(u.discard([await u.select("a.txt", [0])])), "changed", "the call placed nothing it could vouch for");
  const op = u.journal.discardReads.list(u.workspaceId).items[0]?.operationId as string;
  assert.deepEqual(u.journal.discardReads.detail(op)?.files.map((f) => [f.state, f.consistentWith]), [["uncertain", "after"]]);
  // The same workspace, reopened without the fake write.
  await u.close();
  releaseLocks();
  const plain = await openHandlerRig(u.spec);
  await plain.settlement.start();
  assert.equal(await answer(plain.restore(op, ["a.txt"])), "uncertain_needs_decision");
  assert.equal(readFileSync(join(spec.wt, "a.txt"), "utf8"), TEN, "untouched");
  assert.equal(await answer(plain.restore(op, ["a.txt"], { acceptUncertain: true })), "ok");
  assert.equal(readFileSync(join(spec.wt, "a.txt"), "utf8"), EDITED, "restored with the decision");
});

test("a backup that is missing refuses before any file is touched, and the restore ends with its files not applied", { skip }, async () => {
  const { r, op } = await discarded(["a.txt"]);
  for (const n of readdirSync(join(r.spec.dir, "discard-backups"))) rmSync(join(r.spec.dir, "discard-backups", n));
  assert.equal(await answer(r.restore(op, ["a.txt"])), "backup_missing");
  assert.equal(readFileSync(join(r.spec.wt, "a.txt"), "utf8"), TEN, "untouched");
  const restores = r.journal.discardReads.list(r.workspaceId).items.filter((o) => o.kind === "restore");
  assert.equal(restores.length, 1);
  assert.deepEqual(r.journal.discardReads.detail(restores[0]?.operationId as string)?.files.map((f) => f.state), ["not_applied"]);
  assert.equal(r.journal.discardReads.unresolvedIn(r.workspaceId), undefined, "nothing left open");
});

test("a revoke between files stops the restore before the next file", { skip }, async () => {
  const { r, op } = await discarded(["a.txt", "b.txt"]);
  // Reopen with a revoke from the third check on: the intent's (1), before file 1 (2), before file 2 (3).
  await r.close();
  releaseLocks();
  const again = await openHandlerRig(r.spec, { revokedAfter: 2 });
  await again.settlement.start();
  const reply = (await again.restore(op, ["a.txt", "b.txt"])) as { restored: string[] };
  assert.equal(reply.restored.length, 1);
  const texts = ["a.txt", "b.txt"].map((p) => readFileSync(join(r.spec.wt, p), "utf8")).sort();
  assert.deepEqual(texts, [EDITED, TEN].sort(), "one file back, the other still discarded");
});

test("a file never applied answers not_applied, and one left uncertain holding the original needs the decision, not changed", { skip }, async () => {
  // A revoke between files: the first written, the second never applied (and never touched). The discard reads trust
  // before its puts (1), inside its intent (2) and before each file (3, 4): revoked from the fourth.
  const spec = newHandlerWorld({ "a.txt": TEN, "b.txt": TEN });
  for (const p of ["a.txt", "b.txt"]) writeFileSync(join(spec.wt, p), EDITED);
  const r = await openHandlerRig(spec, { revokedAfter: 3 });
  await r.settlement.start();
  const op = ((await r.discard([await r.select("a.txt", [0]), await r.select("b.txt", [0])])) as { operationId: string }).operationId;
  await r.close();
  releaseLocks();
  const plain = await openHandlerRig(r.spec);
  await plain.settlement.start();
  const states = new Map(plain.journal.discardReads.detail(op)?.files.map((f) => [f.state, f]) ?? []);
  assert.ok(states.has("not_applied") && states.has("written"));
  const neverApplied = ["a.txt", "b.txt"].find((p) => readFileSync(join(spec.wt, p), "utf8") === EDITED) as string;
  assert.equal(await answer(plain.restore(op, [neverApplied])), "not_applied");
  await plain.close();
  releaseLocks();
  // A write refused before its rename: the file still holds the original, settled uncertain consistent with before.
  const u = newHandlerWorld({ "a.txt": TEN });
  writeFileSync(join(u.wt, "a.txt"), EDITED);
  const refusing = await openHandlerRig(u, { wrapFs: (fs) => ({
    withWorkspace: (ws, signal, work) => fs.withWorkspace(ws, signal, (w) => work({ intake: w.intake, replace: async () => ({ kind: "not_placed", tempLeft: false }) })),
  }) });
  await refusing.settlement.start();
  assert.equal(await answer(refusing.discard([await refusing.select("a.txt", [0])])), "changed");
  const uop = refusing.journal.discardReads.list(refusing.workspaceId).items[0]?.operationId as string;
  assert.deepEqual(refusing.journal.discardReads.detail(uop)?.files.map((f) => [f.state, f.consistentWith]), [["uncertain", "before"]]);
  await refusing.close();
  releaseLocks();
  const again = await openHandlerRig(refusing.spec);
  await again.settlement.start();
  assert.equal(await answer(again.restore(uop, ["a.txt"])), "uncertain_needs_decision");
});

test("a workspace not READY is refused first; an ended call's operation is settled first; the registry holds the call; nothing restored is changed", { skip }, async () => {
  const { r, op } = await discarded(["a.txt", "b.txt"]);
  // An ended call left an operation open (its write threw): the restore settles it first, never answering busy.
  await r.close();
  releaseLocks();
  let fail = true;
  let during = false;
  let throwing: HandlerRig | undefined;
  throwing = await openHandlerRig(r.spec, {
    onAdmit: () => void (during = throwing?.running.has(throwing.workspaceId) === true),
    wrapFs: (fs) => ({
      withWorkspace: (ws, signal, work) => fs.withWorkspace(ws, signal, (w) => work({ intake: w.intake, replace: async (file, data) => {
        if (fail) throw new Error("the disk went away");
        return w.replace(file, data);
      } })),
    }),
  });
  await throwing.settlement.start();
  assert.equal(await answer(throwing.restore(op, ["a.txt"])), "E_INTERNAL", "this restore's own write threw");
  assert.ok(throwing.journal.discardReads.unresolvedIn(throwing.workspaceId) !== undefined, "and left its operation open");
  assert.equal(during, true, "registered while the gate was asked");
  assert.equal(throwing.running.has(throwing.workspaceId), false, "and left after the throw");
  // The same process, started long ago: only the call's own live settlement can clear the ended call's operation.
  fail = false;
  assert.equal(await answer(throwing.restore(op, ["b.txt"])), "ok", "settled first, then restored, never busy");
  const again = throwing;
  // A workspace that is not READY.
  again.journal.transitionWorkspace(again.workspaceId, "FINALISED", { outcome: "merged" });
  assert.equal(await answer(again.restore(op, ["a.txt"])), "workspace_not_ready");
  await again.close();
  releaseLocks();
  // A restore that placed nothing: changed, and its operation settled rather than left open.
  const n = await discarded(["a.txt"]);
  await n.r.close();
  releaseLocks();
  const refusing = await openHandlerRig(n.r.spec, { wrapFs: (fs) => ({
    withWorkspace: (ws, signal, work) => fs.withWorkspace(ws, signal, (w) => work({ intake: w.intake, replace: async () => ({ kind: "not_placed", tempLeft: false }) })),
  }) });
  await refusing.settlement.start();
  assert.equal(await answer(refusing.restore(n.op, ["a.txt"])), "changed");
  assert.equal(refusing.journal.discardReads.unresolvedIn(refusing.workspaceId), undefined, "settled, not left open");
});

test("the restore keeps its key from the commit on, stops before a file on a cancel or a revoke, and maps the workspace call's own refusals", { skip }, async () => {
  const { DiscardFsRefusal } = await import("../src/bindings/discard-fs.js");
  const { createBackupAdmission } = await import("../src/discard/running.js");
  // Cancelled right after the restore's intent commits: E_CANCELLED, nothing written, the key kept.
  const d = await discarded(["a.txt"]);
  await d.r.close();
  releaseLocks();
  const ac = new AbortController();
  const admission = createBackupAdmission();
  const c = await openHandlerRig(d.r.spec, { admission, wrapRestoreCore: (core) => ({ ...core, beginRestore: (req) => {
    const out = core.beginRestore(req);
    ac.abort();
    return out;
  } }) });
  await c.settlement.start();
  assert.equal(await answer(c.restore(d.op, ["a.txt"], { signal: ac.signal })), "E_CANCELLED");
  assert.equal(c.effects.count, 1, "the key is kept: the intent was committed");
  assert.equal(readFileSync(join(c.spec.wt, "a.txt"), "utf8"), TEN);
  assert.equal(admission.inFlight, 0, "the admission is given back");
  await c.close();
  releaseLocks();
  // A revoke before any write: untrusted (reads: inside the intent (1), before the first file (2)).
  const v = await openHandlerRig(d.r.spec, { revokedAfter: 1 });
  await v.settlement.start();
  assert.equal(await answer(v.restore(d.op, ["a.txt"])), "untrusted");
  assert.equal(readFileSync(join(v.spec.wt, "a.txt"), "utf8"), TEN);
  await v.close();
  releaseLocks();
  // The workspace call refused as a whole.
  for (const [reason, expected] of [["not_found", "workspace_not_ready"], ["unavailable", "E_UNAVAILABLE"]] as const) {
    const w = await openHandlerRig(d.r.spec, { wrapFs: () => ({ withWorkspace: async () => Promise.reject(new DiscardFsRefusal(reason)) }) });
    await w.settlement.start();
    assert.equal(await answer(w.restore(d.op, ["a.txt"])), expected, reason);
    await w.close();
    releaseLocks();
  }
  // Over the 16 MiB of one operation by size (reported by the file system before any read): backup_quota.
  const big = await openHandlerRig(d.r.spec, { wrapFs: (fs) => ({ withWorkspace: (ws, sig, work) => fs.withWorkspace(ws, sig, (w) => work({ intake: async (paths, reserve) => {
    reserve?.(17 * 1024 * 1024);
    return w.intake(paths);
  }, replace: w.replace })) }) });
  await big.settlement.start();
  assert.equal(await answer(big.restore(d.op, ["a.txt"])), "backup_quota");
  await big.close();
  releaseLocks();
  // The admission full: E_UNAVAILABLE, nothing recorded.
  const full = await openHandlerRig(d.r.spec, { admission: { acquire: () => undefined, inFlight: 0 } });
  await full.settlement.start();
  const restores = (): number => full.journal.discardReads.list(full.workspaceId).items.filter((o) => o.kind === "restore").length;
  const before = restores();
  assert.equal(await answer(full.restore(d.op, ["a.txt"])), "E_UNAVAILABLE");
  assert.equal(restores(), before, "no restore recorded");
});
