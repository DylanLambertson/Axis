// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard file system's guards one by one (DC-4e, docs/design/discard-file-system.md): bounded memory, the mount of
// the sweep, the non-blocking open, the identity rechecks, the read-once intake, the owner check at the rename through the
// handles, the read-back, and each limit of the sweep. Real files in a real linked worktree; Linux only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, constants, mkdirSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DiscardFsRefusal, type DiscardFs } from "../src/bindings/discard-fs.js";
import { contentDigest } from "../src/bindings/files-fs.js";
import { MAX_SWEEP_PARENTS, SWEEP_GRACE_MS } from "../src/bindings/discard-fs-observe.js";
import { discardWorld, hooked, skip } from "./discard-fs-rig.js";

const enc = (s: string): Uint8Array => Buffer.from(s);
const T = (n: number): string => `.axis-swap-${n.toString(16).padStart(32, "0")}.tmp`;
const OLD = Date.now() + 10 * SWEEP_GRACE_MS;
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
const write = (d: DiscardFs, signal: AbortSignal, path: string, data: string) => d.withWorkspace("w", signal, async (c) => c.replace((await c.intake([path]))[0] as never, enc(data)));

test("intake keeps each file's bytes at their own length: 200 tiny files hold bytes in proportion to their content", { skip }, async () => {
  const w = discardWorld();
  const paths = Array.from({ length: 200 }, (_, i) => `t${i}.txt`);
  for (const p of paths) writeFileSync(join(w.wt, p), "x\n");
  const files = await intake(w.make(), w.signal, paths);
  assert.equal(files.length, 200);
  for (const f of files) assert.equal(f.bytes.buffer.byteLength, f.bytes.length, `${f.path}: a buffer of its own length`);
  assert.equal(files.reduce((n, f) => n + f.bytes.buffer.byteLength, 0), 400);
  // What intake itself keeps (its private copies, not the ones `bytes` lends): measured while all 200 are held.
  const before = process.memoryUsage().arrayBuffers;
  const held = await intake(w.make(), w.signal, paths);
  const grown = process.memoryUsage().arrayBuffers - before;
  assert.equal(held.length, 200);
  assert.ok(grown < 32 * 1024 * 1024, `200 tiny files hold ${grown} bytes of buffers`);
});

test("intake: a file changed while it is read is changed; a cancel between files stops; the git directory and a lexical refusal are unsafe_path", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "a.txt"), "a\n");
  writeFileSync(join(w.wt, "b.txt"), "b\n");
  let once = false;
  const racing = w.make({ fs: hooked({ afterRead: (p) => {
    if (!once && p.endsWith("/a.txt")) {
      once = true;
      writeFileSync(join(w.wt, "a.txt"), "A changed\n");
    }
  } }) });
  assert.equal(await why(intake(racing, w.signal, ["a.txt"])), "changed");
  const ac = new AbortController();
  let readB = 0;
  const aborting = w.make({ fs: hooked({ afterRead: (p) => void (p.endsWith("/a.txt") ? ac.abort() : p.endsWith("/b.txt") && readB++) }) });
  assert.equal(await why(intake(aborting, ac.signal, ["a.txt", "b.txt"])), "unavailable");
  assert.equal(readB, 0, "the second file is never read once cancelled");
  // The digest is of the bytes kept: a change that only a second read would see never reaches it.
  writeFileSync(join(w.wt, "d.txt"), "d\n");
  const reread = w.make({ fs: hooked({ beforeRead: (p, before) => void (p.endsWith("/d.txt") && before === 1 && writeFileSync(join(w.wt, "d.txt"), "D?\n")) }) });
  const [d] = await intake(reread, w.signal, ["d.txt"]);
  assert.equal(d?.digest, contentDigest(d?.bytes as Uint8Array));
  assert.equal(await why(intake(w.make(), w.signal, [".git"])), "unsafe_path");
  assert.equal(await why(intake(w.make(), w.signal, ["../outside.txt"])), "unsafe_path");
});

