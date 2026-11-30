// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard core against a hostile or failing caller and dependencies (DC-4c; docs/design/discard-hunks.md sections 9
// and 10.4): each request field read once; no blob put before a refusal; closed() never throws; in-flight blobs are not
// orphans; nothing before the sweep; a reconciled row is the daemon's; each audit failure rolls its transaction back.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { AxisError, withTransaction } from "@axis/audit";
import { createDiscardCore, type DiscardCoreDeps } from "../src/discard/core.js";
import { closed } from "../src/discard/errors.js";
import { cleanup, coreRig, D, ticketed, type CoreRig, type RigCore } from "./discard-core-rig.js";
import { mintTicket } from "../src/gate/project-ticket.js";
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
const one = (path = "a.ts"): { path: string; before: Uint8Array; afterDigest: string } => ({ path, before: Buffer.from("x"), afterDigest: D("y") });
/** A core over `r`'s journal with its own store and audit wrappers, counting puts. */
function withDeps(r: CoreRig, o: { store?: Partial<DiscardCoreDeps["store"]>; audit?: DiscardCoreDeps["audit"]; journal?: DiscardCoreDeps["journal"] } = {}): { core: RigCore; puts: () => number } {
  let puts = 0;
  const inner = { ...r.store, ...o.store } as DiscardCoreDeps["store"];
  const store = { ...inner, put: (...a: Parameters<typeof r.store.put>) => (puts++, inner.put(...a)) } as DiscardCoreDeps["store"];
  const core = ticketed(createDiscardCore({ journal: o.journal ?? r.journal, audit: o.audit ?? { append: (e) => r.log.append(e) }, transact: (fn) => withTransaction(r.db, fn), store, now: () => 0 }), r.journal);
  return { core, puts: () => puts };
}

test("each request field is read once: a getter answering READY then REMOVING, a count turning into text, a growing length", { skip }, async () => {
  const r = await coreRig();
  const { core, puts } = withDeps(r);
  const reads: Record<string, number> = {};
  const ticket = mintTicket(r.journal.getWorkspace(r.workspace)?.projectId ?? "", r.workspace, 0);
  const req = new Proxy({ ticket, stillTrusted: () => true, workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one()] }, { get: (t, k) => ((reads[String(k)] = (reads[String(k)] ?? 0) + 1), Reflect.get(t, k)) });
  await core.beginDiscard(req);
  for (const k of ["ticket", "stillTrusted", "workspaceId", "hunkCount", "secretFindingCount", "files"]) assert.equal(reads[k], 1, k);
  let n = 0;
  const files = new Proxy([one("p.ts")], { get: (t, k) => (k === "length" ? (++n === 1 ? 1 : 300) : Reflect.get(t, k)) });
  const r2 = await coreRig();
  const w = withDeps(r2);
  await w.core.beginDiscard({ workspaceId: r2.workspace, hunkCount: 1, secretFindingCount: 0, files: files as never });
  assert.deepEqual([n, w.puts()], [1, 1], "one length read, the bound checked on that value");
  assert.equal(puts(), 1);
  assert.equal(await reason(w.core.beginDiscard({ workspaceId: r2.workspace, hunkCount: 1, secretFindingCount: "src/a.ts sha256:00" as never, files: [one()] })), "not_allowed");
});

test("the audit keeps a count only as a non-negative safe integer: text under a count's name is dropped", { skip }, async () => {
  const r = await coreRig();
  r.log.append({ actor: "user", action: "worktree.discard_hunks", target: "workspace:w", outcome: "success", payload: { workspaceId: "w", fileCount: "src/a.ts", secretFindingCount: -1, hunkCount: 1.5, written: 3 } });
  const stored = JSON.parse(String((r.db.prepare("SELECT payload FROM audit_events ORDER BY seq DESC LIMIT 1").get() as { payload: string }).payload)) as Record<string, unknown>;
  assert.deepEqual([stored["fileCount"], stored["secretFindingCount"], stored["hunkCount"], stored["written"], stored["_omitted"]], [undefined, undefined, undefined, 3, 3]);
});

