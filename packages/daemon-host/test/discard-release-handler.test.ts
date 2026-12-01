// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The release handler (DC-4f): tier 4, its approval spent inside the release's intent transaction, with the real
// challenge manager writing to the journal's own database. Linux only (the discard rig).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonError } from "@axis/daemon";
import { releaseLocks } from "./backup-store-lock.js";
import { newHandlerWorld, openHandlerRig, type HandlerKnobs, type HandlerRig } from "./discard-handler-rig.js";
import { releaseRig } from "./discard-release-rig.js";
import { skip } from "./files-admission-rig.js";

after(releaseLocks);
const TEN = Array.from({ length: 20 }, (_, i) => `l${i + 1}\n`).join("");
const EDITED = TEN.replace("l2\n", "L2\n");

async function answer(p: unknown): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof DaemonError) return String(e.details?.["reason"] ?? e.code);
    return `${(e as { code?: unknown }).code ?? String(e)}`;
  }
}
async function discarded(knobs: HandlerKnobs = {}): Promise<{ r: HandlerRig; op: string; rel: ReturnType<typeof releaseRig> }> {
  const spec = newHandlerWorld({ "a.txt": TEN });
  writeFileSync(join(spec.wt, "a.txt"), EDITED);
  const r = await openHandlerRig(spec, knobs);
  await r.settlement.start();
  const reply = (await r.discard([await r.select("a.txt", [0])])) as { operationId: string };
  return { r, op: reply.operationId, rel: releaseRig(r) };
}
const releaseRows = (r: HandlerRig): unknown[] => r.rows().filter((x) => x.action === "worktree.release_backup").map((x) => x.payload["phase"]);
const released = (r: HandlerRig, op: string): unknown => r.journal.discardReads.detail(op)?.operation.release;

test("a release spends its approval once, inside its intent, then deletes and finalises", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const id = rel.approve(op);
  const effects = r.effects.count;
  assert.deepEqual(await rel.call(op, id), { released: true });
  assert.equal(released(r, op), "done");
  assert.deepEqual(releaseRows(r), ["start", "done"]);
  assert.deepEqual(rel.challengeRows().map((x) => `${x.outcome}:${String(x.phase)}`), ["success:authorised", "success:completed"]);
  assert.equal(r.effects.count - effects, 1, "the key is kept outcome-unknown from the spend on");
  assert.equal(rel.stillGood(op, id), false, "spent");
  await r.close();
});

test("a release the journal refuses in its intent spends nothing: the same approval then releases it", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const id = rel.approve(op);
  const effects = r.effects.count;
  // The journal's own refusal inside the intent transaction, once (as a busy operation answers).
  const discards = r.journal.discards as unknown as { releaseIntent: (op: string) => unknown };
  const real = discards.releaseIntent.bind(discards);
  discards.releaseIntent = () => {
    discards.releaseIntent = real;
    throw Object.assign(new Error("busy"), { code: "E_CONFLICT", details: { reason: "operation_busy" } });
  };
  assert.notEqual(await answer(rel.call(op, id)), "ok");
  assert.deepEqual(rel.challengeRows(), [], "no execute row at all");
  assert.equal(released(r, op), "none");
  assert.equal(r.effects.count, effects, "no effect");
  assert.equal(rel.stillGood(op, id), true, "the approval is still CONFIRMED");
  assert.deepEqual(await rel.call(op, id), { released: true }, "the same approval");
  await r.close();
});

test("a released backup: a new call is a new decision that answers released: true, with no second intent (spec 10.3)", { skip }, async () => {
  const { r, op, rel } = await discarded();
  assert.equal(await answer(rel.call(op, rel.approve(op))), "ok");
  assert.deepEqual(await rel.call(op, rel.approve(op)), { released: true });
  assert.deepEqual(releaseRows(r), ["start", "done"], "no second start or done row");
  assert.equal(rel.challengeRows().filter((x) => x.phase === "authorised").length, 2);
  await r.close();
});

