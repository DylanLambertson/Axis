// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard handler's guards one by one (DC-4e, docs/design/discard-handler.md): the call's own leftovers swept, the
// idempotency key kept once the intent committed, the byte bounds decided before any read, the stop between files
// (cancel or revoke) with each answer, the trust reader's checks (T1 through the journal, the repository, the host
// window), and the answer for each file-system refusal. Linux only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { linkSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonError } from "@axis/daemon";
import { DiscardFsRefusal } from "../src/bindings/discard-fs.js";
import { createBackupAdmission } from "../src/discard/running.js";
import { releaseLocks } from "./backup-store-lock.js";
import { hooked } from "./discard-fs-rig.js";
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
async function rig(knobs: HandlerKnobs = {}, files: Record<string, string> = { "a.txt": TEN }, edits: Record<string, string> = { "a.txt": EDITED }): Promise<HandlerRig> {
  const spec = newHandlerWorld(files);
  for (const [p, c] of Object.entries(edits)) writeFileSync(join(spec.wt, p), c);
  const r = await openHandlerRig(spec, knobs);
  await r.settlement.start();
  return r;
}
const temps = (r: HandlerRig): string[] => readdirSync(r.spec.wt).filter((n) => n.startsWith(".axis-swap-"));
const lastRow = (r: HandlerRig) => r.rows().filter((x) => x.action === "worktree.discard_hunks").at(-1)?.payload ?? {};
const ops = (r: HandlerRig) => r.journal.discardReads.list(r.workspaceId).items;

test("a temporary file the write could not remove is swept by the call that ended the operation, and counted", { skip }, async () => {
  const r = await rig({ brokerFs: hooked({ failTemp: "sync", failTempRemovalOnce: true }) });
  assert.equal(await answer(r.discard([await r.select("a.txt", [0])])), "changed", "the write was refused before its rename");
  assert.deepEqual(temps(r), [], "no leftover in the worktree");
  assert.deepEqual([lastRow(r)["phase"], lastRow(r)["sweptCount"]], ["reconciled", 1]);
  // A successful call sweeps too, and records that it removed nothing.
  const ok = await rig();
  await ok.discard([await ok.select("a.txt", [0])]);
  assert.deepEqual([lastRow(ok)["phase"], lastRow(ok)["sweptCount"]], ["done", 0]);
  // A sweep that cannot run is recorded as failed, not as nothing removed.
  const failing = await rig({ sweepTemps: async () => Promise.reject(new Error("EIO")) });
  await failing.discard([await failing.select("a.txt", [0])]);
  assert.deepEqual([lastRow(failing)["sweptCount"], lastRow(failing)["sweepFailed"]], [undefined, 1]);
});

test("the key is kept outcome-unknown from the intent's commit on: every failure after it says effectPossible, none before", { skip }, async () => {
  // Before the intent: a refusal frees the key (no effect was possible).
  const before = await rig({ untrusted: true });
  assert.equal(await answer(before.discard([await before.select("a.txt", [0])])), "untrusted");
  assert.equal(before.effects.count, 0);
  // After it: a write that throws, a mark that throws, and a success.
  const throwing = await rig({ wrapFs: (fs) => ({ withWorkspace: (ws, s, work) => fs.withWorkspace(ws, s, (w) => work({ intake: w.intake, replace: async () => Promise.reject(new Error("io")) })) }) });
  assert.equal(await answer(throwing.discard([await throwing.select("a.txt", [0])])), "E_INTERNAL");
  assert.equal(throwing.effects.count, 1);
  const markFails = await rig({ wrapCore: (c) => ({ ...c, mark: (op, f, step, lost) => (step === "written" ? (() => { throw new Error("disk full"); })() : c.mark(op, f, step, lost)) }) });
  assert.equal(await answer(markFails.discard([await markFails.select("a.txt", [0])])), "E_INTERNAL");
  assert.equal(markFails.effects.count, 1);
  const ok = await rig();
  await ok.discard([await ok.select("a.txt", [0])]);
  assert.equal(ok.effects.count, 1);
});

