// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `ReviewSession.discardPlan` (docs/design/discard-hunks.md section 4): the complement of a selected hunk set, proved against
// `git apply -R` of exactly those hunks over random edits, and every refusal by its closed reason. Nothing is written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReviewSession } from "../src/index.js";
import { fixture, refusal, type Fixture } from "./fixture.js";
import { PASS, withFilter } from "./filters.js";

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
function gitReverse(f: Fixture, path: string, keep: ReadonlySet<number>): Buffer {
  const patch = f.git("diff", "--no-ext-diff", "--no-color", "--no-renames", "-U3", "--inter-hunk-context=0", "HEAD", "--", path);
  const at = patch.indexOf("\n@@");
  const header = patch.slice(0, at + 1);
  const hunks = patch.slice(at + 1).split(/^(?=@@ )/m);
  const chosen = header + hunks.filter((_, i) => keep.has(i)).join("");
  const original = readFileSync(join(f.repo, path));
  const file = join(f.root, "subset.patch");
  writeFileSync(file, chosen);
  f.git("apply", "-R", file);
  const out = readFileSync(join(f.repo, path));
  writeFileSync(join(f.repo, path), original);
  return out;
}

/** Words with multi-byte UTF-8 (two, three and four bytes), so a plan encoded any other way differs. */
const WORDS = ["plain", "café", "naïve", "日本語", "emoji 🙂", "tab\tthere", "ascii"];

/**
 * One random case: `lines` base lines (1 for a one-line file), LF or CRLF, non-ASCII words, six edits anywhere including
 * the first three lines, sometimes no final newline; then four random selections and "every hunk", each compared byte
 * for byte with `git apply -R`.
 */
async function propertyCase(seed: number, o: { readonly objectFormat: "sha1" | "sha256"; readonly crlf: boolean; readonly lines: number }): Promise<void> {
  const r = rng(seed * 7919);
  const eol = o.crlf ? "\r\n" : "\n";
  const word = (): string => WORDS[Math.floor(r() * WORDS.length)] as string;
  const base = Array.from({ length: o.lines }, (_, i) => `line ${i} ${word()} ${Math.floor(r() * 1e6)}${eol}`);
  const f = fixture({ objectFormat: o.objectFormat, base: (b) => b.write("p.txt", base.join("")) });
  try {
    const edited = base.slice();
    const edits = o.lines === 1 ? 1 : 6;
    for (let e = 0; e < edits; e++) {
      const at = Math.floor(r() * edited.length);
      const op = o.lines === 1 ? 0 : Math.floor(r() * 3);
      if (op === 0) edited[at] = `changed ${seed}.${e} ${word()}${eol}`;
      else if (op === 1) edited.splice(at, 0, `inserted ${seed}.${e} ${word()}${eol}`, `and another ${word()}${eol}`);
      else if (edited.length > 1) edited.splice(at, 1);
    }
    // Sometimes no final newline on the edited side, so the no-newline marker is covered.
    if (seed % 3 === 0) edited[edited.length - 1] = `last ${seed} ${word()}`;
    f.write("p.txt", edited.join(""));
    const s = await start(f);
    const all = await ids(s, "p.txt");
    assert.ok(all.length >= 1, `seed ${seed}: hunks (${(await s.hunks("p.txt")).fileLevelReason ?? ""})`);
    for (let k = 0; k < 4; k++) {
      const pick = all.map((_, i) => i).filter(() => r() < 0.5);
      const discard = pick.length === 0 ? [0] : pick;
      const plan = await s.discardPlan("p.txt", discard.map((i) => all[i] as string));
      assert.equal(plan.hunkCount, discard.length);
      assert.ok(Buffer.from(plan.bytes).equals(gitReverse(f, "p.txt", new Set(discard))), `seed ${seed} ${JSON.stringify(o)}, discard ${discard.join(",")}`);
    }
    const every = await s.discardPlan("p.txt", all);
    assert.ok(Buffer.from(every.bytes).equals(Buffer.from(base.join(""))), "discarding every hunk gives the original bytes");
    assert.equal(s.decision("p.txt").state, "none", "no decision of the review was made");
    assert.equal(readFileSync(join(f.repo, "p.txt"), "utf8"), edited.join(""), "nothing written to the work tree");
  } finally {
    f.cleanup();
  }
}

test("the complement equals git apply -R of exactly the selected hunks: random edits, LF and CRLF, non-ASCII, one-line files", async () => {
  for (let seed = 1; seed <= 24; seed++) await propertyCase(seed, { objectFormat: "sha1", crlf: seed % 2 === 0, lines: seed % 8 === 0 ? 1 : 10 + ((seed * 13) % 70) });
});

