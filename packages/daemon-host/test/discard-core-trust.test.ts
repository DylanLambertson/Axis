// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard's trust (DC-4e, docs/design/discard-hunks.md section 7): the project trust ticket is spent as the first
// statement of `beginDiscard`, before any read, quota or put, and the synchronous trust conditions (T1, T4) are read again
// inside the intent's transaction. Linux only, like the store.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AxisError, withTransaction } from "@axis/audit";
import { createDiscardCore } from "../src/discard/core.js";
import { mintTicket } from "../src/gate/project-ticket.js";
import { cleanup, coreRig, D, type CoreRig } from "./discard-core-rig.js";

const skip = process.platform === "linux" ? false : "the backup store needs Linux";
after(cleanup);
const blobs = (r: CoreRig): string[] => readdirSync(join(r.dir, "discard-backups")).filter((n) => n.endsWith(".blob"));
async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof AxisError ? String(e.detail["reason"] ?? e.code) : String(e);
  }
}
/** A core over the rig's journal and store on a clock the test moves, counting puts. */
function clocked(r: CoreRig, now: { t: number }) {
  let puts = 0;
  const store = { ...r.store, put: (...a: Parameters<typeof r.store.put>) => (puts++, r.store.put(...a)) };
  const core = createDiscardCore({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, transact: (fn) => withTransaction(r.db, fn), store, now: () => now.t });
  return { core, puts: () => puts };
}
const project = (r: CoreRig, ws = r.workspace): string => r.journal.getWorkspace(ws)?.projectId ?? "";
const files = [{ path: "a.ts", before: Buffer.from("x"), afterDigest: D("y") }];
const base = (r: CoreRig) => ({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files });

test("no ticket, another project's or workspace's, a spent one or a stale one: untrusted before any put or row", { skip }, async () => {
  const r = await coreRig();
  const other = await coreRig(r.dir, { store: r.store });
  const now = { t: 0 };
  const { core, puts } = clocked(r, now);
  const ok = () => true;
  assert.equal(await reason(core.beginDiscard({ ...base(r), ticket: undefined, stillTrusted: ok })), "untrusted", "no ticket");
  assert.equal(await reason(core.beginDiscard({ ...base(r), ticket: "a ticket", stillTrusted: ok })), "untrusted", "not a ticket");
  assert.equal(await reason(core.beginDiscard({ ...base(r), ticket: mintTicket("another project", r.workspace, 0), stillTrusted: ok })), "untrusted", "another project");
  assert.equal(await reason(core.beginDiscard({ ...base(r), ticket: mintTicket(project(r), other.workspace, 0), stillTrusted: ok })), "untrusted", "another workspace");
  const stale = mintTicket(project(r), r.workspace, 0);
  now.t = 1_001;
  assert.equal(await reason(core.beginDiscard({ ...base(r), ticket: stale, stillTrusted: ok })), "untrusted", "older than a second");
  now.t = 0;
  assert.equal(puts(), 0, "no blob was put for any of them");
  assert.deepEqual([blobs(r), r.rows()], [[], []]);
  // A ticket is spent by its first use, even when that use is then refused: it never serves a second call.
  const once = mintTicket(project(r), r.workspace, 0);
  assert.equal(await reason(core.beginDiscard({ ...base(r), hunkCount: 0, ticket: once, stillTrusted: ok })), "not_allowed");
  assert.equal(await reason(core.beginDiscard({ ...base(r), ticket: once, stillTrusted: ok })), "untrusted", "spent");
  assert.equal(await reason(core.beginDiscard({ ...base(r), ticket: mintTicket(project(r), r.workspace, 0), stillTrusted: ok })), "ok");
});

test("the synchronous trust check runs inside the intent's transaction: a revoke there rolls the intent back, blobs removed", { skip }, async () => {
  const r = await coreRig();
  const { core, puts } = clocked(r, { t: 0 });
  const seen: boolean[] = [];
  const checks: Array<[string, () => unknown]> = [
    ["false", () => false],
    ["a throw", () => {
      throw new Error("registry down");
    }],
    ["a truthy non-true", () => 1],
  ];
  for (const [label, check] of checks) {
    // Held at the first read (before any put), failing at the second (inside the transaction, after the blobs).
    let calls = 0;
    const stillTrusted = (): boolean => (++calls === 1 ? true : (seen.push(r.db.isTransaction), check()) as boolean);
    const out = await reason(core.beginDiscard({ ...base(r), ticket: mintTicket(project(r), r.workspace, 0), stillTrusted }));
    assert.equal(out, "untrusted", label);
    assert.deepEqual([blobs(r), r.rows(), r.journal.discardReads.unresolvedIn(r.workspace)], [[], [], undefined], `${label}: nothing kept`);
  }
  assert.deepEqual(seen, [true, true, true], "read inside the transaction, after the blobs");
  // A revoke already recorded at the spend refuses before any put.
  const putsBefore = puts();
  assert.equal(await reason(core.beginDiscard({ ...base(r), ticket: mintTicket(project(r), r.workspace, 0), stillTrusted: () => false })), "untrusted");
  assert.equal(puts(), putsBefore, "no blob put for a revoke already recorded");
  const before = puts();
  assert.equal(await reason(core.beginDiscard({ ...base(r), ticket: mintTicket(project(r), r.workspace, 0), stillTrusted: "yes" as never })), "untrusted", "not a function");
  assert.equal(puts(), before, "refused before any blob is put");
});

