// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A replay of the same discard (DC-4e, docs/design/discard-handler.md section 2): through the daemon's real pipeline, the
// same idempotency key returns the stored reply and never reaches the handler, so no second ticket is asked for and nothing
// is discarded twice. Linux only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Daemon, MemoryIdempotencyStore, memoryPair, protocolRegistry, type ContractRegistry, type Handler } from "@axis/daemon";
import { lookupMethodIn, plannedContracts } from "@axis/protocol";
import { InMemoryTrustRegistry, RuleTablePolicy } from "../src/index.js";
import { PLANNED_RULES } from "../src/policy/index.js";
import { Client } from "./approvals-rig.js";
import { releaseLocks } from "./backup-store-lock.js";
import { newHandlerWorld, openHandlerRig } from "./discard-handler-rig.js";
import { verifier } from "./files-pipeline-rig.js";
import { skip } from "./files-admission-rig.js";

after(releaseLocks);
const TEN = Array.from({ length: 20 }, (_, i) => `l${i + 1}\n`).join("");

test("the same key twice: one discard, one gate admission, and the stored reply the second time", { skip }, async (t) => {
  const spec = newHandlerWorld({ "a.txt": TEN });
  writeFileSync(join(spec.wt, "a.txt"), TEN.replace("l2\n", "L2\n"));
  let admissions = 0;
  const r = await openHandlerRig(spec, { onAdmit: () => void admissions++ });
  await r.settlement.start();
  const sel = await r.select("a.txt", [0]);
  let calls = 0;
  const counted: Handler = (context, payload) => (calls++, r.handler(context, payload));
  const served: ContractRegistry = {
    lookup: (c, v, m) => (c === "axis.worktrees" && m === "discardHunks" ? lookupMethodIn(plannedContracts, c, v, m) : protocolRegistry.lookup(c, v, m)),
    versions: (c) => protocolRegistry.versions(c),
  };
  const trust = new InMemoryTrustRegistry();
  trust.set({ windowId: "win-1" }, true);
  const rules = { "axis.worktrees/1.discardHunks": PLANNED_RULES["axis.worktrees/1.discardHunks"] as never };
  const daemon = new Daemon({ identity: verifier, audit: { append: () => undefined }, registry: served, idempotency: new MemoryIdempotencyStore(), policy: new RuleTablePolicy(trust, rules) });
  daemon.register("axis.worktrees", 1, { discardHunks: counted });
  const { client, server } = memoryPair();
  t.after(() => {
    daemon.stop();
    client.close();
  });
  const c = new Client(client);
  daemon.accept(server, "user#conn-1#desktop");
  client.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: "axis.worktrees", versions: [1] }] });
  await c.until((m) => m.type !== undefined);
  const payload = { id: r.workspaceId, head: sel.head, selection: [sel.item] };
  const key = globalThis.crypto.randomUUID(); // the envelope takes a v4 UUID
  const first = (await c.call("axis.worktrees", "discardHunks", payload, key)) as { result?: { operationId: string } };
  const second = (await c.call("axis.worktrees", "discardHunks", payload, key)) as { result?: { operationId: string } };
  assert.ok(first.result !== undefined, JSON.stringify(first));
  assert.deepEqual(second.result, first.result, "the stored reply");
  assert.deepEqual([calls, admissions], [1, 1], "the handler, and so the gate and the ticket, reached once");
  assert.equal(r.journal.discardReads.list(r.workspaceId).items.length, 1, "one operation");
});

test("a call that fails after its intent committed keeps its key: the retry is refused, never run again", { skip }, async (t) => {
  const spec = newHandlerWorld({ "a.txt": TEN });
  writeFileSync(join(spec.wt, "a.txt"), TEN.replace("l2\n", "L2\n"));
  const r = await openHandlerRig(spec, { wrapFs: (fs) => ({ withWorkspace: (ws, sig, work) => fs.withWorkspace(ws, sig, (w) => work({ intake: w.intake, replace: async () => Promise.reject(new Error("io")) })) }) });
  await r.settlement.start();
  const sel = await r.select("a.txt", [0]);
  let calls = 0;
  const counted: Handler = (context, payload) => (calls++, r.handler(context, payload));
  const served: ContractRegistry = {
    lookup: (c, v, m) => (c === "axis.worktrees" && m === "discardHunks" ? lookupMethodIn(plannedContracts, c, v, m) : protocolRegistry.lookup(c, v, m)),
    versions: (c) => protocolRegistry.versions(c),
  };
  const trust = new InMemoryTrustRegistry();
  trust.set({ windowId: "win-1" }, true);
  const rules = { "axis.worktrees/1.discardHunks": PLANNED_RULES["axis.worktrees/1.discardHunks"] as never };
  const daemon = new Daemon({ identity: verifier, audit: { append: () => undefined }, registry: served, idempotency: new MemoryIdempotencyStore(), policy: new RuleTablePolicy(trust, rules) });
  daemon.register("axis.worktrees", 1, { discardHunks: counted });
  const { client, server } = memoryPair();
  t.after(() => {
    daemon.stop();
    client.close();
  });
  const c = new Client(client);
  daemon.accept(server, "user#conn-1#desktop");
  client.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: "axis.worktrees", versions: [1] }] });
  await c.until((m) => m.type !== undefined);
  const payload = { id: r.workspaceId, head: sel.head, selection: [sel.item] };
  const key = globalThis.crypto.randomUUID();
  const first = (await c.call("axis.worktrees", "discardHunks", payload, key)) as { error?: { code: string } };
  const second = (await c.call("axis.worktrees", "discardHunks", payload, key)) as { error?: { code: string } };
  assert.equal(first.error?.code, "E_INTERNAL");
  assert.notEqual(second.error, undefined, "the retry is refused");
  assert.equal(calls, 1, "and the handler never runs again under that key");
});

