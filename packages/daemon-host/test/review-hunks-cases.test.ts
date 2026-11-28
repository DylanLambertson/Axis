// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-2, the merged note's section 8 cases (review 1, m1), through the composed daemon with real git: every whole-file kind,
// the cut bound, renames and modes, identical hunks, hostile names, the real policy for plugins and the web, the audit order.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { InMemoryTrustRegistry, RULES, RuleTablePolicy } from "../src/index.js";
import { gitUnavailable, reviewRig, sha256, type Client, type Msg, type ReviewRig, type RigOptions } from "./review-rig.js";

const SKIP = gitUnavailable();
const posix = process.platform !== "win32";
const CTX = Array.from({ length: 12 }, (_, i) => `c${i}\n`).join("");

async function setup(t: TestContext, files: Record<string, string>, options: RigOptions = {}): Promise<{ r: ReviewRig; user: Client }> {
  const r = await reviewRig(options);
  t.after(() => r.cleanup());
  for (const [p, c] of Object.entries(files)) r.write(p, c);
  r.git("add", "-A");
  r.git("commit", "-q", "-m", "base");
  return { r, user: await r.connect() };
}
type HunksReply = { head: string; fileId: string; versionId: string; hunks?: Array<{ id: string; truncated: boolean; lines: unknown[] }>; fileLevelReason?: string };
const hunks = async (c: Client, r: ReviewRig, p: string): Promise<Msg> => c.call("hunks", { workspaceId: r.workspaceId, fileId: await sha256(p) });
const build = (c: Client, r: ReviewRig, head: string, selection: unknown[]): Promise<Msg> => c.call("build", { workspaceId: r.workspaceId, head, selection });
const ok = (m: Msg): Record<string, unknown> => {
  assert.equal(m.ok, true, JSON.stringify(m.error));
  return m.result as Record<string, unknown>;
};
const reason = (m: Msg): unknown => m.error?.details?.["reason"];
const changed = (r: ReviewRig, tree: string): string => r.git("diff-tree", "-r", "--name-status", "--no-renames", "HEAD", tree).trim().replace(/\s+/g, " ");

test("every whole-file kind is a closed reason, refuses hunk ids, and builds exactly its one change whole", { skip: SKIP ?? false }, async (t) => {
  const { r, user } = await setup(t, { "del.txt": "d\n", "inv.txt": `${CTX}ok\n`, "tc.txt": "t\n" });
  rmSync(join(r.repo, "del.txt"));
  r.write("empty.txt", "");
  r.write("inv.txt", Buffer.concat([Buffer.from(CTX), Buffer.from([0xff, 0xfe, 0x0a])]));
  r.write("ita.txt", "ita\n");
  r.git("add", "-N", "ita.txt");
  r.write("untracked.txt", "u\n");
  const cases: Array<[string, string, string]> = [
    ["del.txt", "deleted", "D del.txt"],
    ["empty.txt", "added", "A empty.txt"],
    ["inv.txt", "not_reproducible", "M inv.txt"],
    ["ita.txt", "added", "A ita.txt"],
    ["untracked.txt", "added", "A untracked.txt"],
  ];
  if (posix) {
    rmSync(join(r.repo, "tc.txt"));
    symlinkSync("keep.txt", join(r.repo, "tc.txt"));
    symlinkSync("keep.txt", join(r.repo, "sl"));
    cases.push(["tc.txt", "type_change", "T tc.txt"], ["sl", "added", "A sl"]);
  }
  for (const [p, why, delta] of cases) {
    const h = ok(await hunks(user, r, p)) as HunksReply;
    assert.equal(h.fileLevelReason, why, p);
    assert.equal(h.hunks, undefined, p);
    assert.equal(reason(await build(user, r, h.head, [{ fileId: h.fileId, versionId: h.versionId, hunkIds: ["0:0123456789abcdef"] }])), "no_hunks", p);
    const w = ok(await build(user, r, h.head, [{ fileId: h.fileId, versionId: h.versionId, whole: true }]));
    assert.equal(changed(r, w["treeHash"] as string), delta, p);
  }
  r.git("fsck", "--strict", "--no-dangling");
});