test("the operation must be a discard of the request's workspace, checked before anything is spent; a non-user is not found", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const id = rel.approve(op);
  assert.equal(await answer(rel.call("A".repeat(22), id)), "E_NOT_FOUND", "another operation id: refused by the content hook, before anything is issued or spent");
  assert.equal(rel.stillGood(op, id), true, "so the approval is not burned");
  const before = rel.challengeRows().length;
  // The handler on its own, with a spend that must never be called.
  let spent = 0;
  const base = r.context() as unknown as Record<string, unknown>;
  const call = (payload: object, actor?: string) => rel.handler({ ...(actor === undefined ? base : (r.context(undefined, actor) as unknown as Record<string, unknown>)), spendApproval: () => (spent++, {}) } as never, payload as never);
  assert.equal(await answer(call({ id: r.workspaceId, operationId: "B".repeat(22) })), "operation_not_found");
  assert.equal(await answer(call({ id: "w".repeat(22), operationId: op })), "operation_not_found");
  assert.equal(await answer(call({ id: r.workspaceId, operationId: op }, "plugin")), "E_NOT_FOUND");
  assert.equal(spent, 0);
  assert.equal(rel.challengeRows().length, before);
  assert.equal(released(r, op), "none");
  await r.close();
});

test("a commit failing after the spend: nothing recorded, no authorised row, the completion row says error, the approval is burned", { skip }, async () => {
  const { r, op, rel } = await discarded();
  // A deferred foreign key that the authorised row's insert violates: the intent's COMMIT itself fails.
  r.db.exec(`
    CREATE TEMP TABLE fk_parent (id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE fk_child (p INTEGER REFERENCES fk_parent (id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER fail_commit AFTER INSERT ON main.audit_events WHEN NEW.action = 'tier4.execute' AND NEW.payload LIKE '%authorised%'
    BEGIN INSERT INTO fk_child VALUES (1); END;`);
  const id = rel.approve(op);
  assert.notEqual(await answer(rel.call(op, id)), "ok");
  assert.equal(r.db.isTransaction, false, "rolled back");
  assert.equal(released(r, op), "none", "no release recorded");
  assert.deepEqual(releaseRows(r), [], "no start row");
  assert.deepEqual(rel.challengeRows().map((x) => `${x.outcome}:${String(x.phase)}`), ["error:completed"], "0 authorised rows, 1 completion row");
  assert.equal(typeof rel.challengeRows()[0]?.ref, "string", "the completion names the consumed challenge");
  assert.equal(rel.stillGood(op, id), false, "the approval is burned: a retry needs a fresh one");
  r.db.exec("DROP TRIGGER temp.fail_commit");
  assert.equal(await answer(rel.call(op, rel.approve(op))), "ok", "a fresh approval releases it");
  await r.close();
});

test("two releases on one approval: exactly one spends, the other's intent rolls back", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const id = rel.approve(op);
  const both = await Promise.all([answer(rel.call(op, id)), answer(rel.call(op, id))]);
  assert.deepEqual(both.sort(), ["E_CONFLICT", "ok"]);
  assert.equal(rel.challengeRows().filter((x) => x.phase === "authorised").length, 1);
  assert.deepEqual(releaseRows(r), ["start", "done"]);
  await r.close();
});

test("a cancel before the lock is taken spends nothing (the pipeline answers it E_CANCELLED)", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const id = rel.approve(op);
  const ac = new AbortController();
  ac.abort();
  assert.notEqual(await answer(rel.call(op, id, { signal: ac.signal })), "ok", "the mutex wait itself refuses an aborted call");
  assert.equal(rel.stillGood(op, id), true);
  assert.equal(released(r, op), "none");
  await r.close();
});