test("the worktree's identity is rechecked after intake and before each write: a root swapped in between refuses, nothing written", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "a.txt"), "a\n");
  const away = `${w.wt}.away`;
  const swap = (): void => {
    renameSync(w.wt, away);
    mkdirSync(w.wt);
  };
  const back = (): void => {
    rmSync(w.wt, { recursive: true, force: true });
    renameSync(away, w.wt);
  };
  // After intake read the files: intake itself refuses.
  let swapped = false;
  const duringIntake = w.make({ fs: hooked({ afterRead: (p) => void (p.endsWith("/a.txt") && !swapped && ((swapped = true), swap())) }) });
  try {
    assert.equal(await why(intake(duringIntake, w.signal, ["a.txt"])), "unavailable");
  } finally {
    back();
  }
  // Between intake and the write: the write is not placed.
  const d = w.make();
  const out = await d.withWorkspace("w", w.signal, async (c) => {
    const [f] = await c.intake(["a.txt"]);
    swap();
    try {
      return await c.replace(f as never, enc("plan\n"));
    } finally {
      back();
    }
  });
  assert.equal(out.kind, "not_placed");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "a\n");
  // The worktree repointed at another git directory between intake and the write: the recheck refuses, which the
  // broker's own root check would not (the root itself is unchanged).
  const dotGit = join(w.wt, ".git");
  const pointer = readFileSync(dotGit, "utf8");
  const repointed = await d.withWorkspace("w", w.signal, async (c) => {
    const [f] = await c.intake(["a.txt"]);
    writeFileSync(dotGit, "gitdir: /nowhere/worktrees/ws1\n");
    try {
      return await c.replace(f as never, enc("plan\n"));
    } finally {
      writeFileSync(dotGit, pointer);
    }
  });
  assert.equal(repointed.kind, "not_placed");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "a\n");
});

test("the rename's last check uses the handles' fstat: a group change no lstat saw refuses; the temporary file's owner is compared", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "o.txt"), "o\n");
  let afterIntake = false;
  const d = w.make({ fs: hooked({ fstatGidOffset: { match: (p) => afterIntake && p.endsWith("/o.txt"), offset: 1 } }) });
  const out = await d.withWorkspace("w", w.signal, async (c) => {
    const [f] = await c.intake(["o.txt"]);
    afterIntake = true;
    return c.replace(f as never, enc("p\n"));
  });
  assert.deepEqual(out, { kind: "not_placed", tempLeft: false });
  assert.equal(readFileSync(join(w.wt, "o.txt"), "utf8"), "o\n");
  // The temporary file's ACTUAL group differs from the replaced file's, though the prediction would accept it.
  const tempOff = w.make({ fs: hooked({ fstatGidOffset: { match: (p) => /\.axis-swap-[0-9a-f]{32}\.tmp$/.test(p), offset: 1 } }) });
  assert.deepEqual(await write(tempOff, w.signal, "o.txt", "p\n"), { kind: "not_placed", tempLeft: false });
  assert.equal(readFileSync(join(w.wt, "o.txt"), "utf8"), "o\n");
});

test("a failed directory sync after an in-place change in the window is possibly written WITH the lost change", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "r.txt"), "base\n");
  let held = -1;
  const d = w.make({ fs: hooked({
    beforeRename: (to) => void (held = openSync(to, "r+")),
    afterRename: () => {
      writeSync(held, "changed in place\n", 0);
      closeSync(held);
    },
    failDirSync: true,
  }) });
  assert.deepEqual(await write(d, w.signal, "r.txt", "plan\n"), { kind: "possibly_written", lostChange: true });
});

test("the read-back never follows a link: a name turned into a link right after the rename is possibly written", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "l.txt"), "l\n");
  const d = w.make({ fs: hooked({ afterRename: () => {
    renameSync(join(w.wt, "l.txt"), join(w.wt, "moved.txt"));
    symlinkSync("moved.txt", join(w.wt, "l.txt"));
  } }) });
  assert.deepEqual(await write(d, w.signal, "l.txt", "plan\n"), { kind: "possibly_written", lostChange: false });
});

