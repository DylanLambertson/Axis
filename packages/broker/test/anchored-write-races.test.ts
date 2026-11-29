// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4a (docs/design/discard-hunks.md section 0): the anchored replace under a directory that cannot sync, a change in the
// residual window, a parent moved out of the root, an owner closing mid-call, a real file at the temporary name, a hard
// link, a name that appears before the link, and timestamps too coarse to see a rewrite. Linux only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ABSENT, BrokerError, replaceAnchored } from "../src/index.js";
import { arena, dg, reason, skip, temps, traced } from "./anchored-rig.js";

test("a directory that cannot sync refuses before anything is created or renamed, at the root, below it and for a create", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/a.txt"), "old");
  writeFileSync(join(w.wt, "a.txt"), "old");
  const fs = traced({ noDirSync: true }).fs;
  assert.equal(await reason(replaceAnchored(w.deps(fs), "wt1", "d/a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "fs-error");
  assert.equal(await reason(replaceAnchored(w.deps(fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "fs-error");
  assert.equal(await reason(replaceAnchored(w.deps(fs), "wt1", "d/n.txt", Buffer.from("n"), { base: ABSENT, maxBytes: 1024 })), "fs-error");
  assert.deepEqual([readFileSync(join(w.wt, "d/a.txt"), "utf8"), readFileSync(join(w.wt, "a.txt"), "utf8")], ["old", "old"]);
  assert.deepEqual([temps(w.wt), temps(join(w.wt, "d"))], [[], []]);
  assert.throws(() => statSync(join(w.wt, "d/n.txt")));
});

test("a change made in place to the replaced file in the residual window is reported as lostChange", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const quiet = await replaceAnchored(w.deps(), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  assert.equal(quiet.lostChange, false);
  const t = traced({ onRename: () => writeFileSync(join(w.wt, "a.txt"), "theirs, in place") });
  const r = await replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("ours"), { base: dg("new"), maxBytes: 1024 });
  assert.equal(r.lostChange, true, "their change is gone from the name and the caller must say so");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "ours");
});

test("a parent moved out of the root and not put back refuses before the rename, with nothing written anywhere", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/a.txt"), "old");
  const t = traced({ onWrite: () => renameSync(join(w.wt, "d"), join(w.outside, "d")) });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "d/a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "swapped");
  assert.equal(readFileSync(join(w.outside, "d/a.txt"), "utf8"), "old", "the bytes never land outside the worktree");
  assert.deepEqual(temps(join(w.outside, "d")), []);
});

test("an owner that starts closing before the rename: the rename never runs, the temporary file goes, the answer is anchor-closed", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const t = traced({ onSync: () => void (w.anchor.closed = true) });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "anchor-closed");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old");
  assert.deepEqual(temps(w.wt), []);
  assert.equal(w.anchor.pending, 0, "the call's own pending lookup is released");
});

test("a real file at the temporary name is refused by O_EXCL itself, a bounded number of times", { skip }, async () => {
  const w = arena();
  await replaceAnchored(w.deps(traced({ plant: 3 }).fs), "wt1", "a.txt", Buffer.from("x"), { base: ABSENT, maxBytes: 1024 });
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "x");
  assert.equal(temps(w.wt).length, 3, "the planted files are someone else's and are left alone");
  const v = arena();
  assert.equal(await reason(replaceAnchored(v.deps(traced({ plant: 4 }).fs), "wt1", "b.txt", Buffer.from("x"), { base: ABSENT, maxBytes: 1024 })), "exists");
});

test("the base check refuses a hard link made after the walk, and a name that appears before the link is stale, not possibly-written", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const t = traced({ onWrite: () => linkSync(join(w.wt, "a.txt"), join(w.wt, "other")) });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "hardlink");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old");
  const u = traced({ onLink: () => writeFileSync(join(w.wt, "n.txt"), "theirs") });
  assert.equal(await reason(replaceAnchored(w.deps(u.fs), "wt1", "n.txt", Buffer.from("ours"), { base: ABSENT, maxBytes: 1024 })), "stale");
  assert.equal(readFileSync(join(w.wt, "n.txt"), "utf8"), "theirs");
  assert.deepEqual(temps(w.wt), []);
});

test("a rewrite the timestamps cannot show is caught by the second digest", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const t = traced({ afterFirstRead: () => writeFileSync(join(w.wt, "a.txt"), "OLD") });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "stale");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "OLD");
});

