// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 4 (docs/design/files-contract.md sections 2 and 3.8): checkout admission by the recorded repository identity, and
// the descriptor owner's settlement and budgets. Real repositories; Linux only (other platforms refuse, with a fake platform).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, renameSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { Admission, AdmissionRefusal, admitCheckout, FilesCallLimit, MAX_CALL_DESCRIPTORS, MAX_FILES_CALLS, MAX_PROJECT_CALLS } from "../src/bindings/files-admission.js";
import { git, openFds, refusal, repo, skip, world } from "./files-admission-rig.js";

test("a checkout is admitted by its recorded identity, read through its anchor, and every descriptor is settled", { skip }, async () => {
  const w = world();
  const before = openFds();
  const limit = new FilesCallLimit();
  const adm = new Admission(limit, "p");
  const got = await admitCheckout(w.deps, "p", adm);
  assert.equal(got.root, w.a.path);
  assert.equal(limit.active, 1);
  // The anchor names the admitted directory itself: one name through its descriptor reads A's file.
  assert.equal(readFileSync(`/proc/self/fd/${got.anchor.fd}/f.txt`, "utf8"), "REPO-A");
  await got.recheck();
  await adm.settle();
  assert.equal(adm.open, 0);
  assert.ok([...adm.closes.values()].every((n) => n === 1), "each descriptor closed exactly once");
  assert.equal(openFds(), before, "no descriptor left open");
  assert.equal(limit.active, 0, "the slot is released by settlement");
});

test("admission refuses a legacy row, a changed repository identity, a linked-tree registration and another repository at the path", { skip }, async () => {
  const w = world();
  const run = async (): Promise<string> => {
    const adm = new Admission(new FilesCallLimit(), "p");
    try {
      return await refusal(admitCheckout(w.deps, "p", adm));
    } finally {
      await adm.settle();
    }
  };
  assert.equal(await run(), "admitted");
  w.projects.set("p", { ...w.a, gitDirId: null });
  assert.equal(await run(), "E_NOT_FOUND:not_found", "a legacy row without a binding");
  w.projects.set("p", { ...w.a, gitDirId: "1:1" });
  assert.equal(await run(), "E_NOT_FOUND:not_found", "a stored identity that differs");
  // The registered repository moved aside and a different repository initialised at the same path.
  w.projects.set("p", w.a);
  renameSync(w.a.path, `${w.a.path}.aside`);
  repo("A", w.root, "REPO-B");
  assert.equal(await run(), "E_NOT_FOUND:not_found", "same path strings, another repository");
  // A project registered at a linked worktree has no binding.
  const lt = join(w.root, "lt");
  git(`${w.a.path}.aside`, "worktree", "add", "-q", lt);
  w.projects.set("p", { path: lt, commonDir: join(`${w.a.path}.aside`, ".git"), gitDirId: w.a.gitDirId });
  assert.equal(await run(), "E_NOT_FOUND:not_found", "a linked-tree registration");
  w.projects.delete("p");
  assert.equal(await run(), "E_NOT_FOUND:not_found", "an unknown project");
});

test("an untrusted, unchanged project is admitted: the trust flag is not read", { skip }, async () => {
  const w = world();
  w.projects.set("p", { ...w.a, trusted: false } as never);
  const adm = new Admission(new FilesCallLimit(), "p");
  assert.equal(await refusal(admitCheckout(w.deps, "p", adm)), "admitted");
  await adm.settle();
});

test("the recheck after the last read refuses a repository swapped in after admission", { skip }, async () => {
  const w = world();
  const adm = new Admission(new FilesCallLimit(), "p");
  const got = await admitCheckout(w.deps, "p", adm);
  renameSync(w.a.path, `${w.a.path}.aside`);
  repo("A", w.root, "REPO-B");
  assert.equal(await refusal(got.recheck()), "E_NOT_FOUND:not_found");
  await adm.settle();
});

test("settlement waits for every pending lookup, closes each descriptor once, and closes a late open on arrival", { skip }, async () => {
  const w = world();
  const adm = new Admission(new FilesCallLimit(), "p");
  const got = await admitCheckout(w.deps, "p", adm);
  const leave = got.anchor.enter();
  let settled = false;
  const settling = adm.settle().then(() => void (settled = true));
  let second = false;
  const again = adm.settle().then(() => void (second = true));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(got.anchor.live(), false, "live() is false before any close");
  assert.equal(adm.closes.size, 0, "nothing is closed while a lookup is pending");
  assert.equal(settled, false);
  assert.equal(second, false, "a second settle waits for the same drain");
  leave();
  await Promise.all([settling, again]);
  assert.equal(adm.open, 0);
  assert.ok([...adm.closes.values()].every((n) => n === 1));
  // A lookup after settlement began is refused; a late open is closed on arrival.
  assert.throws(() => got.anchor.enter(), (e: unknown) => e instanceof AdmissionRefusal && e.reason === "anchor_closed");
  const late = await open(w.a.path, "r");
  await assert.rejects(adm.adopt(late), (e: unknown) => e instanceof AdmissionRefusal && e.reason === "anchor_closed");
  assert.equal(adm.closes.get(late), 1, "the late handle was closed");
  // The broker checks live() before forming any path (its own tests pin that it then refuses anchor-closed).
  assert.equal(got.anchor.live(), false);
});