test("the byte bounds come from the sizes, before any byte is read; the admission is given back on every exit", { skip }, async () => {
  // 17 files of 1 MiB - 1 byte: over the 16 MiB of one operation, refused backup_quota with nothing read.
  const big = (n: number): string => `${"x".repeat(1024 * 1024 - 64)}\n${n}\n`;
  const names = Array.from({ length: 17 }, (_, i) => `f${i}.txt`);
  const files = Object.fromEntries(names.map((n, i) => [n, big(i)]));
  const edits = Object.fromEntries(names.map((n, i) => [n, `${big(i)}more\n`]));
  let reads = 0;
  const admission = createBackupAdmission();
  const r = await rig({ admission, brokerFs: hooked({ afterRead: (p) => void (p.endsWith(".txt") && reads++) }) }, files, edits);
  const sels = [];
  for (const n of names) sels.push(await r.select(n, [0]));
  reads = 0;
  assert.equal(await answer(r.discard(sels)), "backup_quota");
  assert.equal(reads, 0, "refused from the sizes, nothing read");
  assert.equal(admission.inFlight, 0);
  // The daemon-wide admission full: E_UNAVAILABLE, nothing read.
  const full = await rig({ admission: { acquire: () => undefined, inFlight: 0 }, brokerFs: hooked({ afterRead: (p) => void (p.endsWith("a.txt") && reads++) }) });
  const sel = await full.select("a.txt", [0]);
  reads = 0;
  assert.equal(await answer(full.discard([sel])), "E_UNAVAILABLE");
  assert.equal(reads, 0);
  // Given back after a success, a scanner failure, the gate's refusal and a cancel.
  for (const knobs of [{}, { scan: async () => Promise.reject(new Error("x")) }, { untrusted: true }] as HandlerKnobs[]) {
    const a = createBackupAdmission();
    const each = await rig({ ...knobs, admission: a });
    await answer(each.discard([await each.select("a.txt", [0])]));
    assert.equal(a.inFlight, 0, JSON.stringify(Object.keys(knobs)));
  }
});

test("a revoke before the first file answers untrusted; a cancel between files stops before the next one's mark", { skip }, async () => {
  // Reads: before the puts (1), inside the intent (2), before the first file (3): revoked from the third.
  const revoked = await rig({ revokedAfter: 2 });
  assert.equal(await answer(revoked.discard([await revoked.select("a.txt", [0])])), "untrusted");
  assert.deepEqual(revoked.journal.discardReads.detail(ops(revoked)[0]?.operationId as string)?.files.map((f) => f.state), ["not_applied"]);
  assert.equal(readFileSync(join(revoked.spec.wt, "a.txt"), "utf8"), EDITED);
  // A cancel after the first file's rename: the second is not applied (never marked replacing, never uncertain).
  const ac = new AbortController();
  const two = await rig({ brokerFs: hooked({ afterRename: () => ac.abort() }) }, { "a.txt": TEN, "b.txt": TEN }, { "a.txt": EDITED, "b.txt": EDITED });
  await answer(two.discard([await two.select("a.txt", [0]), await two.select("b.txt", [0])], ac.signal));
  const states = two.journal.discardReads.detail(ops(two)[0]?.operationId as string)?.files.map((f) => f.state).sort();
  assert.deepEqual(states, ["not_applied", "written"]);
  // Cancelled right after the intent's commit, before any file: E_CANCELLED, every file not applied, the key kept.
  const early = new AbortController();
  const atCommit = await rig({ wrapCore: (c) => ({ ...c, beginDiscard: async (req) => {
    const out = await c.beginDiscard(req);
    early.abort();
    return out;
  } }) });
  assert.equal(await answer(atCommit.discard([await atCommit.select("a.txt", [0])], early.signal)), "E_CANCELLED");
  assert.deepEqual(atCommit.journal.discardReads.detail(ops(atCommit)[0]?.operationId as string)?.files.map((f) => f.state), ["not_applied"]);
  assert.equal(atCommit.effects.count, 1, "the key is kept: the intent was committed");
  assert.equal(readFileSync(join(atCommit.spec.wt, "a.txt"), "utf8"), EDITED);
});

