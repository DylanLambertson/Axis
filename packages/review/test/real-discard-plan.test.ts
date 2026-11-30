// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `ReviewSession.discardPlan` (docs/design/discard-hunks.md section 4): the complement of a selected hunk set, proved against
// `git apply -R` of exactly those hunks over random edits, and every refusal by its closed reason. Nothing is written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReviewSession } from "../src/index.js";
import { fixture, refusal, type Fixture } from "./fixture.js";

const posix = process.platform !== "win32";
const start = (f: Fixture): Promise<ReviewSession> => ReviewSession.start(f.deps, { worktree: f.wt, against: f.head() });
const text = (b: Uint8Array): string => Buffer.from(b).toString("utf8");
const reasonOf = async (p: Promise<unknown>): Promise<unknown> => (await refusal(p)).details?.["reason"];
const ids = async (s: ReviewSession, path: string): Promise<string[]> => ((await s.hunks(path)).hunks ?? []).map((h) => h.id);

/** A small deterministic generator, so a failing case can be replayed from its seed. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x1_0000_0000;
  };
}

/** The file with only the hunks numbered in `keep` reverse-applied by git itself, from the same diff the review reads. */
function gitReverse(f: Fixture, path: string, keep: ReadonlySet<number>): string {
  const patch = f.git("diff", "--no-ext-diff", "--no-color", "--no-renames", "-U3", "--inter-hunk-context=0", "HEAD", "--", path);
  const at = patch.indexOf("\n@@");
  const header = patch.slice(0, at + 1);
  const hunks = patch.slice(at + 1).split(/^(?=@@ )/m);
  const chosen = header + hunks.filter((_, i) => keep.has(i)).join("");
  const original = readFileSync(join(f.repo, path));
  const file = join(f.root, "subset.patch");
  writeFileSync(file, chosen);
  f.git("apply", "-R", file);
  const out = readFileSync(join(f.repo, path), "utf8");
  writeFileSync(join(f.repo, path), original);
  return out;
}

test("the complement equals git apply -R of exactly the selected hunks, over random edits and random selections", async () => {
  for (let seed = 1; seed <= 8; seed++) {
    const r = rng(seed * 7919);
    const base = Array.from({ length: 80 }, (_, i) => `line ${i} ${Math.floor(r() * 1e6)}\n`);
    const f = fixture({ base: (b) => b.write("p.txt", base.join("")) });
    try {
      const edited = base.slice();
      for (let e = 0; e < 6; e++) {
        const at = 3 + Math.floor(r() * (edited.length - 6));
        const op = Math.floor(r() * 3);
        if (op === 0) edited[at] = `changed ${seed}.${e}\n`;
        else if (op === 1) edited.splice(at, 0, `inserted ${seed}.${e}\n`, `and another ${seed}.${e}\n`);
        else edited.splice(at, 1);
      }
      // An edit at the very end, sometimes without a final newline, so the no-newline marker is covered.
      if (seed % 2 === 0) edited[edited.length - 1] = `last ${seed}`;
      f.write("p.txt", edited.join(""));
      const s = await start(f);
      const all = await ids(s, "p.txt");
      assert.ok(all.length >= 2, `seed ${seed}: at least two hunks (${all.length})`);
      for (let k = 0; k < 4; k++) {
        const pick = all.map((_, i) => i).filter(() => r() < 0.5);
        const discard = pick.length === 0 ? [0] : pick;
        const plan = await s.discardPlan("p.txt", discard.map((i) => all[i] as string));
        assert.equal(plan.hunkCount, discard.length);
        assert.equal(text(plan.bytes), gitReverse(f, "p.txt", new Set(discard)), `seed ${seed}, discard ${discard.join(",")}`);
      }
      const every = await s.discardPlan("p.txt", all);
      assert.equal(text(every.bytes), base.join(""), "discarding every hunk gives the original text");
      assert.equal(s.decision("p.txt").state, "none", "no decision of the review was made");
      assert.equal(readFileSync(join(f.repo, "p.txt"), "utf8"), edited.join(""), "nothing written");
    } finally {
      f.cleanup();
    }
  }
});