test("an abort during the store's usage read is honoured before the first blob is put", { skip }, async () => {
  const r = await coreRig();
  const ac = new AbortController();
  let puts = 0;
  const store = { ...r.store, usage: async () => (ac.abort(), r.store.usage()), put: (...a: Parameters<typeof r.store.put>) => (puts++, r.store.put(...a)) };
  const core = createDiscardCore({ journal: r.journal, audit: { append: (e) => r.log.append(e) }, transact: (fn) => withTransaction(r.db, fn), store, now: () => 0 });
  assert.equal(await reason(core.beginDiscard({ ...base(r), ticket: mintTicket(project(r), r.workspace, 0), stillTrusted: () => true, signal: ac.signal })), "E_CANCELLED");
  assert.deepEqual([puts, blobs(r), r.rows()], [0, [], []]);
});

test("the restore's ticket: every variant is untrusted with no operation, no row, the source untouched; any use spends it", { skip }, async () => {
  const r = await coreRig();
  const other = await coreRig(r.dir, { store: r.store });
  const now = { t: 0 };
  const { core } = clocked(r, now);
  const d = await r.core.beginDiscard(base(r));
  const fileId = d.fileIds[0] as string;
  r.core.mark(d.operationId, fileId, "replacing");
  r.core.mark(d.operationId, fileId, "written");
  r.core.finish(d.operationId);
  const ok = () => true;
  const restore = (ticket: unknown, over: Record<string, unknown> = {}) => () =>
    core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.operationId, fileIds: [fileId], ticket, stillTrusted: ok, ...over } as never);
  const restores = (): number => r.journal.discardReads.list(r.workspace).items.filter((o) => o.kind === "restore").length;
  const sourceState = (): unknown => r.journal.discardReads.detail(d.operationId)?.files[0]?.state;
  const rows = r.rows().length;
  const p = project(r);
  const variants: Array<[string, () => unknown]> = [
    ["missing", () => undefined],
    ["not a ticket", () => "a ticket"],
    ["a forged plain object", () => ({ projectId: p, workspaceId: r.workspace, at: 0, spent: false })],
    ["another project's", () => mintTicket("another project", r.workspace, 0)],
    ["another workspace's", () => mintTicket(p, other.workspace, 0)],
    ["project-only (no workspace)", () => mintTicket(p, undefined, 0)],
    ["from the future", () => mintTicket(p, r.workspace, 5_000)],
  ];
  for (const [name, make] of variants) {
    assert.equal(await reason(Promise.resolve().then(restore(make()))), "untrusted", name);
  }
  const stale = mintTicket(p, r.workspace, 0);
  now.t = 5_001;
  assert.equal(await reason(Promise.resolve().then(restore(stale))), "untrusted", "stale (older than the ticket's life)");
  now.t = 0;
  assert.deepEqual([restores(), r.rows().length, sourceState()], [0, rows, "written"], "nothing recorded, the source untouched");
  // Spent by its first use even when that use is then refused (a file not in the source): it never serves a second call.
  const once = mintTicket(p, r.workspace, 0);
  assert.equal(await reason(Promise.resolve().then(restore(once, { fileIds: ["A".repeat(22)] }))), "file_not_found");
  assert.equal(await reason(Promise.resolve().then(restore(once))), "untrusted", "spent by the earlier refusal");
  // The trust check inside the restore's transaction: a revoke there records nothing, the source not reserved.
  assert.equal(await reason(Promise.resolve().then(restore(mintTicket(p, r.workspace, 0), { stillTrusted: () => false }))), "untrusted");
  assert.deepEqual([restores(), sourceState()], [0, "written"]);
  // Replayed after a success.
  const good = mintTicket(p, r.workspace, 0);
  assert.equal(await reason(Promise.resolve().then(restore(good))), "ok");
  assert.equal(restores(), 1);
  assert.equal(await reason(Promise.resolve().then(restore(good, { acceptUncertain: true }))), "untrusted", "replayed after success");
  assert.equal(restores(), 1);
});