test("observe never blocks on a FIFO swapped in between the lookup and the open, and never reads an oversize file or a rewrite", { skip }, async () => {
  const w = discardWorld({ maxFileBytes: 16 });
  writeFileSync(join(w.wt, "f.txt"), "f\n");
  const swapToFifo = hooked({ beforeOpen: (p, mode) => {
    if (mode === "read" && p.endsWith("/f.txt")) {
      rmSync(join(w.wt, "f.txt"));
      execFileSync("mkfifo", [join(w.wt, "f.txt")]);
    }
  } });
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<string>((r) => (timer = setTimeout(() => r("hung"), 5_000)));
  const got = await Promise.race([w.make({ fs: swapToFifo }).observe("w", "f.txt", w.signal), guard]);
  clearTimeout(timer);
  if (got === "hung") {
    // Release the open that blocked (a writer end, itself non-blocking), so the process can end and report the failure.
    try {
      closeSync(openSync(join(w.wt, "f.txt"), constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      // nothing waits on it
    }
  }
  assert.equal(got, null, "answered at once, not hung");
  writeFileSync(join(w.wt, "big.txt"), "x".repeat(17));
  let reads = 0;
  const counting = w.make({ fs: hooked({ afterRead: (p) => void (p.endsWith("/big.txt") && reads++) }) });
  assert.equal(await counting.observe("w", "big.txt", w.signal), null);
  assert.equal(reads, 0, "refused by its size, never read");
  writeFileSync(join(w.wt, "s.txt"), "same\n");
  let rewritten = false;
  const rewriting = w.make({ fs: hooked({ afterRead: (p) => {
    if (!rewritten && p.endsWith("/s.txt")) {
      rewritten = true;
      writeFileSync(join(w.wt, "s.txt"), "SAME\n"); // the same size, new bytes, a new time
    }
  } }) });
  assert.equal(await rewriting.observe("w", "s.txt", w.signal), null);
});

test("the sweep: an exact name only, the first 200 parents only, the root's own mount only, and it stops when cancelled", { skip }, async () => {
  const w = discardWorld();
  mkdirSync(join(w.wt, "a"));
  writeFileSync(join(w.wt, `a/x${T(1)}`), "x"); // a prefixed near-miss: never the pattern
  assert.equal(await w.make({ now: () => OLD }).sweepTemps("w", ["a/f.txt"], w.signal), 0);
  // 201 parents: a leftover in the first is removed, one in the 201st is not visited.
  const dirs = Array.from({ length: MAX_SWEEP_PARENTS + 1 }, (_, i) => `p${i}`);
  for (const d of dirs) mkdirSync(join(w.wt, d));
  writeFileSync(join(w.wt, `p0/${T(2)}`), "x");
  writeFileSync(join(w.wt, `p${MAX_SWEEP_PARENTS}/${T(3)}`), "x");
  assert.equal(await w.make({ now: () => OLD }).sweepTemps("w", dirs.map((d) => `${d}/f.txt`), w.signal), 1);
  assert.deepEqual(readFileSync(join(w.wt, `p${MAX_SWEEP_PARENTS}/${T(3)}`), "utf8"), "x", "past the cap: kept");
  // Another mount id than the root's (a bind mount of the same file system): skipped.
  writeFileSync(join(w.wt, `a/${T(4)}`), "x");
  let first = true;
  const otherMount = w.make({ now: () => OLD, mountId: async () => (first ? ((first = false), "1") : "2") });
  assert.equal(await otherMount.sweepTemps("w", ["a/f.txt"], w.signal), 0, "a directory on another mount is never swept");
  // Cancelled while in the first directory: checked before each entry, so nothing more is removed, there or after.
  mkdirSync(join(w.wt, "b"));
  writeFileSync(join(w.wt, `a/${T(4)}`), "x");
  writeFileSync(join(w.wt, `b/${T(5)}`), "x");
  const ac = new AbortController();
  const cancelling = w.make({ now: () => OLD, fs: hooked({ afterOpenDir: (p) => void (p.includes("/a") && ac.abort()) }) });
  assert.equal(await cancelling.sweepTemps("w", ["a/f.txt", "b/f.txt"], ac.signal), 0);
  assert.equal(readFileSync(join(w.wt, `a/${T(4)}`), "utf8"), "x", "the next entry is not removed");
  assert.equal(readFileSync(join(w.wt, `b/${T(5)}`), "utf8"), "x", "the next directory is not visited");
});

test("replace takes only a file this call's intake returned, frozen; a forged or copied one is refused and nothing written", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "a.txt"), "a\n");
  writeFileSync(join(w.wt, "never.txt"), "never read\n");
  const d = w.make();
  await d.withWorkspace("w", w.signal, async (c) => {
    const [f] = await c.intake(["a.txt"]);
    assert.ok(f !== undefined && Object.isFrozen(f));
    const forged = { path: "never.txt", bytes: enc("never read\n"), digest: contentDigest(enc("never read\n")), id: f.id };
    assert.equal(await why(c.replace(forged, enc("plan\n"))), "unavailable", "a file intake never produced");
    assert.equal(await why(c.replace({ ...f }, enc("plan\n"))), "unavailable", "a copy of one it did");
  });
  assert.equal(readFileSync(join(w.wt, "never.txt"), "utf8"), "never read\n");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "a\n");
});