test("only a modified text file with hunks and an unchanged mode: every other kind is refused by its closed reason", async () => {
  const f = fixture({ base: (b) => {
    b.write("bin.dat", Buffer.from([0, 1, 2, 10]));
    b.write("mode.sh", "echo a\n");
    b.write("both.sh", Array.from({ length: 12 }, (_, i) => `echo ${i}\n`).join(""));
    b.write("exec.sh", Array.from({ length: 12 }, (_, i) => `run ${i}\n`).join(""));
    if (posix) chmodSync(join(b.repo, "exec.sh"), 0o755);
    b.write("moved.txt", Array.from({ length: 30 }, (_, i) => `moved line ${i}\n`).join(""));
  } });
  try {
    f.write("added.txt", "new\n");
    f.write("bin.dat", Buffer.from([0, 1, 3, 10]));
    if (posix) chmodSync(join(f.repo, "mode.sh"), 0o755);
    f.write("both.sh", Array.from({ length: 12 }, (_, i) => `echo ${i === 5 ? "five" : i}\n`).join(""));
    if (posix) chmodSync(join(f.repo, "both.sh"), 0o755);
    f.write("exec.sh", Array.from({ length: 12 }, (_, i) => `run ${i === 3 ? "three" : i}\n`).join(""));
    renameSync(join(f.repo, "moved.txt"), join(f.repo, "renamed.txt"));
    const s = await start(f);
    const paths = s.files.map((x) => x.path);
    assert.equal(await reasonOf(s.discardPlan("added.txt", ["x"])), "not_hunk_discardable", "an add");
    assert.equal(await reasonOf(s.discardPlan("bin.dat", ["x"])), "not_hunk_discardable", "a binary file");
    if (posix) assert.equal(await reasonOf(s.discardPlan("mode.sh", ["x"])), "not_hunk_discardable", "a mode change");
    if (posix) {
      const both = await ids(s, "both.sh");
      assert.equal(both.length, 1, "a content change with a mode change has hunks");
      assert.equal(await reasonOf(s.discardPlan("both.sh", both)), "not_hunk_discardable", "and the mode change refuses it");
      const exec = await ids(s, "exec.sh");
      assert.equal(text((await s.discardPlan("exec.sh", exec)).bytes), Array.from({ length: 12 }, (_, i) => `run ${i}\n`).join(""), "an executable, its mode unchanged, is planned");
    }
    for (const p of paths.filter((x) => x === "moved.txt" || x === "renamed.txt")) assert.equal(await reasonOf(s.discardPlan(p, ["x"])), "not_hunk_discardable", `${p}: a rename's sides`);
    assert.equal((await refusal(s.discardPlan("nope.txt", ["x"]))).code, "E_NOT_FOUND");
  } finally {
    f.cleanup();
  }
});

test("hunk ids: each once, each of this file; a cut hunk needs its acknowledgement; a file offered whole only is no_hunks", async () => {
  const long = "x".repeat(2100); // past the cut bound (maxDisplay * 4)
  const f = fixture({ base: (b) => b.write("cut.txt", Array.from({ length: 20 }, (_, i) => `c${i}\n`).join("")) });
  try {
    f.write("a.txt", Array.from({ length: 20 }, (_, i) => (i === 1 ? "L2\n" : `l${i + 1}\n`)).join(""));
    f.write("cut.txt", Array.from({ length: 20 }, (_, i) => (i === 10 ? `${long}\n` : `c${i}\n`)).join(""));
    const s = await start(f);
    const [id] = await ids(s, "a.txt");
    assert.ok(id !== undefined);
    assert.equal((await refusal(s.discardPlan("a.txt", []))).code, "E_INVALID_ARGUMENT", "none");
    assert.equal((await refusal(s.discardPlan("a.txt", [id, id]))).code, "E_INVALID_ARGUMENT", "one twice");
    assert.equal((await refusal(s.discardPlan("a.txt", ["0".repeat(64)]))).code, "E_NOT_FOUND", "not a hunk of this file");
    const [cut] = await ids(s, "cut.txt");
    assert.ok(cut !== undefined);
    assert.equal(await reasonOf(s.discardPlan("cut.txt", [cut])), "truncated_hunk");
    assert.equal(await reasonOf(s.discardPlan("cut.txt", [cut], { acknowledged: ["other"] })), "truncated_hunk", "another id's acknowledgement");
    assert.equal(text((await s.discardPlan("cut.txt", [cut], { acknowledged: [cut] })).bytes), Array.from({ length: 20 }, (_, i) => `c${i}\n`).join(""));
  } finally {
    f.cleanup();
  }
});
test("a text file the review offers only whole (over the hunk size) is no_hunks", async () => {
  const f = fixture({ deps: { limits: { maxHunkFileBytes: 64 } } });
  try {
    f.write("a.txt", Array.from({ length: 20 }, (_, i) => (i === 1 ? "L2\n" : `l${i + 1}\n`)).join(""));
    const s = await start(f);
    assert.equal((await s.hunks("a.txt")).fileLevelReason, "too_large");
    assert.equal(await reasonOf(s.discardPlan("a.txt", ["x"])), "no_hunks");
  } finally {
    f.cleanup();
  }
});

test("a removed line that does not decode exactly is refused: the complement would not be the original bytes", async () => {
  const bad = Buffer.concat([Buffer.from(Array.from({ length: 8 }, (_, i) => `k${i}\n`).join("")), Buffer.from([0x62, 0xff, 0x0a]), Buffer.from("tail\n")]);
  const f = fixture({ base: (b) => b.write("enc.txt", bad) });
  try {
    f.write("enc.txt", Array.from({ length: 8 }, (_, i) => `k${i}\n`).join("") + "tail\n");
    const s = await start(f);
    const all = await ids(s, "enc.txt");
    assert.equal(all.length, 1, "the review offers the hunk (its new side rebuilds exactly)");
    assert.equal(await reasonOf(s.discardPlan("enc.txt", all)), "not_hunk_discardable");
  } finally {
    f.cleanup();
  }
});
