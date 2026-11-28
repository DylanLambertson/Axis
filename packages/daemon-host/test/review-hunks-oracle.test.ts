// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-2 property test, seeded (review 1): for random files and random hunk selections, through the composed daemon, the built
// blob is HEAD with exactly the selected hunks applied, by an oracle independent of the core: git's own patch of the file,
// split at its hunk headers, and only the selected hunks applied with `git apply --cached` to a scratch index. Each case also
// checks that git agrees on the hunk count and headers, that only that path differs from HEAD's tree, `fsck --strict`, and
// that the worktree and the index are untouched. Three seeds of 10 files each: about 140 s at a load of 60 (a 600 s timeout per seed).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gitUnavailable, reviewRig, sha256 } from "./review-rig.js";

const SKIP = gitUnavailable();
const SEEDS = [1, 7, 42];
const ITER = 10;
const ALPHA = ["a", "b", "c", "a", "a", "x\ty", "", "  ", "\u00e9", "a\r", "dup", "dup"];

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;

function makeLines(r: () => number, n: number, eol: "lf" | "crlf" | "mixed"): string[] {
  return Array.from({ length: n }, () => pick(r, ALPHA) + (eol === "crlf" ? "\r\n" : eol === "mixed" ? (r() < 0.5 ? "\r\n" : "\n") : "\n"));
}
function mutate(r: () => number, lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const p = r();
    if (p < 0.03) continue;
    if (p < 0.06) {
      out.push(`new${Math.floor(r() * 3)}\n`);
      continue;
    }
    out.push(l);
    if (p > 0.97) out.push(r() < 0.5 ? "ins\n" : "dup\n");
  }
  if (r() < 0.2) out.unshift("top\n");
  if (r() < 0.2) out.push("tail\n");
  return out;
}
const dropFinalEol = (s: string): string => s.replace(/\r?\n$/, "");
type Hunk = { id: string; header: string; truncated: boolean };

