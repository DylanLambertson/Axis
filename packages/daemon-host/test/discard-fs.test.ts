// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard's file system (DC-4e, docs/design/discard-hunks.md sections 4 and 9): intake refuses every file the discard
// must not touch, before anything is backed up, and the replace writes the planned bytes through DC-4a's anchored replace
// with its compare-and-swap and a last check at the rename. Real files in a real linked worktree; Linux only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contentDigest } from "../src/bindings/files-fs.js";
import { DiscardFsRefusal, ownedAsNew, type DiscardFs } from "../src/bindings/discard-fs.js";
import { discardWorld, hooked, skip } from "./discard-fs-rig.js";

const enc = (s: string): Uint8Array => Buffer.from(s);
const me = { uid: process.geteuid?.() ?? -1, gid: process.getgid?.() ?? -1 };
async function why(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "admitted";
  } catch (e) {
    assert.ok(e instanceof DiscardFsRefusal, String(e));
    return e.reason;
  }
}
const intake = (d: DiscardFs, signal: AbortSignal, paths: string[]) => d.withWorkspace("w", signal, (c) => c.intake(paths));
const temps = (dir: string): string[] => readdirSync(dir).filter((n) => n.startsWith(".axis-swap-"));

test("intake reads each file through the anchor: its bytes, their digest and its dev:ino; nothing is written", { skip }, async () => {
  const w = discardWorld();
  mkdirSync(join(w.wt, "src"));
  writeFileSync(join(w.wt, "src/a.ts"), "alpha\n");
  writeFileSync(join(w.wt, "b.txt"), "beta\n");
  const files = await intake(w.make(), w.signal, ["src/a.ts", "b.txt"]);
  assert.deepEqual(files.map((f) => [f.path, Buffer.from(f.bytes).toString(), f.digest]), [["src/a.ts", "alpha\n", contentDigest(enc("alpha\n"))], ["b.txt", "beta\n", contentDigest(enc("beta\n"))]]);
  const st = statSync(join(w.wt, "b.txt"), { bigint: true });
  assert.equal(files[1]?.id, `${st.dev}:${st.ino}`);
  assert.equal(readFileSync(join(w.wt, "b.txt"), "utf8"), "beta\n");
});

test("intake refuses a link anywhere, a second link, one file twice, an oversize file and a missing one", { skip }, async () => {
  const w = discardWorld({ maxFileBytes: 64 });
  mkdirSync(join(w.wt, "real"));
  writeFileSync(join(w.wt, "real/f.txt"), "f\n");
  symlinkSync("real", join(w.wt, "dirlink"));
  symlinkSync("real/f.txt", join(w.wt, "leaf.txt"));
  writeFileSync(join(w.wt, "h.txt"), "h\n");
  linkSync(join(w.wt, "h.txt"), join(w.wt, "h2.txt"));
  writeFileSync(join(w.wt, "big.txt"), "x".repeat(65));
  const d = w.make();
  assert.equal(await why(intake(d, w.signal, ["dirlink/f.txt"])), "symlink", "a link in a directory component");
  assert.equal(await why(intake(d, w.signal, ["leaf.txt"])), "symlink", "the file itself is a link");
  assert.equal(await why(intake(d, w.signal, ["h.txt"])), "hard_link");
  assert.equal(await why(intake(d, w.signal, ["real/f.txt", "real/f.txt"])), "alias", "one dev:ino selected twice");
  assert.equal(await why(intake(d, w.signal, ["big.txt"])), "too_large");
  let reads = 0;
  const counting = w.make({ fs: hooked({ afterRead: (p) => void (p.endsWith("/big.txt") && reads++) }) });
  assert.equal(await why(intake(counting, w.signal, ["big.txt"])), "too_large");
  assert.equal(reads, 0, "refused by its size, never read");
  assert.equal(await why(intake(d, w.signal, ["nope.txt"])), "not_found");
});