test("the trust reader: the journal's own untrust, a changed repository, and a revoke of the host window all stop the next file", { skip }, async () => {
  const files = { "a.txt": TEN, "b.txt": TEN };
  const edits = { "a.txt": EDITED, "b.txt": EDITED };
  for (const [label, change] of [
    ["the project untrusted in the journal", (r: HandlerRig) => r.db.prepare("UPDATE projects SET trusted = 0 WHERE id = 'p'").run()],
    // The journal refuses to change a project's binding in place, so the reader's comparison is defence in depth: the
    // journal the handler holds answers another repository from here on.
    ["the project's repository changed", (r: HandlerRig) => {
      const get = r.journal.getProject.bind(r.journal);
      r.journal.getProject = (id: string) => {
        const row = get(id);
        return row === undefined ? row : { ...row, gitDirId: "0:0" };
      };
    }],
  ] as const) {
    let r: HandlerRig | undefined;
    r = await rig({ brokerFs: hooked({ afterRename: () => void change(r as HandlerRig) }) }, files, edits);
    assert.equal(await answer(r.discard([await r.select("a.txt", [0]), await r.select("b.txt", [0])])), "ok", label);
    assert.deepEqual(r.journal.discardReads.detail(ops(r)[0]?.operationId as string)?.files.map((f) => f.state).sort(), ["not_applied", "written"], label);
  }
  // A plugin view's host window revoked after the first file.
  let host: string | undefined;
  const r = await rig({ revokedWindow: () => host, brokerFs: hooked({ afterRename: () => void (host = "w-host") }) }, files, edits);
  const a = await r.select("a.txt", [0]);
  const b = await r.select("b.txt", [0]);
  assert.equal(await answer(r.handler(r.context(undefined, "user", { hostWindowId: "w-host" }), { id: r.workspaceId, head: a.head, selection: [a.item, b.item] } as never)), "ok");
  assert.deepEqual(r.journal.discardReads.detail(ops(r)[0]?.operationId as string)?.files.map((f) => f.state).sort(), ["not_applied", "written"]);
});

test("each file-system refusal by its own reason; a refusal of the workspace call itself is not a defect", { skip }, async () => {
  const r = await rig({}, { "a.txt": TEN, "h.txt": TEN, "real.txt": TEN }, { "a.txt": EDITED, "h.txt": EDITED, "real.txt": EDITED });
  const h = await r.select("h.txt", [0]);
  linkSync(join(r.spec.wt, "h.txt"), join(r.spec.wt, "h2.txt"));
  assert.equal(await answer(r.discard([h])), "hard_link");
  // A link the review round cannot see (it appears between the round and intake): the file system's own refusal.
  for (const reason of ["symlink", "alias", "not_owned", "not_writable", "unsafe_path"] as const) {
    const refusing = await rig({ wrapFs: (fs) => ({ withWorkspace: (ws, sig, work) => fs.withWorkspace(ws, sig, (w) => work({ intake: async () => Promise.reject(new DiscardFsRefusal(reason)), replace: w.replace })) }) });
    assert.equal(await answer(refusing.discard([await refusing.select("a.txt", [0])])), reason);
  }
  for (const [reason, expected] of [["not_found", "workspace_not_ready"], ["unavailable", "E_UNAVAILABLE"], ["unsupported", "E_UNAVAILABLE"]] as const) {
    const refusing = await rig({ wrapFs: () => ({ withWorkspace: async () => Promise.reject(new DiscardFsRefusal(reason)) }) });
    assert.equal(await answer(refusing.discard([await refusing.select("a.txt", [0])])), expected, reason);
  }
});

test("a possibly-written file is journalled as such and not reported discarded; a never-placed file is observed as it is", { skip }, async () => {
  const pw = await rig({ wrapFs: (fs) => ({ withWorkspace: (ws, s, work) => fs.withWorkspace(ws, s, (w) => work({ intake: w.intake, replace: async () => ({ kind: "possibly_written", lostChange: false }) })) }) });
  assert.equal(await answer(pw.discard([await pw.select("a.txt", [0])])), "changed");
  assert.deepEqual(pw.journal.discardReads.detail(ops(pw)[0]?.operationId as string)?.files.map((f) => f.state), ["possibly_written"]);
  const np = await rig({ wrapFs: (fs) => ({ withWorkspace: (ws, s, work) => fs.withWorkspace(ws, s, (w) => work({ intake: w.intake, replace: async () => ({ kind: "not_placed", tempLeft: false }) })) }) });
  await answer(np.discard([await np.select("a.txt", [0])]));
  assert.deepEqual(np.journal.discardReads.detail(ops(np)[0]?.operationId as string)?.files.map((f) => [f.state, f.consistentWith]), [["uncertain", "before"]], "observed: still the original");
  // A hung observation is bounded: the call ends, the file `neither`.
  const hung = await rig({
    observe: () => new Promise<string | null>(() => undefined),
    wrapFs: (fs) => ({ withWorkspace: (ws, s, work) => fs.withWorkspace(ws, s, (w) => work({ intake: w.intake, replace: async () => ({ kind: "not_placed", tempLeft: false }) })) }),
  });
  assert.equal(await answer(hung.discard([await hung.select("a.txt", [0])])), "changed");
  assert.deepEqual(hung.journal.discardReads.detail(ops(hung)[0]?.operationId as string)?.files.map((f) => f.consistentWith), ["neither"]);
});