test("withWorkspace waits for the calls its callback started, and refuses new ones once the callback returned", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "a.txt"), "a\n");
  const d = w.make();
  let late: Promise<unknown> | undefined;
  let kept: { intake: (p: readonly string[]) => Promise<unknown> } | undefined;
  let raced: Promise<string> | undefined;
  await d.withWorkspace("w", w.signal, async (c) => {
    const [f] = await c.intake(["a.txt"]);
    late = c.replace(f as never, enc("plan\n")); // not awaited by the callback
    kept = c;
    // Started after the callback returned, while the call still waits for that write: refused, not run.
    raced = (late as Promise<unknown>).then(() => why(c.intake(["a.txt"])));
  });
  assert.equal(await raced, "unavailable", "a call started after the callback returned, before the handles were settled");
  // By the time withWorkspace resolved, the write it started has finished: nothing lands after it.
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "plan\n");
  assert.deepEqual(await late, { kind: "written", lostChange: false });
  assert.equal(await why((kept as NonNullable<typeof kept>).intake(["a.txt"])), "unavailable", "a call after the callback returned");
});

test("the mount id: the kernel's reader distinguishes two mounts, garbage reads as none, and no root id means nothing swept", { skip }, async () => {
  const { parseMountId, readMountId } = await import("../src/bindings/discard-fs.js");
  const { openSync: open, closeSync: close } = await import("node:fs");
  const w = discardWorld();
  const a = open(w.wt, "r");
  const p = open("/proc/self", "r");
  try {
    const [wt, proc] = [await readMountId(a), await readMountId(p)];
    assert.match(String(wt), /^\d+$/);
    assert.match(String(proc), /^\d+$/);
    assert.notEqual(wt, proc, "procfs is a mount of its own");
  } finally {
    close(a);
    close(p);
  }
  assert.equal(parseMountId("pos: 0\nflags: 02\n"), undefined);
  assert.equal(parseMountId("mnt_id: x1\n"), undefined);
  assert.equal(parseMountId("pos:\t0\nmnt_id:\t42\n"), "42");
  assert.equal(await readMountId(2 ** 30), undefined, "no such descriptor");
  mkdirSync(join(w.wt, "a"));
  writeFileSync(join(w.wt, `a/${T(9)}`), "x");
  assert.equal(await w.make({ now: () => OLD, mountId: async () => undefined }).sweepTemps("w", ["a/f.txt"], w.signal), 0, "fail closed: no root mount id, nothing swept");
  const other = (path: string, id: string): string => (path.endsWith("/a") ? `999${id}` : id);
  const otherDevice = w.make({ now: () => OLD, fs: hooked({ dirId: other, lstatId: other }) });
  assert.equal(await otherDevice.sweepTemps("w", ["a/f.txt"], w.signal), 0, "a directory on another device is skipped");
  assert.equal(await w.make({ now: () => OLD }).sweepTemps("w", ["a/f.txt"], w.signal), 1, "the same directory on the root's own mount is swept");
});

