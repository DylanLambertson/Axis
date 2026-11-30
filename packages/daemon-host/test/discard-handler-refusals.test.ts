// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `discardHunks`'s refusals and its order (DC-4e, docs/design/discard-hunks.md section 3): every refusal before the intent
// leaves no blob, no journal row and no audit row, and the call leaves the running registry however it ends. Linux only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonError } from "@axis/daemon";
import { releaseLocks } from "./backup-store-lock.js";
import { newHandlerWorld, openHandlerRig, type HandlerKnobs, type HandlerRig } from "./discard-handler-rig.js";
import { skip } from "./files-admission-rig.js";

after(releaseLocks);
const TEN = Array.from({ length: 20 }, (_, i) => `l${i + 1}\n`).join("");
const EDITED = TEN.replace("l2\n", "L2\n").replace("l18\n", "L18\n");
async function answer(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    assert.ok(e instanceof DaemonError, String(e));
    return String(e.details?.["reason"] ?? e.code);
  }
}
const blobs = (r: HandlerRig): string[] => readdirSync(join(r.spec.dir, "discard-backups")).filter((n) => n.endsWith(".blob"));
/** Nothing of a discard exists: no blob, no operation, no audit row of the discard. */
function nothing(r: HandlerRig, label: string): void {
  assert.deepEqual([blobs(r), r.journal.discardReads.list(r.workspaceId).items.length, r.rows().filter((x) => x.action === "worktree.discard_hunks").length], [[], 0, 0], label);
  assert.equal(r.running.has(r.workspaceId), false, `${label}: the registry is left`);
}
async function rig(knobs: HandlerKnobs = {}, files: Record<string, string> = { "a.txt": TEN }, edits: Record<string, string> = { "a.txt": EDITED }): Promise<HandlerRig> {
  const spec = newHandlerWorld(files);
  for (const [p, c] of Object.entries(edits)) writeFileSync(join(spec.wt, p), c);
  const r = await openHandlerRig(spec, knobs);
  await r.settlement.start();
  return r;
}

test("the caller and the request: a non-user is bare E_NOT_FOUND, an invalid selection is refused before any review round", { skip }, async () => {
  const r = await rig();
  const sel = await r.select("a.txt", [0]);
  assert.equal(await answer(r.discard([sel], undefined, "plugin")), "E_NOT_FOUND");
  let opened = 0;
  const open = r.review.open.bind(r.review);
  (r.deps.review as { open: typeof open }).open = (...a) => (opened++, open(...a));
  // One file twice: the resolver would take it; the request's schema refuses it first.
  assert.equal(await answer(Promise.resolve(r.handler(r.context(), { id: r.workspaceId, head: sel.head, selection: [sel.item, sel.item] } as never))), "E_INVALID_ARGUMENT");
  assert.equal(await answer(Promise.resolve(r.handler(r.context(), { id: r.workspaceId, head: sel.head, selection: [{ ...sel.item, acknowledgedHunkIds: ["0".repeat(64)] }] } as never))), "E_INVALID_ARGUMENT", "an acknowledgement of a hunk not selected");
  assert.equal(opened, 0, "no round was opened for an invalid request");
  nothing(r, "invalid");
});