test("the conversion is checked on every file, and the scanner reads each file's own text", { skip }, async () => {
  const seen: string[] = [];
  const r = await rig({ scan: async (text) => (seen.push(text), 0) }, { ".gitattributes": "b.txt text eol=crlf\n", "a.txt": TEN, "b.txt": TEN }, { "a.txt": EDITED, "b.txt": EDITED.replace(/\n/g, "\r\n") });
  assert.equal(await answer(r.discard([await r.select("a.txt", [0]), await r.select("b.txt", [0])])), "unsupported_conversion", "the second file's conversion");
  const s = await rig({ scan: async (text) => (seen.push(text), 0) });
  seen.length = 0;
  await s.discard([await s.select("a.txt", [0])]);
  assert.deepEqual(seen, [EDITED], "the backup's own text");
});

test("a workspace that is not READY opens no review round; an abort during the store's usage read puts nothing; the user's call closes its own row", { skip }, async () => {
  const fin = await rig();
  const sel = await fin.select("a.txt", [0]);
  fin.journal.transitionWorkspace(fin.workspaceId, "FINALISED", { outcome: "merged" });
  const before = fin.rounds.count;
  assert.equal(await answer(fin.discard([sel])), "workspace_not_ready");
  assert.equal(fin.rounds.count, before, "refused before any review round");
  const ac = new AbortController();
  const usage = await rig({ onUsage: () => ac.abort() });
  assert.equal(await answer(usage.discard([await usage.select("a.txt", [0])], ac.signal)), "E_CANCELLED");
  assert.deepEqual([ops(usage).length, readdirSync(join(usage.spec.dir, "discard-backups")).filter((n) => n.endsWith(".blob"))], [0, []]);
  const np = await rig({ wrapFs: (fs) => ({ withWorkspace: (ws, s2, work) => fs.withWorkspace(ws, s2, (w) => work({ intake: w.intake, replace: async () => ({ kind: "not_placed", tempLeft: false }) })) }) });
  await answer(np.discard([await np.select("a.txt", [0])]));
  const closing = np.rows().filter((x) => x.action === "worktree.discard_hunks").at(-1);
  assert.deepEqual([closing?.payload["phase"], closing?.actor], ["reconciled", "user"]);
});

test("a cancel noticed while intake reads answers E_CANCELLED, not unavailable", { skip }, async () => {
  const ac = new AbortController();
  const r = await rig({ brokerFs: hooked({ afterRead: (p) => void (p.endsWith("/a.txt") && ac.abort()) }) }, { "a.txt": TEN, "b.txt": TEN }, { "a.txt": EDITED, "b.txt": EDITED });
  const a = await r.select("a.txt", [0]);
  const b = await r.select("b.txt", [0]);
  assert.equal(await answer(r.discard([a, b], ac.signal)), "E_CANCELLED");
  assert.equal(ops(r).length, 0);
});

test("a leftover whose removal keeps failing is counted (sweepLeft) and retried at the workspace's next live settlement", { skip }, async () => {
  const h: { failTemp?: "sync"; failTempRemoval?: boolean } = { failTemp: "sync", failTempRemoval: true };
  const r = await rig({ brokerFs: hooked(h) });
  assert.equal(await answer(r.discard([await r.select("a.txt", [0])])), "changed");
  assert.equal(temps(r).length, 1, "left: its removal fails every time");
  assert.deepEqual([lastRow(r)["sweptCount"], lastRow(r)["sweepLeft"]], [0, 1]);
  assert.equal(r.settlement.pendingSweeps(), 1);
  // Still failing: the retry keeps it.
  await r.settlement.settleWorkspace(r.workspaceId, () => false);
  assert.equal(r.settlement.pendingSweeps(), 1);
  h.failTempRemoval = false;
  await r.settlement.settleWorkspace(r.workspaceId, () => false);
  assert.deepEqual(temps(r), [], "removed by the retry");
  assert.equal(r.settlement.pendingSweeps(), 0);
  // A success records no sweepLeft.
  const ok = await rig();
  await ok.discard([await ok.select("a.txt", [0])]);
  assert.equal(lastRow(ok)["sweepLeft"], undefined);
});