test("the owner rule: the uid is the daemon's, and the gid is what a new file there would get (setgid directory or egid)", { skip }, async () => {
  const w = discardWorld();
  mkdirSync(join(w.wt, "shared"));
  writeFileSync(join(w.wt, "mine.txt"), "m\n");
  writeFileSync(join(w.wt, "shared/s.txt"), "s\n");
  // Accepted as is: the daemon's own file in a plain directory.
  assert.equal((await intake(w.make(), w.signal, ["mine.txt"])).length, 1);
  // Another user's file (root's included): refused, never chowned.
  for (const uid of [0, me.uid + 1]) assert.equal(await why(intake(w.make({ ids: () => ({ uid, gid: me.gid }) }), w.signal, ["mine.txt"])), "not_owned", `uid ${uid}`);
  // A file whose group is not the daemon's egid, in a directory that is not setgid: a new file would change its group.
  const otherGid = { uid: me.uid, gid: me.gid + 1 };
  assert.equal(await why(intake(w.make({ ids: () => otherGid }), w.signal, ["shared/s.txt"])), "not_owned", "a supplementary group, plain directory");
  // The same file in a setgid directory of its group: a new file gets the directory's group, so it is accepted.
  chmodSync(join(w.wt, "shared"), 0o2755);
  assert.equal((await intake(w.make({ ids: () => otherGid }), w.signal, ["shared/s.txt"])).length, 1, "setgid directory of the file's group");
  // Pure cases the box cannot create: a root-owned file, and a setgid directory of ANOTHER group than the file's.
  const st = (uid: number, gid: number, mode = 0o644) => ({ id: "1:1", kind: "file" as const, nlink: 1, size: 0, mtime: "0", ctime: "0", mode, uid, gid });
  assert.equal(ownedAsNew(st(0, 0), st(0, 0, 0o755), { uid: 1000, gid: 1000 }), false, "root's file");
  assert.equal(ownedAsNew(st(1000, 1000), st(1000, 2000, 0o2775), { uid: 1000, gid: 1000 }), false, "setgid directory of another group");
  assert.equal(ownedAsNew(st(1000, 2000), st(1000, 2000, 0o2775), { uid: 1000, gid: 1000 }), true, "setgid directory of the file's group");
  const { mode: _m, ...noMode } = st(1000, 1000, 0o755);
  assert.equal(ownedAsNew(st(1000, 1000), noMode, { uid: 1000, gid: 1000 }), false, "a directory whose mode the file system did not report");
  const { uid: _u, ...noOwner } = st(1000, 1000);
  assert.equal(ownedAsNew(noOwner, st(1000, 1000, 0o755), { uid: 1000, gid: 1000 }), false, "an owner the file system did not report");
});

test("a directory the daemon cannot write is not_writable at intake; a read-only FILE in a writable one is replaced, mode kept", { skip }, async () => {
  const w = discardWorld();
  mkdirSync(join(w.wt, "ro"));
  writeFileSync(join(w.wt, "ro/a.txt"), "a\n");
  writeFileSync(join(w.wt, "lock.txt"), "old\n");
  chmodSync(join(w.wt, "lock.txt"), 0o444);
  const d = w.make();
  chmodSync(join(w.wt, "ro"), 0o555);
  try {
    if (me.uid !== 0) assert.equal(await why(intake(d, w.signal, ["ro/a.txt"])), "not_writable");
    assert.equal(await why(intake(w.make({ writable: async () => false }), w.signal, ["lock.txt"])), "not_writable", "the check is the access answer");
  } finally {
    chmodSync(join(w.wt, "ro"), 0o755);
  }
  const out = await d.withWorkspace("w", w.signal, async (c) => c.replace((await c.intake(["lock.txt"]))[0] as never, enc("new\n")));
  assert.deepEqual(out, { kind: "written", lostChange: false });
  assert.equal(readFileSync(join(w.wt, "lock.txt"), "utf8"), "new\n");
  assert.equal(statSync(join(w.wt, "lock.txt")).mode & 0o777, 0o444);
});

test("the replace writes the planned bytes, keeps the mode, reads them back, and never touches the index", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "x.sh"), "echo new\n");
  chmodSync(join(w.wt, "x.sh"), 0o755);
  const index = w.index();
  const d = w.make();
  const out = await d.withWorkspace("w", w.signal, async (c) => c.replace((await c.intake(["x.sh"]))[0] as never, enc("echo old\n")));
  assert.deepEqual(out, { kind: "written", lostChange: false });
  assert.equal(readFileSync(join(w.wt, "x.sh"), "utf8"), "echo old\n");
  assert.equal(statSync(join(w.wt, "x.sh")).mode & 0o777, 0o755);
  assert.equal(w.index(), index, "the index file is byte for byte unchanged");
  assert.deepEqual(temps(w.wt), []);
});