test("a replace started after the callback returned is refused; the sweep counts what it removed, not what it tried", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "a.txt"), "a\n");
  const d = w.make();
  let raced: Promise<string> | undefined;
  await d.withWorkspace("w", w.signal, async (c) => {
    const [f] = await c.intake(["a.txt"]);
    const late = c.replace(f as never, enc("plan\n")); // not awaited
    raced = late.then(() => why(c.replace(f as never, enc("again\n"))));
  });
  assert.equal(await raced, "unavailable");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "plan\n", "only the first write");
  mkdirSync(join(w.wt, "s"));
  writeFileSync(join(w.wt, `s/${T(7)}`), "x");
  assert.equal(await w.make({ now: () => OLD, fs: hooked({ failTempRemoval: true }) }).sweepTemps("w", ["s/f.txt"], w.signal), 0, "a failing removal is not counted");
});

test("intake hands the caller the sizes before any byte is read, refuses a size that changed by the read, and lends only copies", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "a.txt"), "aaaa\n");
  writeFileSync(join(w.wt, "b.txt"), "bb\n");
  let reads = 0;
  const d = w.make({ fs: hooked({ afterRead: (p) => void ((p.endsWith("/a.txt") || p.endsWith("/b.txt")) && reads++) }) });
  let total = -1;
  const refused = await why(d.withWorkspace("w", w.signal, (c) => c.intake(["a.txt", "b.txt"], (n) => {
    total = n;
    throw new DiscardFsRefusal("too_large");
  })));
  assert.deepEqual([refused, total, reads], ["too_large", 8, 0], "the sum of the sizes, and nothing read");
  // A link put in place of the file between the lookup and its read: the read refuses it.
  writeFileSync(join(w.wt, "same.txt"), "aaaa\n");
  const { rmSync: rm, symlinkSync: link } = await import("node:fs");
  assert.equal(await why(w.make().withWorkspace("w", w.signal, (c) => c.intake(["a.txt"], () => {
    rm(join(w.wt, "a.txt"));
    link("same.txt", join(w.wt, "a.txt"));
  }))), "symlink");
  rm(join(w.wt, "a.txt"));
  writeFileSync(join(w.wt, "a.txt"), "aaaa\n");
  // The file grows between the lookup and its read: changed.
  assert.equal(await why(w.make().withWorkspace("w", w.signal, (c) => c.intake(["a.txt"], () => writeFileSync(join(w.wt, "a.txt"), "aaaa-grown\n")))), "changed");
  writeFileSync(join(w.wt, "a.txt"), "aaaa\n");
  const [f] = await w.make().withWorkspace("w", w.signal, (c) => c.intake(["a.txt"]));
  assert.ok(f !== undefined);
  f.bytes[0] = 0x7a; // changing a copy
  assert.equal(Buffer.from(f.bytes).toString(), "aaaa\n", "the bytes the backup and the digest keep cannot be changed through the object");
});

test("the sweep's grace is an integer from 0 to 60 s; a file grown past the bound between its lookup and its read is changed", { skip }, async () => {
  const w = discardWorld();
  const d = w.make({ now: () => OLD });
  for (const bad of [-1, SWEEP_GRACE_MS + 1, 1.5, Number.NaN]) await assert.rejects(d.sweepTemps("w", ["f.txt"], w.signal, { graceMs: bad }), TypeError, String(bad));
  for (const ok of [0, SWEEP_GRACE_MS]) assert.equal(await d.sweepTemps("w", ["f.txt"], w.signal, { graceMs: ok }), 0, String(ok));
  // The sweep counts what it could not remove, separately.
  writeFileSync(join(w.wt, T(7)), "x");
  let left = -1;
  assert.equal(await w.make({ now: () => OLD, fs: hooked({ failTempRemoval: true }) }).sweepTemps("w", ["f.txt"], w.signal, { report: (n) => void (left = n) }), 0);
  assert.equal(left, 1);
  // Grown past the per-file bound after the lookup: the reservation's size no longer holds, so `changed`.
  writeFileSync(join(w.wt, "g.txt"), "small\n");
  const growing = w.make({ fs: hooked({ beforeRead: (p) => void (p.endsWith("/g.txt") && writeFileSync(join(w.wt, "g.txt"), Buffer.alloc(2 * 1024 * 1024, 0x61))) }) });
  assert.equal(await why(intake(growing, w.signal, ["g.txt"])), "changed");
});