test("a gitlink is a whole-file decision (submodule) and builds only its entry, without entering it", { skip: SKIP ?? false }, async (t) => {
  const { r, user } = await setup(t, { "g.txt": "g\n" });
  const sub = join(r.repo, "sub");
  const g = (...a: string[]): string => execFileSync("git", a, { cwd: sub, env: r.genv, encoding: "utf8" });
  execFileSync("git", ["init", "-q", sub], { env: r.genv });
  g("config", "commit.gpgsign", "false");
  g("commit", "-q", "--allow-empty", "-m", "one");
  const one = g("rev-parse", "HEAD").trim();
  r.git("update-index", "--add", "--cacheinfo", `160000,${one},sub`);
  r.git("commit", "-q", "-m", "gitlink");
  g("commit", "-q", "--allow-empty", "-m", "two");
  const two = g("rev-parse", "HEAD").trim();
  const h = ok(await hunks(user, r, "sub")) as HunksReply;
  assert.equal(h.fileLevelReason, "submodule");
  assert.equal(reason(await build(user, r, h.head, [{ fileId: h.fileId, versionId: h.versionId, hunkIds: ["0:0123456789abcdef"] }])), "no_hunks");
  const w = ok(await build(user, r, h.head, [{ fileId: h.fileId, versionId: h.versionId, whole: true }]));
  assert.equal(r.git("ls-tree", w["treeHash"] as string, "sub").split(/\s+/).slice(0, 3).join(" "), `160000 commit ${two}`);
});

test("a large file: over the hunk size it is too_large (whole only); over the snapshot size it is not in the round", { skip: SKIP ?? false }, async (t) => {
  // The same code paths as the 50 MiB snapshot cap and the 1 MiB hunk cap, at lowered limits so the test stays cheap.
  const { r, user } = await setup(t, { "big.txt": "small\n" }, { limits: { maxHunkFileBytes: 64 * 1024, maxSnapshotFileBytes: 1024 * 1024 } });
  r.write("big.txt", `${"z".repeat(200 * 1024)}\n`);
  r.write("huge.txt", "h".repeat(2 * 1024 * 1024));
  const big = ok(await hunks(user, r, "big.txt")) as HunksReply;
  assert.equal(big.fileLevelReason, "too_large");
  assert.equal(reason(await build(user, r, big.head, [{ fileId: big.fileId, versionId: big.versionId, hunkIds: ["0:0123456789abcdef"] }])), "no_hunks");
  assert.equal(reason(await hunks(user, r, "huge.txt")), "file_not_found");
  assert.equal(reason(await build(user, r, big.head, [{ fileId: await sha256("huge.txt"), versionId: big.versionId, whole: true }])), "file_not_found");
});

test("the cut bound through the daemon: 1023, 1024 and 1025 code points, CRLF, a bare final CR and a CR inside the line", { skip: SKIP ?? false }, async (t) => {
  const cases: Array<[string, string, boolean]> = [
    ["w1023", `${"x".repeat(1023)}\n`, false], ["w1024", `${"x".repeat(1024)}\n`, false], ["w1025", `${"x".repeat(1025)}\n`, true],
    ["crlf1024", `${"x".repeat(1024)}\r\n`, false], ["crlf1025", `${"x".repeat(1025)}\r\n`, true],
    ["bare1023", `${"x".repeat(1023)}\r`, false], ["bare1024", `${"x".repeat(1024)}\r`, true], ["midcr", `${"x".repeat(1023)}\ry\n`, true],
  ];
  const files: Record<string, string> = {};
  for (const [n] of cases) files[`${n}.txt`] = `${CTX}old\n${CTX}tail-old\n`;
  const { r, user } = await setup(t, files);
  for (const [n, last, cut] of cases) {
    const p = `${n}.txt`;
    r.write(p, `${CTX}new\n${CTX}${last}`);
    const h = ok(await hunks(user, r, p)) as HunksReply;
    const hs = h.hunks ?? [];
    const tail = hs[hs.length - 1];
    assert.ok(tail, n);
    assert.equal(tail.truncated, cut, `${n} truncated`);
    const sel = (extra: Record<string, unknown>) => [{ fileId: h.fileId, versionId: h.versionId, hunkIds: [tail.id], ...extra }];
    const expected = `${CTX}old\n${CTX}${last}`;
    const plain = await build(user, r, h.head, sel({}));
    if (cut) {
      assert.equal(reason(plain), "truncated_hunk", n);
      assert.equal(reason(await build(user, r, h.head, [{ fileId: h.fileId, versionId: h.versionId, whole: true }])), "truncated_hunk", `${n} whole`);
      const acked = ok(await build(user, r, h.head, sel({ acknowledgedHunkIds: [tail.id] })));
      assert.equal(r.git("cat-file", "blob", `${acked["treeHash"] as string}:${p}`), expected, n);
    } else {
      assert.equal(r.git("cat-file", "blob", `${ok(plain)["treeHash"] as string}:${p}`), expected, n);
      const harmless = ok(await build(user, r, h.head, sel({ acknowledgedHunkIds: [tail.id] })));
      assert.equal((harmless["selection"] as Array<Record<string, unknown>>)[0]?.["acknowledgedHunkIds"], undefined, `${n}: not echoed`);
    }
  }
});