test("the compare-and-swap: a file changed, or swapped for another inode with the same bytes, after intake is not placed", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "c.txt"), "one\n");
  const d = w.make();
  const changed = await d.withWorkspace("w", w.signal, async (c) => {
    const [f] = await c.intake(["c.txt"]);
    writeFileSync(join(w.wt, "c.txt"), "theirs\n");
    return c.replace(f as never, enc("plan\n"));
  });
  assert.deepEqual(changed, { kind: "not_placed", tempLeft: false });
  assert.equal(readFileSync(join(w.wt, "c.txt"), "utf8"), "theirs\n");
  const swapped = await d.withWorkspace("w", w.signal, async (c) => {
    const [f] = await c.intake(["c.txt"]);
    // The same bytes in a NEW inode: created before the old one goes, so its number cannot be reused.
    writeFileSync(join(w.wt, "c.new"), "theirs\n");
    renameSync(join(w.wt, "c.new"), join(w.wt, "c.txt"));
    return c.replace(f as never, enc("plan\n"));
  });
  assert.deepEqual(swapped, { kind: "not_placed", tempLeft: false }, "the dev:ino check at the rename");
  assert.equal(readFileSync(join(w.wt, "c.txt"), "utf8"), "theirs\n");
  assert.deepEqual(temps(w.wt), []);
});

test("the owner rule is checked again at the rename, through the handles", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "o.txt"), "o\n");
  let calls = 0;
  // The daemon's identity as seen by intake (one call), then a different group by the time of the rename.
  const d = w.make({ ids: () => (++calls <= 1 ? me : { uid: me.uid, gid: me.gid + 1 }) });
  const out = await d.withWorkspace("w", w.signal, async (c) => c.replace((await c.intake(["o.txt"]))[0] as never, enc("p\n")));
  assert.deepEqual(out, { kind: "not_placed", tempLeft: false });
  assert.equal(readFileSync(join(w.wt, "o.txt"), "utf8"), "o\n");
});

test("a writer appending in the residual window, after the last check and before the rename, is reported as a lost change", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "r.txt"), "base\n");
  const d = w.make({ fs: hooked({ beforeRename: (to) => appendFileSync(to, "late\n") }) });
  const out = await d.withWorkspace("w", w.signal, async (c) => c.replace((await c.intake(["r.txt"]))[0] as never, enc("plan\n")));
  assert.deepEqual(out, { kind: "written", lostChange: true }, "never silent");
  assert.equal(readFileSync(join(w.wt, "r.txt"), "utf8"), "plan\n");
});

test("disk full at the temporary write or sync, or a failed removal of it: not placed, the original untouched", { skip }, async () => {
  for (const h of [{ failTemp: "write" as const }, { failTemp: "sync" as const }, { failTemp: "sync" as const, failTempRemoval: true }]) {
    const w = discardWorld();
    writeFileSync(join(w.wt, "f.txt"), "orig\n");
    const d = w.make({ fs: hooked(h) });
    const out = await d.withWorkspace("w", w.signal, async (c) => c.replace((await c.intake(["f.txt"]))[0] as never, enc("plan\n")));
    assert.deepEqual(out, { kind: "not_placed", tempLeft: h.failTempRemoval === true }, JSON.stringify(h));
    assert.equal(readFileSync(join(w.wt, "f.txt"), "utf8"), "orig\n");
    assert.equal(temps(w.wt).length, h.failTempRemoval === true ? 1 : 0, "a temporary file is left only when its removal failed");
  }
});

test("not served off Linux; an unknown or not admitted workspace is refused before any file is read", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "a.txt"), "a\n");
  assert.equal(await why(intake(w.make({ platform: "darwin" }), w.signal, ["a.txt"])), "unsupported");
  const d = w.make();
  assert.equal(await why(d.withWorkspace("nope", w.signal, async () => 1)), "not_found");
  w.workspaces.set("w", { projectId: "p", worktreePath: w.wt, state: "FINALISED" });
  assert.equal(await why(intake(d, w.signal, ["a.txt"])), "not_found", "only a READY workspace is admitted");
  const ac = new AbortController();
  ac.abort();
  assert.equal(await why(intake(d, ac.signal, ["a.txt"])), "unavailable");
});

test("a rename that fails is possibly written; a read-back that differs from the plan is possibly written, never written", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "f.txt"), "orig\n");
  const failing = w.make({ fs: hooked({ failRename: true }) });
  const failed = await failing.withWorkspace("w", w.signal, async (c) => c.replace((await c.intake(["f.txt"]))[0] as never, enc("plan\n")));
  assert.deepEqual(failed, { kind: "possibly_written", lostChange: false });
  // A writer that changes the NEW file right after the rename: the read-back is not the plan.
  const late = w.make({ fs: hooked({ afterRename: (to) => writeFileSync(to, "someone else\n") }) });
  const out = await late.withWorkspace("w", w.signal, async (c) => c.replace((await c.intake(["f.txt"]))[0] as never, enc("plan\n")));
  assert.deepEqual(out, { kind: "possibly_written", lostChange: false });
});