test("the shared files call limit full: E_BACKPRESSURE before anything, the key freed, the same key runs once a slot frees", { skip }, async (t) => {
  const { FilesCallLimit } = await import("../src/bindings/files-admission.js");
  const spec = newHandlerWorld({ "a.txt": TEN });
  writeFileSync(join(spec.wt, "a.txt"), TEN.replace("l2\n", "L2\n"));
  let admissions = 0;
  const limit = new FilesCallLimit(32, 1); // one slot per project: a held one fills it
  const r = await openHandlerRig(spec, { limit, onAdmit: () => void admissions++ });
  await r.settlement.start();
  const sel = await r.select("a.txt", [0]);
  const served: ContractRegistry = {
    lookup: (c, v, m) => (c === "axis.worktrees" && (m === "discardHunks" || m === "restoreBackup") ? lookupMethodIn(plannedContracts, c, v, m) : protocolRegistry.lookup(c, v, m)),
    versions: (c) => protocolRegistry.versions(c),
  };
  const trust = new InMemoryTrustRegistry();
  trust.set({ windowId: "win-1" }, true);
  const rules = { "axis.worktrees/1.discardHunks": PLANNED_RULES["axis.worktrees/1.discardHunks"] as never, "axis.worktrees/1.restoreBackup": PLANNED_RULES["axis.worktrees/1.restoreBackup"] as never };
  const daemon = new Daemon({ identity: verifier, audit: { append: () => undefined }, registry: served, idempotency: new MemoryIdempotencyStore(), policy: new RuleTablePolicy(trust, rules) });
  daemon.register("axis.worktrees", 1, { discardHunks: r.handler, restoreBackup: r.restoreHandler });
  const { client, server } = memoryPair();
  t.after(() => {
    daemon.stop();
    client.close();
  });
  const c = new Client(client);
  daemon.accept(server, "user#conn-1#desktop");
  client.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: "axis.worktrees", versions: [1] }] });
  await c.until((m) => m.type !== undefined);
  const payload = { id: r.workspaceId, head: sel.head, selection: [sel.item] };
  const key = globalThis.crypto.randomUUID();
  // A files read holds the project's only slot.
  const held = limit.acquire("p");
  const busy = (await c.call("axis.worktrees", "discardHunks", payload, key)) as { error?: { code: string; message: string; details?: unknown } };
  assert.equal(busy.error?.code, "E_BACKPRESSURE", JSON.stringify(busy));
  assert.equal(busy.error?.message, "Too many file calls are running on this project. Try again shortly.");
  assert.equal(busy.error?.details, undefined, "bare: no reason, no detail");
  assert.deepEqual([admissions, r.journal.discardReads.list(r.workspaceId).items.length, r.rows().length], [0, 0, 0], "no gate admission, no operation, no audit row");
  assert.equal(readFileSync(join(spec.wt, "a.txt"), "utf8"), TEN.replace("l2\n", "L2\n"), "the file untouched");
  assert.deepEqual([limit.activeFor("p"), r.running.has(r.workspaceId)], [1, false], "the refused call took no slot and left the registry");
  // The slot frees: the SAME key runs (a refusal before any effect frees the key), once.
  held();
  const done = (await c.call("axis.worktrees", "discardHunks", payload, key)) as { result?: { operationId: string } };
  assert.ok(done.result !== undefined, JSON.stringify(done));
  assert.equal(limit.activeFor("p"), 0, "the discard gave its one slot back");
  // A restore with the slot held: the same bare answer, nothing restored, and the same key runs after.
  const again = limit.acquire("p");
  const rkey = globalThis.crypto.randomUUID();
  const rpayload = { id: r.workspaceId, operationId: done.result.operationId, fileIds: [sel.item.fileId] };
  assert.equal(((await c.call("axis.worktrees", "restoreBackup", rpayload, rkey)) as { error?: { code: string } }).error?.code, "E_BACKPRESSURE");
  assert.equal(readFileSync(join(spec.wt, "a.txt"), "utf8"), TEN, "still discarded: nothing restored");
  again();
  assert.ok(((await c.call("axis.worktrees", "restoreBackup", rpayload, rkey)) as { result?: unknown }).result !== undefined, "the same key runs");
  assert.equal(readFileSync(join(spec.wt, "a.txt"), "utf8"), TEN.replace("l2\n", "L2\n"), "restored");
});