test("a partial rename plus edit moves the path and keeps the old mode; a partial mode change keeps the old mode", { skip: SKIP ?? false }, async (t) => {
  const body = `${CTX}A\n${CTX}B\n${CTX}`;
  const { r, user } = await setup(t, { "old.txt": body, "m.txt": body });
  r.git("mv", "old.txt", "new.txt");
  r.write("new.txt", body.replace("A\n", "A2\n").replace("B\n", "B2\n"));
  r.git("config", "core.fileMode", "true");
  r.write("m.txt", body.replace("A\n", "A2\n").replace("B\n", "B2\n"));
  if (posix) chmodSync(join(r.repo, "m.txt"), 0o755);
  const before = r.git("status", "--porcelain");
  for (const [p, delta] of [["new.txt", "A new.txt D old.txt"], ["m.txt", "M m.txt"]] as const) {
    const h = ok(await hunks(user, r, p)) as HunksReply;
    const second = h.hunks?.[1];
    assert.ok(second, p);
    const tree = ok(await build(user, r, h.head, [{ fileId: h.fileId, versionId: h.versionId, hunkIds: [second.id] }]))["treeHash"] as string;
    assert.equal(r.git("cat-file", "blob", `${tree}:${p}`), body.replace("B\n", "B2\n"), p);
    assert.match(r.git("ls-tree", tree, p), /^100644 /, p);
    assert.equal(changed(r, tree), delta, p);
  }
  assert.equal(r.git("status", "--porcelain"), before, "the worktree and the index are untouched");
});

test("identical hunk bodies at two places have different ids; ids that are not hunks of this file are refused", { skip: SKIP ?? false }, async (t) => {
  const block = "p\nq\nr\nTARGET\ns\nt\nu\n";
  const sep = "sep1\nsep2\nsep3\nsep4\nsep5\nsep6\nsep7\n";
  const { r, user } = await setup(t, { "d.txt": `${block}${sep}${block}` });
  const next = `${block}${sep}${block}`.split("TARGET").join("CHANGED");
  r.write("d.txt", next);
  const h = ok(await hunks(user, r, "d.txt")) as HunksReply;
  const [one, two] = h.hunks ?? [];
  assert.ok(one && two);
  assert.deepEqual(one.lines, two.lines, "the same body");
  assert.notEqual(one.id.split(":")[1], two.id.split(":")[1], "the digest covers the header");
  const sel = (ids: string[], versionId = h.versionId) => [{ fileId: h.fileId, versionId, hunkIds: ids }];
  const got = ok(await build(user, r, h.head, sel([two.id])));
  assert.equal(r.git("cat-file", "blob", `${got["treeHash"] as string}:d.txt`), `${block}${sep}${block.replace("TARGET", "CHANGED")}`);
  assert.equal(reason(await build(user, r, h.head, sel([`0:${two.id.split(":")[1] as string}`]))), "selection_stale", "index 0 with hunk 1's digest");
  for (const id of ["__proto__", "constructor", "0:__proto__0000000"]) assert.equal((await build(user, r, h.head, sel([id]))).error?.code, "E_INVALID_ARGUMENT", id);
  // A same-size edit with the time put back is another version: the id hashes the snapshot blob, not stat data.
  const st = statSync(join(r.repo, "d.txt"));
  r.write("d.txt", next.replace("CHANGED", "CHANGEX"));
  utimesSync(join(r.repo, "d.txt"), st.atime, st.mtime);
  assert.equal(reason(await build(user, r, h.head, sel([two.id]))), "selection_stale");
});

