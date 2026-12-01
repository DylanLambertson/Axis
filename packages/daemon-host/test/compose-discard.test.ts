// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard composition (DC-4f, `compose-discard.ts`): one of each per host over the host's ONE project mutex, the five
// methods and remove refused until the store is ready (and after a failed start), the release's hook refused the same,
// interrupted removals recovered at start, and the gated marks. Linux only (the store needs /proc and an owner check).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { DaemonError, type HandlerContext } from "@axis/daemon";
import { composeDiscard, DISCARD_METHODS, type DiscardServingDeps } from "../src/compose-discard.js";
import { FilesCallLimit } from "../src/bindings/files-admission.js";
import { isProjectGated } from "../src/gate/project-trust.js";
import { releaseLocks, lockFor } from "./backup-store-lock.js";
import { coreRig } from "./discard-core-rig.js";
import { skip } from "./files-admission-rig.js";

after(releaseLocks);

const ctx = { identity: { actor: "user", windowId: "w1", connectionId: "c".repeat(22), clientKind: "desktop" }, signal: new AbortController().signal } as unknown as HandlerContext;
/** The answer of a call: a promise, or a thunk (a content hook throws synchronously). */
const codeOf = async (p: unknown): Promise<string> => {
  try {
    await (typeof p === "function" ? (p as () => unknown)() : p);
    return "ok";
  } catch (e) {
    return e instanceof DaemonError ? `${e.code}${typeof e.details?.["reason"] === "string" ? `:${e.details["reason"]}` : ""}` : String(e);
  }
};

async function setup(o: { platform?: NodeJS.Platform; lock?: false; proof?: boolean } = {}) {
  const r = await coreRig();
  await r.store.close(); // the composition opens its own store on the same data directory
  const logged: string[] = [];
  const cleanups: Array<() => void> = [];
  const composition = composeDiscard({
    journal: r.journal, db: r.db, writer: { append: (e) => r.log.append(e) }, dataDir: r.dir, platform: o.platform ?? "linux", uid: process.getuid?.(),
    monotonic: () => 0, logger: { error: (_m: string, f?: Record<string, unknown>) => void logged.push(String(f?.["reason"])), warn: (_m: string, f?: Record<string, unknown>) => void logged.push(String(f?.["reason"])) } as never, cleanups,
  });
  const serving: DiscardServingDeps = {
    lock: o.lock === false ? undefined : lockFor(r.dir), filesLimit: new FilesCallLimit(), review: {} as never, runs: { hasActiveRun: () => false }, gate: {} as never,
    revoked: { isRevoked: () => false }, scan: async () => 0, gitRemovalDone: async () => o.proof ?? true,
  };
  return { r, composition, serving, logged, stop: () => cleanups.forEach((c) => c()) };
}

test("one project mutex: the worktrees binding gets the composition's own, and serving twice is refused", { skip }, async () => {
  const s = await setup();
  assert.equal(s.composition.worktreesDeps.mutex, s.composition.mutex, "the binding is given the composition's mutex");
  const { createWorktreesBinding } = await import("../src/bindings/worktrees.js");
  const binding = createWorktreesBinding({ journal: s.r.journal, audit: s.r.log, transact: <T>(fn: () => T): T => fn(), random: { bytes: (n: number) => new Uint8Array(n), uuid: () => "u" }, runs: { hasActiveRun: () => false }, now: () => 0, gitPath: "/usr/bin/git", env: {}, platform: "linux", worktreeRoot: s.r.dir, ...s.composition.worktreesDeps } as never);
  assert.equal(binding.mutex, s.composition.mutex, "remove's mutex, and so the composer's write lock (composerWriteLock(journal, worktrees.mutex)), is the same instance");
  const served = s.composition.serve(s.serving);
  assert.throws(() => s.composition.serve(s.serving), /served once/);
  assert.equal(await served.started, "ready");
  s.stop();
});