test("refused before the intent, nothing written: HEAD moved, a stale selection, a run, the gate, a scanner failure, a cancel", { skip }, async () => {
  const cases: Array<[string, HandlerKnobs, (r: HandlerRig, sel: Awaited<ReturnType<HandlerRig["select"]>>) => Promise<unknown>, string]> = [
    ["HEAD moved", {}, (r, sel) => r.discard([{ ...sel, head: "f".repeat(sel.head.length) }]), "head_moved"],
    ["another version", {}, (r, sel) => r.discard([{ ...sel, item: { ...sel.item, versionId: "a".repeat(64) } }]), "selection_stale"],
    ["a run of the workspace", { runActive: true }, (r, sel) => r.discard([sel]), "run_active"],
    ["the trust gate", { untrusted: true }, (r, sel) => r.discard([sel]), "untrusted"],
    ["a scanner that cannot complete", { scan: async () => Promise.reject(new Error("budget")) }, (r, sel) => r.discard([sel]), "backup_refused"],
    ["the daemon-wide backup admission full", { admission: { acquire: () => undefined, inFlight: 0 } }, (r, sel) => r.discard([sel]), "E_UNAVAILABLE"],
  ];
  for (const [label, knobs, call, expected] of cases) {
    const r = await rig(knobs);
    const sel = await r.select("a.txt", [0]);
    assert.equal(await answer(call(r, sel)), expected, label);
    assert.equal(readFileSync(join(r.spec.wt, "a.txt"), "utf8"), EDITED, `${label}: the file is untouched`);
    nothing(r, label);
  }
  // Cancelled after the gate, at the last point before the intent: E_CANCELLED, nothing put.
  const ac = new AbortController();
  const r = await rig({ onAdmit: () => ac.abort() });
  const sel = await r.select("a.txt", [0]);
  assert.equal(await answer(r.discard([sel], ac.signal)), "E_CANCELLED");
  nothing(r, "cancelled");
});

test("the raw round trip: with an eol conversion the plan's object bytes are not the work tree's, so nothing is written", { skip }, async () => {
  const crlf = TEN.replace(/\n/g, "\r\n");
  const r = await rig({}, { ".gitattributes": "*.txt text eol=crlf\n", "a.txt": TEN }, { "a.txt": crlf.replace("l2\r\n", "L2\r\n") });
  const sel = await r.select("a.txt", [0]);
  assert.equal(await answer(r.discard([sel])), "unsupported_conversion");
  assert.equal(readFileSync(join(r.spec.wt, "a.txt"), "utf8"), crlf.replace("l2\r\n", "L2\r\n"), "never written with LF bytes");
  nothing(r, "conversion");
});

test("a revoke between files stops before the next one: the first is written, the second is not applied, the reply names one", { skip }, async () => {
  // T1/T4 are read before the puts (1), inside the intent (2), before the first file (3) and before the second (4):
  // revoked from the fourth on.
  const r = await rig({ revokedAfter: 3 }, { "a.txt": TEN, "b.txt": TEN }, { "a.txt": EDITED, "b.txt": EDITED });
  const a = await r.select("a.txt", [0]);
  const b = await r.select("b.txt", [0]);
  const reply = (await r.discard([a, b])) as { operationId: string; discarded: Array<{ fileId: string }> };
  assert.deepEqual(reply.discarded.map((d) => d.fileId), [a.item.fileId]);
  assert.equal(readFileSync(join(r.spec.wt, "b.txt"), "utf8"), EDITED, "the second file is untouched");
  const d = r.journal.discardReads.detail(reply.operationId);
  assert.deepEqual([d?.operation.state, d?.files.map((f) => f.state).sort()], ["partial", ["not_applied", "written"]]);
});

test("a call that throws mid-write leaves the registry, and the next call settles what it left instead of answering busy", { skip }, async () => {
  let fail = true;
  const r = await rig({ wrapFs: (fs) => ({
    withWorkspace: (ws, signal, work) => fs.withWorkspace(ws, signal, (w) => work({ intake: w.intake, replace: async (file, data) => {
      if (fail) throw new Error("the disk went away");
      return w.replace(file, data);
    } })),
  }) });
  const sel = await r.select("a.txt", [0]);
  assert.equal(await answer(r.discard([sel])), "E_INTERNAL");
  assert.equal(r.running.has(r.workspaceId), false, "left in the finally");
  const left = r.journal.discardReads.unresolvedIn(r.workspaceId);
  assert.equal(left?.state, "open", "the ended call's operation is still open");
  fail = false;
  const again = await r.select("a.txt", [0]);
  assert.equal(await answer(r.discard([again])), "ok", "settled first, then discarded");
  assert.equal(r.journal.discardReads.detail(left?.operationId as string)?.operation.state, "reconciled");
});