test("a daemon killed between the spend and the commit: restarted, nothing was recorded, no authorised row, the blobs are intact", { skip }, async () => {
  const { r, op } = await discarded();
  const spec = r.spec;
  const blobs = r.journal.discardReads.privateFiles(op).length;
  await r.close();
  releaseLocks();
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = fileURLToPath(new URL("./discard-release-handler-crash-child.js", import.meta.url));
  const run = spawnSync(process.execPath, [child, JSON.stringify(spec), op], { encoding: "utf8", timeout: 120_000 });
  assert.equal(run.signal, "SIGKILL", `${run.stdout}${run.stderr}`);
  assert.equal(run.stdout, "ready false\nspent true\n", "killed inside the intent's transaction");
  for (const restart of [1, 2]) {
    const again = await openHandlerRig(spec);
    await again.settlement.start();
    assert.equal(released(again, op), "none", `restart ${restart}: no release recorded`);
    assert.deepEqual(releaseRows(again), [], `restart ${restart}: no start row`);
    assert.deepEqual(releaseRig(again).challengeRows(), [], `restart ${restart}: no authorised (or any execute) row`);
    assert.equal(again.journal.discardReads.privateFiles(op).length, blobs);
    // The backup is still there: a restore of it works (the approval died with the process: challenges never survive one).
    if (restart === 2) assert.equal(await answer(again.restore(op, ["a.txt"])), "ok", "the backup is intact");
    await again.close();
    releaseLocks();
  }
});

test("an unresolved restore of the source is settled first (live settlement), then the backup is released", { skip }, async () => {
  let failFinish = true;
  const { r, op, rel } = await discarded({ wrapRestoreCore: (c) => ({ ...c, finish: (...a: Parameters<typeof c.finish>) => (failFinish ? (() => { throw new Error("crash"); })() : c.finish(...a)) }) });
  assert.notEqual(await answer(r.restore(op, ["a.txt"])), "ok", "the restore is left open");
  failFinish = false;
  assert.notEqual(r.journal.discardReads.unresolvedIn(r.workspaceId), undefined);
  assert.deepEqual(await rel.call(op, rel.approve(op)), { released: true }, "settled, then released");
  assert.equal(released(r, op), "done");
  await r.close();
});

test("the release runs inside the running registry, and refuses another workspace's operation before any spend", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const other = r.journal.createWorkspace({ projectId: "p", branch: "axis/ws2", baseRef: "main", baseSha: "a".repeat(40), createdBy: "user" }).value.id;
  let spent = 0;
  const base = r.context() as unknown as Record<string, unknown>;
  assert.equal(await answer(rel.handler({ ...base, spendApproval: () => (spent++, {}) } as never, { id: other, operationId: op } as never)), "operation_not_found");
  assert.equal(spent, 0);
  let inside: boolean | undefined;
  assert.deepEqual(await rel.call(op, rel.approve(op), { afterSpend: () => void (inside = r.running.has(r.workspaceId)) }), { released: true });
  assert.equal(inside, true, "registered while the release runs");
  assert.equal(r.running.has(r.workspaceId), false, "and left after");
  await r.close();
});

test("a spend refused inside the intent: nothing recorded, the key left free, and a closing row for the refusal", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const id = rel.approve(op);
  const effects = r.effects.count;
  // The token expires between prepare and the spend (inside the intent's transaction, which then rolls back).
  assert.equal(await answer(rel.call(op, id, { beforeSpend: () => void (rel.clock.mono += 31_000) })), "E_CONFLICT");
  assert.equal(r.effects.count, effects, "effectPossible is never called before the spend");
  assert.equal(released(r, op), "none");
  assert.deepEqual(releaseRows(r), []);
  assert.deepEqual(rel.challengeRows().map((x) => `${x.outcome}:${String(x.phase)}`), ["denied:spend_refused"], "the in-transaction row rolled back; the closing row stays");
  await r.close();
});

test("the release hook answers false when the call has no spend, and records nothing", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const base = r.context() as unknown as Record<string, unknown>;
  assert.equal(await answer(rel.handler(base as never, { id: r.workspaceId, operationId: op } as never)), "E_INTERNAL");
  assert.equal(released(r, op), "none");
  assert.deepEqual(releaseRows(r), []);
  await r.close();
});