test("the budgets: at most 8 descriptors per call, 32 calls daemon-wide and 8 per project", { skip }, async () => {
  const w = world();
  const adm = new Admission(new FilesCallLimit(), "p");
  for (let i = 0; i < MAX_CALL_DESCRIPTORS; i++) await adm.adopt(await open(w.a.path, "r"));
  const extra = await open(w.a.path, "r");
  await assert.rejects(adm.adopt(extra), (e: unknown) => e instanceof AdmissionRefusal && e.reason === "budget");
  assert.equal(adm.closes.get(extra), 1, "the refused handle is closed, not leaked");
  await adm.settle();
  assert.equal(adm.closes.size, MAX_CALL_DESCRIPTORS + 1);
  assert.ok([...adm.closes.values()].every((n) => n === 1));
  const limit = new FilesCallLimit();
  const busy = Array.from({ length: MAX_PROJECT_CALLS }, () => new Admission(limit, "dead-mount"));
  assert.throws(() => new Admission(limit, "dead-mount"), (e: unknown) => e instanceof AdmissionRefusal && e.reason === "budget", "one project holds at most 8");
  const others = Array.from({ length: MAX_FILES_CALLS - MAX_PROJECT_CALLS }, (_, i) => new Admission(limit, `p${i % 4}`));
  assert.equal(limit.active, MAX_FILES_CALLS);
  assert.throws(() => new Admission(limit, "fresh"), (e: unknown) => e instanceof AdmissionRefusal && e.reason === "budget", "the 33rd call opens nothing");
  for (const c of [...busy, ...others]) await c.settle();
  assert.equal(limit.active, 0);
  assert.equal(limit.activeFor("dead-mount"), 0);
});

test("an early close is exactly once and returns the budget", { skip }, async () => {
  const w = world();
  const adm = new Admission(new FilesCallLimit(), "p");
  const h = await adm.adopt(await open(w.a.path, "r"));
  await adm.settleOne(h);
  await adm.settleOne(h);
  assert.equal(adm.closes.get(h), 1);
  assert.equal(adm.open, 0);
  await adm.settle();
  assert.equal(adm.closes.get(h), 1, "settlement does not close it again");
});

test("an aborted call stops admission and refuses unavailable, still settling what it opened", { skip }, async () => {
  const w = world();
  const ac = new AbortController();
  ac.abort();
  const adm = new Admission(new FilesCallLimit(), "p");
  assert.equal(await refusal(admitCheckout({ ...w.deps, signal: ac.signal }, "p", adm)), "E_UNAVAILABLE:unavailable");
  await adm.settle();
  assert.equal(adm.open, 0);
});

test("admission descriptors are close-on-exec: an exec'd child does not inherit the anchor", { skip }, async () => {
  const w = world();
  const adm = new Admission(new FilesCallLimit(), "p");
  const got = await admitCheckout(w.deps, "p", adm);
  const flags = /flags:\s+(\d+)/.exec(readFileSync(`/proc/self/fdinfo/${got.anchor.fd}`, "utf8"))?.[1] ?? "0";
  assert.ok((parseInt(flags, 8) & 0o2000000) !== 0, "O_CLOEXEC set");
  const child = spawnSync("ls", [`/proc/self/fd/${got.anchor.fd}`], { encoding: "utf8" });
  assert.notEqual(child.status, 0, "the child has no such descriptor");
  await adm.settle();
});

test("every platform but Linux is unavailable (a fake platform value)", async () => {
  const w = world();
  for (const platform of ["darwin", "win32"] as const) {
    const adm = new Admission(new FilesCallLimit(), "p");
    assert.equal(await refusal(admitCheckout({ ...w.deps, platform }, "p", adm)), "E_UNAVAILABLE:unavailable", platform);
    await adm.settle();
  }
});

test("axis.files/1 is served from DC-1a PR 5b: user rows at the contract tiers, no planned row, never a plugin or web method", async () => {
  const { lookupMethod } = await import("@axis/protocol");
  const { PLANNED_RULES, RULES } = await import("../src/index.js");
  const { PLUGIN_DENY_CONTRACTS } = await import("../src/policy/plugin-rules.js");
  const { WEB_ALLOWED } = await import("../src/policy/rule-table-policy.js");
  for (const [m, tier] of [["list", 0], ["stat", 0], ["read", 1]] as const) {
    assert.equal(lookupMethod("axis.files", 1, m)?.tier, tier, `${m} is served at tier ${tier}`);
    const row = RULES[`axis.files/1.${m}`] as { readonly tier: number; readonly actors?: unknown; readonly trust?: unknown } | undefined;
    assert.equal(row?.tier, tier, `${m} has its served row`);
    assert.equal(PLANNED_RULES[`axis.files/1.${m}`], undefined, `${m} has no planned row`);
    assert.equal(WEB_ALLOWED.has(`axis.files/1.${m}`), false, `${m} is not a web method`);
  }
  assert.ok(PLUGIN_DENY_CONTRACTS.includes("axis.files/"), "no plugin set may ever hold a files method");
});

test("with no descriptor held, a second settle still waits for the pending lookup and the slot stays charged until then", async () => {
  const limit = new FilesCallLimit();
  const adm = new Admission(limit, "p");
  const leave = adm.enter();
  let done = 0;
  const a = adm.settle().then(() => void done++);
  const b = adm.settle().then(() => void done++);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(done, 0, "neither settle returns while a lookup is pending");
  assert.equal(limit.active, 1, "the slot is still charged");
  leave();
  await Promise.all([a, b]);
  assert.equal(limit.active, 0);
});

test("a call charged to another project is refused: the per-project limit cannot be bypassed by mis-wiring", { skip }, async () => {
  const w = world();
  const limit = new FilesCallLimit();
  const adm = new Admission(limit, "someone-else");
  assert.equal(await refusal(admitCheckout(w.deps, "p", adm)), "E_UNAVAILABLE:unavailable");
  assert.equal(adm.open, 0, "nothing was opened");
  await adm.settle();
  assert.equal(limit.active, 0);
});