test("refused before any effect means no put at all: a workspace not READY, over 16 MiB, a path twice, a hole, a malformed path", { skip }, async () => {
  const r = await coreRig();
  const { core, puts } = withDeps(r);
  const big = Array.from({ length: 17 }, (_, i) => ({ path: `f${i}`, before: new Uint8Array(1024 * 1024), afterDigest: D(String(i)) }));
  const sparse = [one("a")];
  sparse[2] = one("c");
  for (const [label, req, want] of [
    ["16 MiB", { workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: big }, "backup_quota"],
    ["a path twice", { workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("a"), one("a")] }, "not_allowed"],
    ["a hole", { workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: sparse }, "not_allowed"],
    ["a lone surrogate", { workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("a\uD800b")] }, "not_allowed"],
    ["not READY", { workspaceId: "no-such", hunkCount: 1, secretFindingCount: 0, files: [one()] }, "workspace_not_ready"],
  ] as const) {
    assert.equal(await reason(core.beginDiscard(req as never)), want, label);
    assert.equal(puts(), 0, `${label}: nothing put`);
  }
});

test("nothing before the store's sweep: a core call then is unavailable and does not start the store", { skip }, async () => {
  const r = await coreRig();
  const { core } = withDeps(r, { store: { sweepState: () => "not_run" } });
  assert.equal(await reason(core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one()] })), "E_UNAVAILABLE");
  assert.equal(await reason(() => core.beginRestore({ workspaceId: r.workspace, sourceOperationId: "x".repeat(22), fileIds: ["y".repeat(22)] })), "E_UNAVAILABLE");
});

test("this core's in-flight intents are not orphans of another workspace; a usage() that fails or lies is unavailable", { skip }, async () => {
  const r = await coreRig();
  let hold = (): void => undefined;
  const held = new Promise<void>((res) => (hold = res));
  let holding = false;
  const store = {
    put: async (...a: Parameters<typeof r.store.put>) => {
      const p = await r.store.put(...a);
      if (holding) await held; // the blob is on disk, the intent not yet committed
      return p;
    },
    // Every operation without a live row reported as the whole 256 MiB: an in-flight intent would crowd any other workspace.
    usage: async () => new Map([...(await r.store.usage())].map(([op, b]) => [op, r.journal.discardReads.isLive(op) ? b : 256 * 1024 * 1024])),
  };
  const { core } = withDeps(r, { store });
  const other = await coreRig(r.dir, { store: r.store });
  holding = true;
  const b = core.beginDiscard({ workspaceId: other.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("b.ts")] });
  await new Promise((res) => setTimeout(res, 30));
  holding = false;
  assert.equal(await reason(core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("a.ts")] })), "ok", "B's blob in flight is B's, not an orphan");
  hold();
  await b;
  assert.equal(await reason(withDeps(r, { store: { usage: () => Promise.reject(new Error("EIO")) } }).core.beginDiscard({ workspaceId: other.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("c.ts")] })), "E_UNAVAILABLE");
});

test("closed() never throws and never passes text: a throwing name getter, a proxy, a throwing detail, a raw busy database", () => {
  const nasty = [
    Object.defineProperty(new Error("disk at /secret"), "name", { get: () => { throw new Error("x"); } }),
    new Proxy({}, { getPrototypeOf: () => { throw new Error("trap"); } }),
    Object.defineProperty(new AxisError("E_INTERNAL", "x", {}), "detail", { get: () => { throw new Error("y"); } }),
  ];
  for (const e of nasty) {
    const c = closed(e);
    assert.equal(c.code, "E_INTERNAL");
    assert.equal(c.message, "The discard could not be recorded");
  }
  assert.equal(closed(new AxisError("E_UNAVAILABLE", "Database busy", { sqlite: 5 })).code, "E_UNAVAILABLE");
  assert.equal(closed(Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 })).code, "E_UNAVAILABLE");
  assert.equal(closed(new Error("disk I/O at /secret")).message, "The discard could not be recorded", "a defect's own message never passes");
  assert.equal(closed(new AxisError("E_INVALID_ARGUMENT", "bad")).code, "E_INTERNAL", "an invalid argument past the core's checks is its defect");
});