test("the anchored replace never carries setuid or setgid bits", { skip }, async () => {
  const { chmodSync } = await import("node:fs");
  const w = arena();
  writeFileSync(join(w.wt, "s.sh"), "old");
  chmodSync(join(w.wt, "s.sh"), 0o6755);
  await replaceAnchored(w.deps(), "wt1", "s.sh", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  assert.equal(statSync(join(w.wt, "s.sh")).mode & 0o7777, 0o755);
});

test("an owner that starts closing after the last anchor check, during the base check, still stops the rename", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const t = traced({ afterFirstRead: () => void (w.anchor.closed = true) });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "anchor-closed");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old");
  assert.deepEqual(temps(w.wt), []);
});

test("an owner that starts closing in the base check's last lookup, just before the rename, still stops it", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  let lookups = 0;
  // The resolve and the walk look the name up first; the base check's own lstat (the third) is the last before the rename.
  const t = traced({ onLstat: { name: "a.txt", run: () => void (++lookups === 3 && (w.anchor.closed = true)) } });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "anchor-closed");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old");
  assert.deepEqual(temps(w.wt), []);
});

test("an owner closing in the root check just before the base check's open is anchor-closed, never stale", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  let calls = 0;
  const probe = traced({ onReadlink: () => void calls++ });
  await replaceAnchored(w.deps(probe.fs), "wt1", "a.txt", Buffer.from("x"), { base: dg("old"), maxBytes: 1024 });
  // The readlink of the root check after the temporary file is durable comes right before the base check opens the file.
  const v = arena();
  writeFileSync(join(v.wt, "a.txt"), "old");
  const resolveAndWalk = calls - 2; // the last two are that root check and the parent check before the rename
  const t = traced({ onReadlink: (n) => void (n === resolveAndWalk + 1 && (v.anchor.closed = true)) });
  assert.equal(await reason(replaceAnchored(v.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "anchor-closed");
  assert.equal(readFileSync(join(v.wt, "a.txt"), "utf8"), "old");
  assert.deepEqual(temps(v.wt), []);
});

test("an anchored refusal whose temporary file cannot be removed is temp-left and names the refusal it followed", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const p = replaceAnchored(w.deps(traced({ fail: "unlink" }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("other"), maxBytes: 1024 });
  await assert.rejects(p, (e: unknown) => e instanceof BrokerError && e.reason === "temp-left" && e.details["refusal"] === "stale");
});

test("a create whose parent moves out of the root before the link refuses swapped, and nothing lands outside", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d"));
  const t = traced({ onWrite: () => renameSync(join(w.wt, "d"), join(w.outside, "d")) });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "d/n.txt", Buffer.from("n"), { base: ABSENT, maxBytes: 1024 })), "swapped");
  assert.throws(() => statSync(join(w.outside, "d/n.txt")));
  assert.deepEqual(temps(join(w.outside, "d")), []);
});

test("a create whose owner starts closing in its last lookup before the link: the link never runs, anchor-closed", { skip }, async () => {
  const w = arena();
  let lookups = 0;
  // The resolve and the walk look the absent name up first; the create's own check (the third) is the last before the link.
  const t = traced({ onLstat: { name: "n.txt", run: () => void (++lookups === 3 && (w.anchor.closed = true)) } });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "n.txt", Buffer.from("n"), { base: ABSENT, maxBytes: 1024 })), "anchor-closed");
  assert.throws(() => statSync(join(w.wt, "n.txt")));
  assert.deepEqual(temps(w.wt), []);
});

test("a same-size rewrite in the window that the timestamps cannot show is still a lost change: the digest decides", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  // The replaced file's stat is frozen at its first answer (coarse timestamps), so only its content can show the rewrite.
  const t = traced({ afterFirstRead: () => undefined, onRename: () => writeFileSync(join(w.wt, "a.txt"), "OLD") });
  const r = await replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  assert.equal(r.lostChange, true);
});

test("a directory sync failing after the rename is possibly-written and still says whether another change was lost", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const t = traced({ fail: "syncDir", onRename: () => writeFileSync(join(w.wt, "a.txt"), "theirs, in place") });
  await assert.rejects(replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 }), (e: unknown) => e instanceof BrokerError && e.reason === "possibly-written" && e.details["lostChange"] === true);
  writeFileSync(join(w.wt, "b.txt"), "old");
  await assert.rejects(replaceAnchored(w.deps(traced({ fail: "syncDir" }).fs), "wt1", "b.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 }), (e: unknown) => e instanceof BrokerError && e.details["lostChange"] === false);
});

test("a raw error opening the root directory for the sync is a closed fs-error, with no descriptor path in it", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  await assert.rejects(replaceAnchored(w.deps(traced({ failRootOpen: true }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 }), (e: unknown) => e instanceof BrokerError && e.reason === "fs-error" && !e.message.includes("/proc"));
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old");
  assert.deepEqual(temps(w.wt), []);
});