test("a hostile file name never reaches a hunks or build reply, nor an error", { skip: SKIP ?? false }, async (t) => {
  const evil = "ev\u001b[31mil\u202e.txt";
  const { r, user } = await setup(t, { [evil]: "a\nb\nc\n" });
  r.write(evil, "a\nB\nc\n");
  const all: Msg[] = [await hunks(user, r, evil)];
  const h = ok(all[0] as Msg) as HunksReply;
  const id = h.hunks?.[0]?.id ?? "0:0123456789abcdef";
  all.push(await build(user, r, h.head, [{ fileId: h.fileId, versionId: h.versionId, hunkIds: [id] }]));
  all.push(await build(user, r, h.head, [{ fileId: h.fileId, versionId: "0".repeat(64), hunkIds: [id] }]));
  all.push(await build(user, r, "f".repeat(40), [{ fileId: h.fileId, versionId: h.versionId, whole: true }]));
  const text = JSON.stringify(all);
  for (const bad of ["\u001b", "\u202e", "ev\\u001b", "il\\u202e", "evil", "ev\u001b"]) assert.equal(text.includes(bad), false, JSON.stringify(bad));
  assert.equal(text.includes(r.root), false, "no worktree path");
});

test("the real policy: a plugin granted files.read reaches diff but not hunks or build; a web caller likewise", { skip: SKIP ?? false }, async (t) => {
  const policy = new RuleTablePolicy(new InMemoryTrustRegistry(), RULES, { state: () => ({ enabled: true, permissions: ["files.read"] }) });
  const { r } = await setup(t, { "a.txt": "a\n" }, { policy });
  r.write("a.txt", "b\n");
  const fileId = await sha256("a.txt");
  for (const [who, c] of [["plugin", await r.connect("plugin:acme.lint", "plugin")], ["web", await r.connect("user", "web")]] as const) {
    const diff = await c.call("diff", { workspaceId: r.workspaceId });
    assert.notEqual(diff.error?.code, "E_POLICY_DENIED", `${who}: the control, diff, passes the policy`);
    assert.equal((await c.call("hunks", { workspaceId: r.workspaceId, fileId })).error?.code, "E_POLICY_DENIED", `${who} hunks`);
    assert.equal((await c.call("build", { workspaceId: r.workspaceId, head: "a".repeat(40), selection: [{ fileId, versionId: "d".repeat(64), whole: true }] })).error?.code, "E_POLICY_DENIED", `${who} build`);
  }
});

test("an acknowledged build the core then refuses is audited once, and the build that lands audits its own", { skip: SKIP ?? false }, async (t) => {
  // A cut file acknowledged, plus a file that became a directory: the core refuses the tree (path_conflict) after the audit.
  const { r, user } = await setup(t, { "a.txt": `${CTX}old\n${CTX}`, x: "file\n" });
  r.write("a.txt", `${CTX}${"y".repeat(2000)}\n${CTX}`);
  rmSync(join(r.repo, "x"));
  r.write("x/y", "dir now\n");
  const a = ok(await hunks(user, r, "a.txt")) as HunksReply;
  const xy = ok(await hunks(user, r, "x/y")) as HunksReply;
  const cutWhole = { fileId: a.fileId, versionId: a.versionId, whole: true, acknowledged: true };
  const refused = await build(user, r, a.head, [cutWhole, { fileId: xy.fileId, versionId: xy.versionId, whole: true }]);
  assert.equal(reason(refused), "path_conflict");
  assert.equal(refused.error?.message.includes("x/y"), false);
  assert.deepEqual([r.acks.length, r.trees.size, r.calls.recordReviewedTree], [1, 0, 0]);
  ok(await build(user, r, a.head, [cutWhole]));
  assert.deepEqual([r.acks.length, r.trees.size], [2, 1]);
});