test("each audit failure rolls its own transaction back: a restore's start, a finish's done, a settlement's reconciled", { skip }, async () => {
  const r = await coreRig();
  const ok = withDeps(r).core;
  const d = await ok.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one()] });
  const f = d.fileIds[0] as string;
  let failOn = "";
  const { core } = withDeps(r, { audit: { append: (e) => {
    if ((e.payload as { phase?: string }).phase === failOn) throw new Error("the audit write failed");
    return r.log.append(e);
  } } });
  core.mark(d.operationId, f, "replacing");
  core.mark(d.operationId, f, "written");
  failOn = "done";
  assert.equal(await reason(() => core.finish(d.operationId)), "E_INTERNAL");
  assert.equal(r.journal.discardReads.detail(d.operationId)?.operation.state, "open", "finish rolled back");
  failOn = "reconciled";
  assert.equal(await reason(() => core.settle(d.operationId, () => "after")), "E_INTERNAL");
  assert.equal(r.journal.discardReads.detail(d.operationId)?.operation.state, "open", "settle rolled back");
  failOn = "";
  core.finish(d.operationId);
  failOn = "start";
  assert.equal(await reason(() => core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.operationId, fileIds: [f] })), "E_INTERNAL");
  assert.equal(r.journal.discardReads.list(r.workspace).items.length, 1, "no restore recorded");
  assert.equal(r.journal.discardReads.detail(d.operationId)?.files[0]?.state, "written", "nor its reservation");
  failOn = "";
  const rest = core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.operationId, fileIds: [f] });
  assert.deepEqual(r.journal.discardReads.privateFiles(rest.operationId).map((x) => x.bytes), [0], "a restore holds no blob of its own");
  core.mark(rest.operationId, f, "replacing");
  core.settle(rest.operationId, () => "neither");
  const actor = (r.db.prepare("SELECT actor FROM audit_events WHERE payload LIKE '%reconciled%' ORDER BY seq DESC LIMIT 1").get() as { actor: string }).actor;
  assert.equal(actor, "daemon", "settlement is the daemon's act");
});

test("quota boundaries: 999 retained operations admit one more, 1,000 refuse; bytes are re-checked in the transaction", { skip }, async () => {
  const r = await coreRig();
  let retained = { operations: 999, bytes: 0 };
  const journal = new Proxy(r.journal, {
    get(t, k) {
      if (k !== "discardReads") {
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      }
      const reads = t.discardReads;
      return new Proxy(reads, { get: (rt, rk) => (rk === "retained" ? () => retained : ((v: unknown) => (typeof v === "function" ? v.bind(rt) : v))(Reflect.get(rt, rk))) });
    },
  });
  let after = (): void => undefined;
  const { core, puts } = withDeps(r, { journal, store: { put: async (...a: Parameters<typeof r.store.put>) => {
    const p = await r.store.put(...a);
    after();
    return p;
  } } });
  const first = await core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one()] });
  core.settle(first.operationId, () => "after");
  retained = { operations: 1_000, bytes: 0 };
  const before = puts();
  assert.equal(await reason(core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("b")] })), "backup_quota");
  assert.equal(puts(), before, "refused before any blob");
  retained = { operations: 0, bytes: 0 };
  after = () => void (retained = { operations: 0, bytes: 256 * 1024 * 1024 }); // another call's bytes committed during the blobs
  assert.equal(await reason(core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("c")] })), "backup_quota");
});

