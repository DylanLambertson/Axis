// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard's observe port and its sweep of crash leftovers (DC-4e, docs/design/discard-hunks.md sections 5 and 10.1).
// Real files in a real linked worktree; Linux only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, linkSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contentDigest } from "../src/bindings/files-fs.js";
import { createObserve, MAX_SWEEP_SCAN, SWEEP_GRACE_MS, sweepTemps } from "../src/bindings/discard-fs-observe.js";
import { discardWorld, hooked, skip } from "./discard-fs-rig.js";

const T = (n: number): string => `.axis-swap-${n.toString(16).padStart(32, "0")}.tmp`;

test("observe: the digest of what a regular file holds now, read through its descriptor", { skip }, async () => {
  const w = discardWorld();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/a.txt"), "now\n");
  assert.equal(await createObserve(w.make())("w", "d/a.txt", w.signal), contentDigest(Buffer.from("now\n")));
});

test("observe is null for a link anywhere, a FIFO (without blocking), a directory, an oversize file, a missing file, a workspace not admitted", { skip }, async () => {
  const w = discardWorld({ maxFileBytes: 16 });
  mkdirSync(join(w.wt, "real"));
  writeFileSync(join(w.wt, "real/f.txt"), "f\n");
  symlinkSync("real", join(w.wt, "dl"));
  symlinkSync("real/f.txt", join(w.wt, "fl"));
  execFileSync("mkfifo", [join(w.wt, "pipe")]);
  writeFileSync(join(w.wt, "big.txt"), "x".repeat(17));
  const observe = createObserve(w.make());
  for (const p of ["dl/f.txt", "fl", "pipe", "real", "big.txt", "missing.txt"]) assert.equal(await observe("w", p, w.signal), null, p);
  assert.equal(await observe("nope", "real/f.txt", w.signal), null, "an unknown workspace");
  w.workspaces.set("w", { projectId: "p", worktreePath: w.wt, state: "REMOVING" });
  assert.equal(await observe("w", "real/f.txt", w.signal), null, "a workspace not READY is not admitted");
});

test("observe is null for a file that changed while it was read, and for an aborted call", { skip }, async () => {
  const w = discardWorld();
  writeFileSync(join(w.wt, "g.txt"), "grow\n");
  let once = false;
  const growing = w.make({ fs: hooked({ afterRead: (p) => {
    if (!once && p.endsWith("/g.txt")) {
      once = true;
      appendFileSync(p, "more\n");
    }
  } }) });
  assert.equal(await createObserve(growing)("w", "g.txt", w.signal), null);
  const ac = new AbortController();
  ac.abort();
  assert.equal(await createObserve(w.make())("w", "g.txt", ac.signal), null);
  // Aborted after the file is opened: null, and the file is never read.
  const late = new AbortController();
  let reads = 0;
  const aborting = w.make({ fs: hooked({ afterOpen: (p) => void (p.endsWith("/g.txt") && late.abort()), afterRead: (p) => void (p.endsWith("/g.txt") && reads++) }) });
  assert.equal(await createObserve(aborting)("w", "g.txt", late.signal), null);
  assert.equal(reads, 0);
});

test("the sweep removes only an old, exact-named, regular, single-link, own temporary file in the operation's own directories", { skip }, async () => {
  const w = discardWorld({ maxFileBytes: 64 });
  mkdirSync(join(w.wt, "a"));
  mkdirSync(join(w.wt, "other"));
  const old = Date.now() + 10 * SWEEP_GRACE_MS; // the injected clock is far ahead: every file is older than the grace
  const put = (rel: string, body = "x"): void => writeFileSync(join(w.wt, rel), body);
  put(`a/${T(1)}`); // removed
  put(`${T(2)}`); // removed: the root is the parent of "top.txt"
  put(`a/.axis-swap-${"c".repeat(16)}.tmp`); // removed: the 16-digit name of the legacy writer before DC-4a
  put(`a/.axis-swap-${"c".repeat(20)}.tmp`); // kept: neither length
  put(`other/${T(3)}`); // kept: not a directory of the operation's paths
  put(`a/${T(4)}`.replace(".tmp", ".tmpx")); // kept: not the exact name
  put(`a/.axis-swap-XYZ.tmp`); // kept: not the exact name
  put(`a/${T(5)}`, "y".repeat(65)); // kept: over the bound
  put(`a/${T(6)}`);
  linkSync(join(w.wt, `a/${T(6)}`), join(w.wt, "a/second")); // kept: two links
  symlinkSync("../top.txt", join(w.wt, `a/${T(7)}`)); // kept: a link
  mkdirSync(join(w.wt, `a/${T(8)}`)); // kept: a directory
  const swept = await sweepTemps(w.make({ now: () => old }), "w", ["a/f.txt", "a/g.txt", "top.txt"], w.signal);
  assert.equal(swept, 3);
  assert.deepEqual(readdirSync(join(w.wt, "a")).filter((n) => n.startsWith(".axis-swap-")).sort(), [T(4).replace(".tmp", ".tmpx"), ".axis-swap-XYZ.tmp", `.axis-swap-${"c".repeat(20)}.tmp`, T(5), T(6), T(7), T(8)].sort());
  assert.deepEqual(readdirSync(join(w.wt, "other")), [T(3)]);
  // A young temporary file is left alone, whatever wrote it; another owner's is never removed.
  put(`a/${T(9)}`);
  const now = Date.now();
  utimesSync(join(w.wt, `a/${T(9)}`), new Date(now - 1_000), new Date(now - 1_000));
  assert.equal(await sweepTemps(w.make({ now: () => now }), "w", ["a/f.txt"], w.signal), 0, "younger than the grace");
  assert.equal(await sweepTemps(w.make({ now: () => old, ids: () => ({ uid: (process.geteuid?.() ?? 0) + 1, gid: 0 }) }), "w", ["a/f.txt"], w.signal), 0, "not the daemon's");
  assert.equal(await sweepTemps(w.make({ now: () => old }), "w", ["a/f.txt"], w.signal), 1);
});

test("the sweep examines a bounded number of entries per directory, and never follows a linked directory", { skip }, async () => {
  const w = discardWorld();
  mkdirSync(join(w.wt, "real"));
  writeFileSync(join(w.wt, `real/${T(1)}`), "x");
  symlinkSync("real", join(w.wt, "dl"));
  const old = Date.now() + 10 * SWEEP_GRACE_MS;
  assert.equal(await sweepTemps(w.make({ now: () => old }), "w", ["dl/f.txt"], w.signal), 0, "the directory is reached through a link");
  // An endless directory: the enumeration stops after MAX_SWEEP_SCAN names.
  let given = 0;
  const base = hooked({});
  const endless = {
    ...base,
    async openDir(p: string) {
      const dir = await (base.openDir as NonNullable<typeof base.openDir>)(p);
      return {
        ...dir,
        stat: () => dir.stat(),
        fdPath: () => dir.fdPath(),
        childBase: () => dir.childBase(),
        lstatChild: (raw: Buffer) => dir.lstatChild(raw),
        close: () => dir.close(),
        async *names() {
          // Far more than the bound, but finite: a sweep without the bound fails this test instead of hanging.
          while (given < 4 * MAX_SWEEP_SCAN) {
            given++;
            yield { raw: Buffer.from(`n${given}`) };
          }
        },
      };
    },
  };
  assert.equal(await sweepTemps(w.make({ now: () => old, fs: endless }), "w", ["real/f.txt"], w.signal), 0);
  assert.ok(given <= MAX_SWEEP_SCAN + 1, `examined ${given}`);
});