test("until the store is ready all five, the release's hook and remove refuse; then they serve", { skip }, async () => {
  const s = await setup();
  const served = s.composition.serve(s.serving);
  assert.equal(s.composition.readiness(), "starting");
  for (const m of DISCARD_METHODS) assert.equal(await codeOf(served.handlers[m](ctx, { id: s.r.workspace } as never)), "E_UNAVAILABLE", `${m} while starting`);
  assert.equal(await codeOf(() => served.content.releaseBackup(ctx, { id: s.r.workspace, operationId: "A".repeat(22) } as never)), "E_UNAVAILABLE");
  const removal = s.composition.worktreesDeps.discardRemoval;
  assert.ok(removal !== undefined && s.composition.worktreesDeps.discardReady !== undefined);
  assert.equal(s.composition.worktreesDeps.discardReady(), "starting", "remove's readiness: refused as discard_starting");
  assert.equal(await codeOf(removal.erase(s.r.workspace, new AbortController().signal)), "E_UNAVAILABLE:discard_starting", "nothing erased before ready");
  assert.equal(removal.busy(s.r.workspace), true, "busy until ready: fail closed");
  assert.equal(await served.started, "ready");
  assert.equal(s.composition.readiness(), "ready");
  assert.equal(removal.busy(s.r.workspace), false);
  assert.equal(await codeOf(served.handlers.discardOperations(ctx, { id: s.r.workspace } as never)), "ok", "a read now answers");
  s.stop();
});

test("a failed start: every method and remove stay unavailable (discard_store_unavailable), with a closed reason logged", { skip }, async () => {
  const s = await setup({ lock: false });
  const served = s.composition.serve(s.serving);
  assert.equal(await served.started, "failed");
  assert.equal(s.composition.readiness(), "failed");
  assert.equal(s.composition.worktreesDeps.discardReady?.(), "failed");
  for (const m of DISCARD_METHODS) assert.equal(await codeOf(served.handlers[m](ctx, { id: s.r.workspace } as never)), "E_UNAVAILABLE", m);
  assert.equal(await codeOf(() => served.content.releaseBackup(ctx, { id: s.r.workspace, operationId: "A".repeat(22) } as never)), "E_UNAVAILABLE");
  assert.deepEqual(s.logged, ["discard_start_failed"]);
  s.stop();
});

test("not Linux: no removal and no readiness for remove (no backups exist there); the five answer E_UNAVAILABLE", { skip }, async () => {
  const s = await setup({ platform: "darwin" });
  assert.deepEqual(Object.keys(s.composition.worktreesDeps), ["mutex"]);
  const served = s.composition.serve(s.serving);
  for (const m of DISCARD_METHODS) assert.equal(await codeOf(served.handlers[m](ctx, { id: s.r.workspace } as never)), "E_UNAVAILABLE", m);
  s.stop();
});

test("the two project-trust writes' handlers are marked gated, and only they (the release is not gated: a decision)", { skip }, async () => {
  const s = await setup();
  const served = s.composition.serve(s.serving);
  assert.deepEqual(DISCARD_METHODS.filter((m) => isProjectGated(served.handlers[m])), ["discardHunks", "restoreBackup"]);
  await served.started;
  s.stop();
});

test("startup recovers an interrupted removal with the proof, and leaves one without it; both before ready", { skip }, async () => {
  for (const proof of [true, false]) {
    const s = await setup({ proof });
    s.r.journal.transitionWorkspace(s.r.workspace, "FINALISED", { outcome: "archived" });
    s.r.journal.transitionWorkspace(s.r.workspace, "REMOVING");
    const served = s.composition.serve(s.serving);
    assert.equal(await served.started, "ready");
    assert.equal(s.r.journal.getWorkspace(s.r.workspace)?.state, proof ? "REMOVED" : "REMOVING", `proof ${proof}`);
    s.stop();
  }
});

test("while startup recovery still runs (the store open, recovery not done) the five and remove still refuse", { skip }, async () => {
  const s = await setup();
  s.r.journal.transitionWorkspace(s.r.workspace, "FINALISED", { outcome: "archived" });
  s.r.journal.transitionWorkspace(s.r.workspace, "REMOVING");
  let proceed!: (v: boolean) => void;
  let asked!: () => void;
  const reached = new Promise<void>((res) => (asked = res));
  const served = s.composition.serve({ ...s.serving, gitRemovalDone: () => (asked(), new Promise<boolean>((res) => (proceed = res))) });
  await reached; // the store is open and the settlement ready: recovery is checking the workspace
  for (const m of DISCARD_METHODS) assert.equal(await codeOf(served.handlers[m](ctx, { id: s.r.workspace } as never)), "E_UNAVAILABLE", `${m} during recovery`);
  assert.equal(s.composition.readiness(), "starting");
  proceed(false);
  assert.equal(await served.started, "ready");
  s.stop();
});