test("the same in a SHA-256 repository (the old side is hashed with the repository's own algorithm)", async () => {
  for (let seed = 101; seed <= 104; seed++) await propertyCase(seed, { objectFormat: "sha256", crlf: seed % 2 === 0, lines: seed === 104 ? 1 : 40 });
});

test("the plan leaves every decision of the review as it was, and writes nothing: no object, no index change", async () => {
  const f = fixture();
  try {
    f.write("a.txt", Array.from({ length: 20 }, (_, i) => (i === 1 ? "L2\n" : i === 17 ? "L18\n" : `l${i + 1}\n`)).join(""));
    const s = await start(f);
    const [first, second] = await ids(s, "a.txt");
    assert.ok(first !== undefined && second !== undefined);
    s.acceptHunk("a.txt", first);
    const decided = s.decision("a.txt");
    const objects = f.git("count-objects", "-v");
    const index = readFileSync(join(f.repo, ".git", "index"));
    await s.discardPlan("a.txt", [second]);
    await s.discardPlan("a.txt", [first, second]);
    assert.deepEqual(s.decision("a.txt"), decided, "an accepted hunk stays accepted");
    assert.equal(f.git("count-objects", "-v"), objects, "no object written");
    assert.ok(readFileSync(join(f.repo, ".git", "index")).equals(index), "the index is byte for byte the same");
  } finally {
    f.cleanup();
  }
});

test("a long line that is only CONTEXT of the selected hunk needs no acknowledgement", async () => {
  const long = "c".repeat(2100); // past the cut bound (maxDisplay * 4), unchanged
  const f = fixture({ base: (b) => b.write("ctx.txt", `a\n${long}\nb\nc\n`) });
  try {
    f.write("ctx.txt", `a\n${long}\nB\nc\n`);
    const s = await start(f);
    const all = await ids(s, "ctx.txt");
    assert.equal(all.length, 1);
    assert.equal(text((await s.discardPlan("ctx.txt", all)).bytes), `a\n${long}\nb\nc\n`);
  } finally {
    f.cleanup();
  }
});

test("an unusable path and a filtered file are refused by the plan as by every accept", async () => {
  const { fakeFixture } = await import("./fake.js");
  const fake = fakeFixture([["M", "ok.txt"], ["M", "../../etc/cron.d/x"]]);
  const s = await ReviewSession.start(fake.deps, { worktree: fake.wt, against: fake.against });
  assert.equal(await reasonOf(s.discardPlan("../../etc/cron.d/x", ["x"])), "unsafe_path");
  const f = fixture({ base: withFilter(PASS, PASS) });
  try {
    f.write("vault.dat", "hello there\n");
    const v = await start(f);
    assert.equal(v.file("vault.dat").kind, "filtered");
    assert.equal(await reasonOf(v.discardPlan("vault.dat", ["x"])), "filtered_path");
  } finally {
    f.cleanup();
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

test("a removed line that is not valid UTF-8: whole-only everywhere, so neither build nor a discard can write U+FFFD", async () => {
  const head = Array.from({ length: 8 }, (_, i) => `k${i}\n`).join("");
  const mid = Array.from({ length: 10 }, (_, i) => `m${i}\n`).join("");
  // Two hunks: one removes the invalid line, one changes the end. Accepting only the second would keep the old line,
  // decoded, in the reviewed tree; so the file must not be offered per hunk at all.
  const bad = Buffer.concat([Buffer.from(head), Buffer.from([0x62, 0xff, 0x0a]), Buffer.from(`${mid}end\n`)]);
  const f = fixture({ base: (b) => b.write("enc.txt", bad) });
  try {
    f.write("enc.txt", `${head}${mid}END\n`);
    const s = await start(f);
    assert.equal((await s.hunks("enc.txt")).fileLevelReason, "not_reproducible", "the old side does not round-trip");
    assert.equal((() => {
      try {
        s.acceptHunk("enc.txt", "0".repeat(64));
        return "accepted";
      } catch (e) {
        return (e as { details?: Record<string, unknown> }).details?.["reason"];
      }
    })(), "no_hunks", "no partial accept");
    assert.equal(await reasonOf(s.discardPlan("enc.txt", ["x"])), "no_hunks");
    // Accepted whole, the reviewed tree holds exactly the work tree's bytes: no replacement character anywhere.
    s.acceptFile("enc.txt");
    const built = await s.build();
    assert.equal(f.git("rev-parse", `${built.reviewedTree}:enc.txt`).trim(), f.git("hash-object", "enc.txt").trim());
  } finally {
    f.cleanup();
  }
});