test("a store that wrote other bytes than given is a defect: refused and removed; acceptUncertain only as true", { skip }, async () => {
  const r = await coreRig();
  const { core } = withDeps(r, { store: { put: async (...a: Parameters<typeof r.store.put>) => ({ ...(await r.store.put(...a)), digest: D("other") }) } });
  assert.equal(await reason(core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one()] })), "E_INTERNAL");
  assert.equal(r.journal.discardReads.list(r.workspace).items.length, 0);
  const ok = withDeps(r).core;
  const d = await ok.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one()] });
  ok.mark(d.operationId, d.fileIds[0] as string, "replacing");
  ok.settle(d.operationId, () => "after");
  for (const v of ["true", 1, {}]) assert.equal(await reason(() => ok.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.operationId, fileIds: [d.fileIds[0] as string], acceptUncertain: v as never })), "uncertain_needs_decision", String(v));
});

test("a caller's mistake is not_allowed before any journal call: a malformed id anywhere, a file named twice in a restore", { skip }, async () => {
  const r = await coreRig();
  const { core } = withDeps(r);
  const d = await core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one()] });
  const f = d.fileIds[0] as string;
  core.mark(d.operationId, f, "replacing");
  core.mark(d.operationId, f, "written");
  core.finish(d.operationId);
  const bad = ["../x", "short", 7, { toString: () => d.operationId }];
  for (const b of bad) {
    assert.equal(await reason(() => core.beginRestore({ workspaceId: r.workspace, sourceOperationId: b as never, fileIds: [f] })), "not_allowed", `source ${String(b)}`);
    assert.equal(await reason(() => core.mark(b as never, f, "replacing")), "not_allowed", `mark ${String(b)}`);
    assert.equal(await reason(() => core.mark(d.operationId, b as never, "replacing")), "not_allowed", `mark file ${String(b)}`);
    assert.equal(await reason(() => core.finish(b as never)), "not_allowed", `finish ${String(b)}`);
    assert.equal(await reason(() => core.settle(b as never, () => "after")), "not_allowed", `settle ${String(b)}`);
    assert.equal(await reason(core.readBlob(r.workspace, b as never, f)), "not_allowed", `read ${String(b)}`);
  }
  assert.equal(await reason(() => core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.operationId, fileIds: [f, f] })), "not_allowed", "a file named twice");
  const rest = core.beginRestore({ workspaceId: r.workspace, sourceOperationId: d.operationId, fileIds: [f] });
  assert.equal(await reason(core.readBlob(r.workspace, rest.operationId, "../x" as never)), "not_allowed", "a malformed file id");
});

test("a refused intent whose blob could not be removed is an orphan again; readBlob before the sweep and a NaN usage are unavailable", { skip }, async () => {
  const r = await coreRig();
  const other = await coreRig(r.dir, { store: r.store });
  // The first intent's blob lands, its journal begin refuses (busy), and its removal fails: the blob stays, an orphan.
  const busy = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("busy.ts")] });
  let report = false;
  const store = {
    remove: () => Promise.reject(new Error("EIO")),
    usage: async () => new Map([...(await r.store.usage())].map(([op, b]) => [op, report && !r.journal.discardReads.isLive(op) ? 256 * 1024 * 1024 : b])),
  };
  const { core } = withDeps(r, { store });
  assert.equal(await reason(core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("left.ts")] })), "operation_busy");
  report = true;
  assert.equal(await reason(core.beginDiscard({ workspaceId: other.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("next.ts")] })), "backup_quota", "the left blob counts as an orphan: its id left the in-flight set");
  void busy;
  const notSwept = withDeps(r, { store: { sweepState: () => "not_run" } }).core;
  assert.equal(await reason(notSwept.readBlob(r.workspace, "x".repeat(22), "y".repeat(22))), "E_UNAVAILABLE");
  const nan = withDeps(r, { store: { usage: async () => new Map([["z".repeat(22), Number.NaN]]) } }).core;
  assert.equal(await reason(nan.beginDiscard({ workspaceId: other.workspace, hunkCount: 1, secretFindingCount: 0, files: [one("nan.ts")] })), "E_UNAVAILABLE");
});