test("a sweep cut off by the deadline is aborted and awaited before the call answers; a hung one is cut off, recorded failed and retried", { skip }, async () => {
  let finished = false;
  const slow = await rig({ endDeadlineMs: 30, sweepTemps: (_w, _p, signal) => new Promise<number>((res) => signal.addEventListener("abort", () => setTimeout(() => ((finished = true), res(0)), 20), { once: true })) });
  assert.equal(await answer(slow.discard([await slow.select("a.txt", [0])])), "ok");
  assert.equal(finished, true, "the aborted sweep finished before the answer");
  assert.equal(lastRow(slow)["sweepFailed"], 1);
  assert.equal(slow.settlement.pendingSweeps(), 1, "retried later");
  const hung = await rig({ endDeadlineMs: 30, sweepTemps: () => new Promise<number>(() => undefined) });
  const t0 = performance.now();
  assert.equal(await answer(hung.discard([await hung.select("a.txt", [0])])), "ok");
  assert.ok(performance.now() - t0 < 20_000, "bounded");
  assert.equal(lastRow(hung)["sweepFailed"], 1);
});

test("the admission is held from before the reads to the intent's commit, and given back at the commit, not at the end", { skip }, async () => {
  const admission = createBackupAdmission();
  let atUsage = -1;
  let atRename = -1;
  const r = await rig({ admission, onUsage: () => void (atUsage = admission.inFlight), brokerFs: hooked({ beforeRename: () => void (atRename = admission.inFlight) }) });
  assert.equal(await answer(r.discard([await r.select("a.txt", [0])])), "ok");
  assert.ok(atUsage > 0, "held inside the intent (not given back right after it was acquired)");
  assert.equal(atRename, 0, "given back at the commit, before the writes");
  assert.equal(admission.inFlight, 0);
});

test("a retried sweep whose file-system call hangs is cut off: the next call proceeds within the bound, the retry kept", { skip }, async () => {
  const h: { failTemp?: "sync"; failTempRemoval?: boolean } = { failTemp: "sync", failTempRemoval: true };
  let hang = false;
  const r = await rig({ brokerFs: hooked(h), settlementTimeoutMs: 50, settlementSweep: (real, ...a) => (hang ? new Promise<number>(() => undefined) : real(...a)) });
  assert.equal(await answer(r.discard([await r.select("a.txt", [0])])), "changed");
  assert.equal(r.settlement.pendingSweeps(), 1);
  hang = true;
  delete h.failTemp;
  h.failTempRemoval = false;
  const t0 = performance.now();
  // The next call: its live settlement retries the hung sweep, cuts it off, and the call proceeds under the mutex.
  assert.equal(await answer(r.discard([await r.select("a.txt", [0])])), "ok");
  assert.ok(performance.now() - t0 < 15_000, "bounded");
  assert.equal(r.settlement.pendingSweeps(), 1, "kept for the next settlement");
});

test("the retry list: a workspace no longer READY is dropped, the oldest entry makes room at the cap, a refused sweep is not queued", { skip }, async () => {
  const r = await rig();
  // 64 entries for workspaces the journal does not know: the 65th, a live one, still gets in.
  for (let i = 0; i < 64; i++) r.settlement.retrySweep(`gone-${i}`, ["a.txt"]);
  assert.equal(r.settlement.pendingSweeps(), 64);
  r.settlement.retrySweep(r.workspaceId, ["a.txt"]);
  assert.equal(r.settlement.pendingSweeps(), 1, "the unknown workspaces were dropped to make room");
  // At the cap with live workspaces only: the oldest makes room.
  const live = await rig();
  for (let i = 0; i < 64; i++) {
    const id = live.journal.createWorkspace({ projectId: "p", branch: `axis/r${i}`, baseRef: "main", baseSha: "a".repeat(40), createdBy: "user" }).value.id;
    live.journal.setWorktreePath(id, join(live.spec.root, `r${i}`), "user");
    live.journal.transitionWorkspace(id, "READY");
    live.settlement.retrySweep(id, ["a.txt"]);
  }
  live.settlement.retrySweep(live.workspaceId, ["a.txt"]);
  assert.equal(live.settlement.pendingSweeps(), 64, "never refused: the oldest made room");
  // A workspace that left READY is dropped at its retry.
  live.journal.transitionWorkspace(live.workspaceId, "REMOVING");
  await live.settlement.settleWorkspace(live.workspaceId, () => false).catch(() => undefined);
  assert.equal(live.settlement.pendingSweeps(), 63);
  // A sweep the workspace call itself refused is not queued.
  const refused = await rig({ sweepTemps: async () => Promise.reject(new DiscardFsRefusal("unavailable")) });
  await refused.discard([await refused.select("a.txt", [0])]);
  assert.equal(lastRow(refused)["sweepFailed"], 1);
  assert.equal(refused.settlement.pendingSweeps(), 0);
});
