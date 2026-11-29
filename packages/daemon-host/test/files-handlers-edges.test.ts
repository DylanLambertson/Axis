// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 5a (docs/design/files-contract.md sections 3.3, 3.4 and 3.7): a listing through a linked directory, the folded
// Git directory, the entry limit and the order of cursor refusals. Linux only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { skip } from "./files-admission-rig.js";
import { rig } from "./files-handlers-rig.js";

const P = { projectId: "p" };
type Entry = { name: string | null; displayName: string; addressable: boolean; escapes?: boolean; sensitive: boolean };

test("a listing through a linked directory: its children are shown but not addressable, links classified by the real path", { skip }, async () => {
  const r = rig();
  mkdirSync(join(r.a.path, "sub"));
  writeFileSync(join(r.a.path, "sub/x.txt"), "x");
  symlinkSync("x.txt", join(r.a.path, "sub/inner"));
  symlinkSync("sub", join(r.a.path, "L"));
  const out = (await r.call("list", { target: P, path: "L" })) as { entries: Entry[] };
  const by = Object.fromEntries(out.entries.map((e) => [e.displayName, e]));
  assert.equal(by["x.txt"]?.addressable, false, "L/x.txt crosses a link, which read never follows");
  assert.equal(by["x.txt"]?.name, null);
  assert.equal(by["inner"]?.escapes, false, "its target is inside the root");
  assert.equal(await r.outcome("read", { target: P, path: "L/x.txt" }), "E_CONFLICT:symlink_escape");
  const direct = (await r.call("list", { target: P, path: "sub" })) as { entries: Entry[] };
  assert.ok(direct.entries.every((e) => e.addressable), "listed directly, the same children are addressable");
  await r.drained();
});

test("a link to a sensitive file is listed sensitive, as read treats it", { skip }, async () => {
  const r = rig();
  writeFileSync(join(r.a.path, ".env"), "K=V");
  symlinkSync(".env", join(r.a.path, "innocent"));
  const out = (await r.call("list", { target: P, path: "" })) as { entries: Entry[] };
  assert.equal(out.entries.find((e) => e.name === "innocent")?.sensitive, true);
  assert.equal(await r.outcome("read", { target: P, path: "innocent" }), "E_CONFLICT:sensitive");
  await r.drained();
});

test("the Git directory in any folded spelling is left out of a listing, and list and stat through a link to it refuse", { skip }, async () => {
  const r = rig();
  mkdirSync(join(r.a.path, ".GIT"));
  writeFileSync(join(r.a.path, ".Git"), "x");
  symlinkSync(".git", join(r.a.path, "gl"));
  symlinkSync(".git/config", join(r.a.path, "gc"));
  const out = (await r.call("list", { target: P, path: "" })) as { entries: Entry[] };
  assert.deepEqual(out.entries.map((e) => e.displayName).filter((n) => /^\.git$/i.test(n)), []);
  assert.equal(await r.outcome("list", { target: P, path: "gl" }), "E_CONFLICT:git_dir");
  assert.equal(await r.outcome("stat", { target: P, path: "gc" }), "E_CONFLICT:git_dir");
  await r.drained();
});

test("a listing of 20,000 raw entries is served and one more refuses too_large", { skip }, async () => {
  const r = rig();
  const d = join(r.a.path, "huge");
  mkdirSync(d);
  for (let i = 0; i < 20_000; i++) writeFileSync(join(d, `e${i}`), "");
  assert.equal(((await r.call("list", { target: P, path: "huge" })) as { entries: Entry[] }).entries.length, 500);
  writeFileSync(join(d, "one-more"), "");
  assert.equal(await r.outcome("list", { target: P, path: "huge" }), "E_INVALID_ARGUMENT:too_large");
  await r.drained();
});

test("a cursor for a path that is gone is not_found, not changed: the path is resolved before the incarnation is compared", { skip }, async () => {
  const r = rig();
  const d = join(r.a.path, "gone");
  mkdirSync(d);
  for (let i = 0; i < 501; i++) writeFileSync(join(d, `n${i}`), "");
  const first = (await r.call("list", { target: P, path: "gone" })) as { nextCursor: string };
  const { rmSync } = await import("node:fs");
  rmSync(d, { recursive: true });
  assert.equal(await r.outcome("list", { target: P, path: "gone", cursor: first.nextCursor }), "E_NOT_FOUND:not_found");
  await r.drained();
});
