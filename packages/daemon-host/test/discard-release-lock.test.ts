// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `releaseBackup`'s content hook and its lock (DC-4f, release-content.ts): one hold of the project mutex from the content read
// to the spend and the effect, re-entrant for the release handler, waited for by a discard or a restore of the project,
// given back on every exit, and never held while the user decides; the digest equal across a release and across settlement.
// Linux only (the discard rig).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseDigest } from "../src/discard/release-content.js";
import { releaseLocks } from "./backup-store-lock.js";
import { newHandlerWorld, openHandlerRig, type HandlerRig } from "./discard-handler-rig.js";
import { releaseRig } from "./discard-release-rig.js";
import { skip } from "./files-admission-rig.js";

after(releaseLocks);
const TEN = Array.from({ length: 20 }, (_, i) => `l${i + 1}\n`).join("");
const EDITED = TEN.replace("l2\n", "L2\n");
const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms))]);

async function discarded(): Promise<{ r: HandlerRig; op: string; rel: ReturnType<typeof releaseRig>; projectId: string }> {
  const spec = newHandlerWorld({ "a.txt": TEN, "b.txt": TEN });
  writeFileSync(join(spec.wt, "a.txt"), EDITED);
  const r = await openHandlerRig(spec);
  await r.settlement.start();
  const op = ((await r.discard([await r.select("a.txt", [0])])) as { operationId: string }).operationId;
  return { r, op, rel: releaseRig(r), projectId: r.journal.getWorkspace(r.workspaceId)?.projectId as string };
}
const free = (rel: ReturnType<typeof releaseRig>, projectId: string, what: string): Promise<string> => within(rel.mutex.exclusive(projectId, async () => "free"), 5_000, what);

test("the digest is the same after the release and after live settlement, and changes with the files' count or bytes", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const before = rel.digestOf(op);
  assert.deepEqual(await rel.call(op, rel.approve(op)), { released: true });
  assert.equal(rel.digestOf(op), before, "a released operation keeps its digest: a replay or a second decision is not changed content");
  await r.settlement.settleWorkspace(r.workspaceId, () => false);
  assert.equal(rel.digestOf(op), before, "and across settlement");
  // The hook's own digest is the same function of the same rows.
  const lock = await rel.hook({ identity: { actor: "user" } as never, requestId: "q", correlationId: "c", signal: new AbortController().signal }, { id: r.workspaceId, operationId: op } as never);
  assert.equal(await lock.withLock(async (d) => d), before);
  assert.notEqual(releaseDigest(r.workspaceId, op, 1, 7), releaseDigest(r.workspaceId, op, 1, 8), "the bytes");
  assert.notEqual(releaseDigest(r.workspaceId, op, 1, 7), releaseDigest(r.workspaceId, op, 2, 7), "the count");
  assert.notEqual(releaseDigest(r.workspaceId, op, 1, 7), releaseDigest(r.workspaceId, "B".repeat(22), 1, 7), "the operation");
  await r.close();
});

test("one hold, re-entrant: the release nests in its hook's hold without a deadlock, and a discard of the project waits for it", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const id = rel.approve(op);
  let open!: () => void;
  const paused = new Promise<void>((res) => (open = res));
  let inside = false;
  const order: string[] = [];
  const releasing = rel.call(op, id, { inLock: async () => ((inside = true), await paused) }).then(() => void order.push("release"));
  while (!inside) await new Promise((res) => setTimeout(res, 5));
  writeFileSync(join(r.spec.wt, "b.txt"), EDITED);
  const discarding = r.discard([await r.select("b.txt", [0])]).then(() => void order.push("discard"));
  await new Promise((res) => setTimeout(res, 150));
  assert.deepEqual(order, [], "the discard waits while the hook holds the project");
  open();
  await within(Promise.all([releasing, discarding]), 30_000, "both calls end (no deadlock)");
  assert.deepEqual(order, ["release", "discard"], "the discard ran after the release, never inside it");
  await r.close();
});

test("the hold is given back on every exit: a throw in the hook's work, a refused spend (the handler's own refusal), a success", { skip }, async () => {
  const { r, op, rel, projectId } = await discarded();
  await assert.rejects(rel.call(op, rel.approve(op), { inLock: async () => Promise.reject(new Error("the hook's work failed")) }));
  assert.equal(await free(rel, projectId, "after a throw inside the hold"), "free");
  await assert.rejects(rel.call(op, rel.approve(op), { beforeSpend: () => void (rel.clock.mono += 31_000) }));
  assert.equal(await free(rel, projectId, "after a refused spend"), "free");
  assert.deepEqual(await rel.call(op, rel.approve(op)), { released: true });
  assert.equal(await free(rel, projectId, "after a success"), "free");
  // (A crash: the mutex lives in the process's memory and ends with it; the next process starts with no hold.)
  await r.close();
});

test("nothing is held while the user decides: the first call reads the content under the lock and gives it back at once", { skip }, async () => {
  const { r, op, rel, projectId } = await discarded();
  const lock = await rel.hook({ identity: { actor: "user" } as never, requestId: "q", correlationId: "c", signal: new AbortController().signal }, { id: r.workspaceId, operationId: op } as never);
  const digest = await lock.withLock(async (d) => d); // what the pipeline does to issue the challenge
  assert.equal(digest, rel.digestOf(op));
  assert.equal(await free(rel, projectId, "while the native dialog is open"), "free");
  await r.close();
});

test("the hook refuses before anything is issued: a non-user, an operation of another workspace, a composition not ready", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const call = (actor: string, payload: object) => Promise.resolve().then(() => rel.hook({ identity: { actor } as never, requestId: "q", correlationId: "c", signal: new AbortController().signal }, payload as never)).then((l) => l.withLock(async (d) => d));
  await assert.rejects(call("plugin", { id: r.workspaceId, operationId: op }), (e: unknown) => (e as { code?: string }).code === "E_NOT_FOUND");
  await assert.rejects(call("user", { id: r.workspaceId, operationId: "B".repeat(22) }), (e: unknown) => (e as { code?: string }).code === "E_NOT_FOUND");
  await assert.rejects(call("user", { id: "w".repeat(22), operationId: op }), (e: unknown) => (e as { code?: string }).code === "E_NOT_FOUND");
  await r.close();
  const { createReleaseContentHook } = await import("../src/discard/release-content.js");
  const notReady = createReleaseContentHook({ journal: r.journal, mutex: rel.mutex, ready: () => false });
  assert.throws(() => notReady({ identity: { actor: "user" } as never, requestId: "q", correlationId: "c", signal: new AbortController().signal }, { id: r.workspaceId, operationId: op } as never), (e: unknown) => (e as { code?: string }).code === "E_UNAVAILABLE");
});