for (const seed of SEEDS) {
  test(`a built blob is HEAD plus exactly the selected hunks, by git apply --cached of only those (seed ${seed})`, { skip: SKIP ?? false, timeout: 600_000 }, async (t) => {
    const r = await reviewRig();
    t.after(() => r.cleanup());
    const user = await r.connect();
    const rand = rng(seed);
    let checked = 0;
    let partial = 0;
    for (let it = 0; it < ITER; it++) {
      let base = makeLines(rand, 30 + Math.floor(rand() * 90), pick(rand, ["lf", "crlf", "mixed"] as const)).join("");
      if (rand() < 0.25) base = dropFinalEol(base);
      if (rand() < 0.1) base += "\r";
      let next = mutate(rand, base.split(/(?<=\n)/)).join("");
      if (rand() < 0.25) next = dropFinalEol(next);
      else if (rand() < 0.1 && !next.endsWith("\n")) next += "\n";
      const path = `f${it}.txt`;
      r.write(path, base);
      r.git("add", "-A");
      r.git("commit", "-q", "-m", `base ${it}`);
      r.write(path, next);
      const head = r.git("rev-parse", "HEAD").trim();
      const statusBefore = r.git("status", "--porcelain");
      const indexBefore = r.git("ls-files", "-s", "--debug");
      const h = await user.call("hunks", { workspaceId: r.workspaceId, fileId: await sha256(path) });
      const restore = (): void => r.write(path, base);
      if (base === next) {
        assert.equal(h.ok, false);
        restore();
        continue;
      }
      assert.equal(h.ok, true, JSON.stringify(h.error));
      const res = h.result as { fileId: string; versionId: string; hunks?: Hunk[]; fileLevelReason?: string };
      if (res.hunks === undefined) {
        restore();
        continue;
      }
      const hunks = res.hunks;
      const oldOid = r.git("rev-parse", `HEAD:${path}`).trim();
      const newOid = r.git("hash-object", "--no-filters", path).trim();
      const patch = r.git("-c", "diff.context=3", "diff", "--no-color", "--no-ext-diff", "--text", "--inter-hunk-context=0", "-U3", oldOid, newOid);
      const parts = patch.split(/^(?=@@ )/m);
      const preamble = parts.shift() as string;
      assert.equal(parts.length, hunks.length, `seed ${seed} it ${it}: hunk count agrees with git`);
      parts.forEach((p, i) => {
        const header = (p.split("\n")[0] as string).replace(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*$/, (_m, a: string, b: string | undefined, c: string, d: string | undefined) => `@@ -${a},${b ?? 1} +${c},${d ?? 1} @@`);
        assert.equal(hunks[i]?.header, header, `seed ${seed} it ${it}: header ${i}`);
      });
      let chosen = hunks.map((_h, i) => i).filter(() => rand() < 0.5);
      if (chosen.length === 0) chosen = [Math.floor(rand() * hunks.length)];
      if (rand() < 0.15) chosen = hunks.map((_h, i) => i);
      const ids = chosen.map((i) => (hunks[i] as Hunk).id);
      const acked = chosen.filter((i) => (hunks[i] as Hunk).truncated).map((i) => (hunks[i] as Hunk).id);
      const b = await user.call("build", { workspaceId: r.workspaceId, head, selection: [{ fileId: res.fileId, versionId: res.versionId, hunkIds: ids, ...(acked.length > 0 ? { acknowledgedHunkIds: acked } : {}) }] });
      assert.equal(b.ok, true, JSON.stringify(b.error));
      const tree = (b.result as { treeHash: string }).treeHash;
      const all = chosen.length === hunks.length;
      if (!all) partial++;
      // The oracle: the selected hunks' own patch text, applied to HEAD in a scratch index.
      const idx = join(r.root, `oracle-${seed}-${it}.idx`);
      const file = join(r.root, `oracle-${seed}-${it}.patch`);
      const head2 = preamble.replace(/^diff --git .*$/m, `diff --git a/${path} b/${path}`).replace(/^--- .*$/m, `--- a/${path}`).replace(/^\+\+\+ .*$/m, `+++ b/${path}`).replace(/^index .*$/m, "");
      writeFileSync(file, head2.replace(/\n\n/, "\n") + chosen.map((i) => parts[i]).join(""));
      const env = { ...r.genv, GIT_INDEX_FILE: idx };
      execFileSync("git", ["read-tree", "HEAD"], { cwd: r.repo, env });
      execFileSync("git", ["apply", "--cached", "--whitespace=nowarn", file], { cwd: r.repo, env, stdio: ["ignore", "pipe", "pipe"] });
      const expected = execFileSync("git", ["cat-file", "blob", execFileSync("git", ["rev-parse", `:${path}`], { cwd: r.repo, env, encoding: "utf8" }).trim()], { cwd: r.repo, env: r.genv });
      rmSync(idx, { force: true });
      const got = execFileSync("git", ["cat-file", "blob", `${tree}:${path}`], { cwd: r.repo, env: r.genv });
      assert.ok(got.equals(expected), `seed ${seed} it ${it}: the blob equals the oracle`);
      if (all) assert.ok(got.equals(Buffer.from(next, "utf8")), `seed ${seed} it ${it}: every hunk is the new file`);
      assert.equal(r.git("diff-tree", "-r", "--name-only", "HEAD", tree).trim(), path);
      r.git("fsck", "--strict", "--no-dangling");
      assert.equal(r.git("status", "--porcelain"), statusBefore, "the worktree and the index status are unchanged");
      assert.equal(r.git("ls-files", "-s", "--debug"), indexBefore, "the index entries are unchanged");
      checked++;
      restore();
    }
    assert.ok(checked >= ITER / 3, `seed ${seed}: ${checked} cases checked`);
    assert.ok(partial > 0 || checked < 3, `seed ${seed}: some selections were partial`);
  });
}