test("no shipped approval hook is constant true (a test double never reaches production)", async () => {
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { join, relative } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("../../../..", import.meta.url)); // the repository (dist/test -> daemon-host -> packages -> root)
  const SKIP = new Set(["test", "tests", "node_modules", "dist", "out", "smoke", "conformance"]);
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    if (statSync(p).isDirectory()) return SKIP.has(n) ? [] : walk(p);
    return /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(p) && !p.endsWith(".d.ts") ? [p] : [];
  });
  const under = (dir: string, pick: (pkg: string) => string): string[] => readdirSync(join(root, dir)).flatMap((pkg) => {
    const src = join(root, dir, pick(pkg));
    try {
      return statSync(src).isDirectory() ? walk(src) : [];
    } catch {
      return [];
    }
  });
  // Every package's source, and the whole of every app (main, preload, renderer, daemon, ...), minus tests and builds.
  const shipped = [...under("packages", (pkg) => join(pkg, "src")), ...under("apps", (app) => app)];
  assert.ok(shipped.length > 100, "the packages' sources were found");
  assert.ok(shipped.some((f) => relative(root, f).startsWith("apps")), "the apps' sources were found");
  // A constant truthy value: true, !0, !!1, 1 === 1, Boolean(1), 1.
  const T = String.raw`(?:true|!\s*0|!!\s*1|1\s*===?\s*1|Boolean\(\s*1\s*\)|1)(?![\w.])`;
  const constantTrue = new RegExp([
    String.raw`\bconsume\s*:\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::\s*\w+\s*)?=>\s*\(?\s*${T}`,
    String.raw`\bconsume\s*:\s*(?:async\s*)?function\s*\w*\s*\([^)]*\)\s*(?::\s*\w+\s*)?\{\s*return\s+${T}`,
    String.raw`\bconsume\s*\([^)]*\)\s*(?::\s*\w+\s*)?\{\s*return\s+${T}`,
  ].join("|"));
  assert.deepEqual(shipped.filter((f) => constantTrue.test(readFileSync(f, "utf8"))).map((f) => relative(root, f)), []);
  for (const shape of [
    "{ consume: () => true }", "consume: async (op) => true", "consume(op) { return true; }", "consume: () => !0", "consume: () => !!1",
    "consume: () => 1 === 1", "consume: () => Boolean(1)", "consume: function () { return true }", "consume: async function named(op) { return !0; }",
    "consume: op => true", "consume: (): boolean => true",
  ]) assert.ok(constantTrue.test(shape), `the pin matches ${shape}`);
  for (const real of ["consume: () => this.spend(op)", "consume: () => trueAnswer()", "consume: () => 10", "consume: () => 1.5 > x"]) assert.equal(constantTrue.test(real), false, `not ${real}`);
});
test("an approval of releaseBackup for ANOTHER workspace releases nothing (the covered target is this workspace's)", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const base = r.context() as unknown as Record<string, unknown>;
  const elsewhere = () => ({ method: "releaseBackup", target: "workspace:another", requester: "user" });
  assert.equal(await answer(rel.handler({ ...base, spendApproval: elsewhere } as never, { id: r.workspaceId, operationId: op } as never)), "E_INTERNAL");
  assert.equal(released(r, op), "none");
  assert.deepEqual(releaseRows(r), []);
  await r.close();
});

test("the hook uses what the spend covers: an approval that covers another method releases nothing", { skip }, async () => {
  const { r, op, rel } = await discarded();
  const base = r.context() as unknown as Record<string, unknown>;
  // This workspace's own target, so only the method can refuse it.
  const other = () => ({ method: "remove", target: `workspace:${r.workspaceId}`, requester: "user" });
  assert.equal(await answer(rel.handler({ ...base, spendApproval: other } as never, { id: r.workspaceId, operationId: op } as never)), "E_INTERNAL");
  assert.equal(released(r, op), "none");
  assert.deepEqual(releaseRows(r), []);
  await r.close();
});

test("a failing audit sink at the closing refusal row never changes the answer: the refused spend still says confirm again", { skip }, async () => {
  const { r, op } = await discarded();
  const rel = releaseRig(r, { failAudit: (e) => e.payload?.["phase"] === "spend_refused" });
  const id = rel.approve(op);
  assert.equal(await answer(rel.call(op, id, { beforeSpend: () => void (rel.clock.mono += 31_000) })), "E_CONFLICT", "the refusal, not E_INTERNAL");
  assert.equal(released(r, op), "none");
  assert.deepEqual(rel.challengeRows(), [], "the closing row could not be written; nothing else was");
  await r.close();
});