test("two discards of one workspace at once are serialised: never two unresolved operations, the second sees the first's result", { skip }, async () => {
  const r = await rig();
  const sel = await r.select("a.txt", [0]);
  const both = await Promise.all([answer(r.discard([sel])), answer(r.discard([sel]))]);
  assert.deepEqual(both.sort(), ["ok", "selection_stale"].sort());
  assert.equal(r.journal.discardReads.list(r.workspaceId).items.length, 1);
  assert.equal(r.journal.discardReads.unresolvedIn(r.workspaceId), undefined);
});

test("a discard while a release of an earlier operation runs: both complete, one done row each, no orphan blob", { skip }, async () => {
  const r = await rig({}, { "a.txt": TEN, "b.txt": TEN }, { "a.txt": EDITED, "b.txt": EDITED });
  const first = (await r.discard([await r.select("a.txt", [0])])) as { operationId: string };
  const [released, second] = await Promise.all([
    r.release.releaseBackup(first.operationId, { consume: () => true }),
    answer(r.discard([await r.select("b.txt", [0])])),
  ]);
  assert.deepEqual([released, second], [{ released: true }, "ok"]);
  const doneRows = r.rows().filter((x) => x.action === "worktree.release_backup" && x.payload["phase"] === "done");
  assert.equal(doneRows.length, 1);
  assert.equal(blobs(r).length, 1, "the released operation's blob is gone, the second's kept");
});

test("a workspace that is not READY is refused first; a finding is counted into the backup's flag; the registry holds the call", { skip }, async () => {
  const fin = await rig();
  const sel = await fin.select("a.txt", [0]);
  fin.journal.transitionWorkspace(fin.workspaceId, "FINALISED", { outcome: "merged" });
  assert.equal(await answer(fin.discard([sel])), "workspace_not_ready");
  nothing(fin, "finalised");
  let during = false;
  let r: HandlerRig | undefined;
  r = await rig({ scan: async () => 2, onAdmit: () => void (during = r?.running.has(r.workspaceId) === true) });
  const reply = (await r.discard([await r.select("a.txt", [0])])) as { secretInBackup: boolean };
  assert.equal(reply.secretInBackup, true);
  assert.equal(r.rows().find((x) => x.payload["phase"] === "start")?.payload["secretFindingCount"], 2);
  assert.equal(during, true, "registered while the gate is asked, before the core's first effect");
  assert.equal(r.running.has(r.workspaceId), false, "and left after");
});

test("a lost change is in the reply; a file never placed is settled, and a call that placed nothing answers changed", { skip }, async () => {
  const { hooked } = await import("./discard-fs-rig.js");
  const { appendFileSync } = await import("node:fs");
  const lost = await rig({ brokerFs: hooked({ beforeRename: (to) => appendFileSync(to, "late\n") }) });
  const sel = await lost.select("a.txt", [0]);
  const reply = (await lost.discard([sel])) as { lostChange: string[] };
  assert.deepEqual(reply.lostChange, [sel.item.fileId]);
  const refused = await rig({ wrapFs: (fs) => ({
    withWorkspace: (ws, signal, work) => fs.withWorkspace(ws, signal, (w) => work({ intake: w.intake, replace: async () => ({ kind: "not_placed", tempLeft: false }) })),
  }) });
  assert.equal(await answer(refused.discard([await refused.select("a.txt", [0])])), "changed");
  const op = refused.journal.discardReads.list(refused.workspaceId).items[0];
  assert.equal(op?.state, "reconciled", "the file left replacing was observed and settled, not left open");
  assert.equal(readFileSync(join(refused.spec.wt, "a.txt"), "utf8"), EDITED);
});
