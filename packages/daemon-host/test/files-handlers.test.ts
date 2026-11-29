// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 5a (docs/design/files-contract.md sections 3 to 5): `axis.files/1` list, stat and read through the handlers, on real
// repositories with the anchored root. Linux only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_FILES_PAGE, MAX_FILES_TEXT_BYTES } from "@axis/protocol";
import { openFds, skip } from "./files-admission-rig.js";
import { rig } from "./files-handlers-rig.js";

const P = { projectId: "p" };

test("list: sorted raw names, .git left out, flags and sizes, every descriptor settled", { skip }, async () => {
  const r = rig();
  mkdirSync(join(r.a.path, "dir"));
  writeFileSync(join(r.a.path, ".env"), "K=V");
  writeFileSync(join(r.a.path, "b.sh"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync("f.txt", join(r.a.path, "inside"));
  symlinkSync("/etc/hostname", join(r.a.path, "outside"));
  symlinkSync("missing", join(r.a.path, "dangling"));
  const before = openFds();
  const out = (await r.call("list", { target: P, path: "" })) as { entries: Array<Record<string, unknown>>; nextCursor?: string };
  assert.deepEqual(out.entries.map((e) => e.name), [".env", "b.sh", "dangling", "dir", "f.txt", "inside", "outside"]);
  const by = Object.fromEntries(out.entries.map((e) => [e.name, e]));
  assert.equal(by[".env"]?.sensitive, true);
  assert.equal(by["b.sh"]?.executable, true);
  assert.equal(by["f.txt"]?.size, 6);
  assert.equal(by["dir"]?.kind, "dir");
  assert.equal(by["inside"]?.escapes, false);
  assert.equal(by["outside"]?.escapes, true);
  assert.equal(by["dangling"]?.escapes, true);
  assert.equal(out.nextCursor, undefined);
  await r.drained();
  assert.equal(openFds(), before);
});

test("list pages by raw key with a cursor bound to the listing, and refuses replays and a replaced directory distinctly", { skip }, async () => {
  const r = rig();
  const d = join(r.a.path, "many");
  mkdirSync(d);
  for (let i = 0; i < MAX_FILES_PAGE + 3; i++) writeFileSync(join(d, `n${String(i).padStart(4, "0")}`), "");
  const one = (await r.call("list", { target: P, path: "many" })) as { entries: Array<{ name: string }>; nextCursor: string };
  assert.equal(one.entries.length, MAX_FILES_PAGE);
  const two = (await r.call("list", { target: P, path: "many", cursor: one.nextCursor })) as { entries: Array<{ name: string }>; nextCursor?: string };
  assert.deepEqual(two.entries.map((e) => e.name), ["n0500", "n0501", "n0502"]);
  assert.equal(two.nextCursor, undefined);
  mkdirSync(join(r.a.path, "other"));
  assert.equal(await r.outcome("list", { target: P, path: "other", cursor: one.nextCursor }), "E_INVALID_ARGUMENT:bad_cursor", "a replay across listings");
  assert.equal(await r.outcome("list", { target: P, path: "many", cursor: one.nextCursor.slice(0, -1) + "x" }), "E_INVALID_ARGUMENT:bad_cursor");
  execFileSync("mv", [d, `${d}.old`]);
  mkdirSync(d);
  assert.equal(await r.outcome("list", { target: P, path: "many", cursor: one.nextCursor }), "E_CONFLICT:changed", "another directory at the path");
  writeFileSync(join(r.a.path, "plain"), "x");
  assert.equal(await r.outcome("list", { target: P, path: "plain" }), "E_INVALID_ARGUMENT:not_a_directory");
  await r.drained();
});

test("the broker's own handles are owned by the call: exact peaks, each closed once, the slot free when the reply is", { skip }, async () => {
  const r = rig();
  await r.call("read", { target: P, path: "f.txt" });
  assert.equal(r.limit.active, 0, "a call with nothing stuck settles before it answers");
  assert.equal(r.calls[0]?.peak, 2, "the root and the broker's file handle");
  assert.equal(r.calls[0]?.closes.size, 2);
  await r.call("list", { target: P, path: "" });
  assert.equal(r.calls[1]?.peak, 3, "the root, the broker's directory handle and its enumeration");
  mkdirSync(join(r.a.path, "d1/d2"), { recursive: true });
  writeFileSync(join(r.a.path, "d1/d2/x"), "x");
  await r.call("read", { target: P, path: "d1/d2/x" });
  assert.equal(r.calls[2]?.peak, 3, "the root and at most two more: two walk handles, or the parent and the file");
  await r.drained();
});

test("stat: file, directory and special file, with a stable version and no times on the wire", { skip }, async () => {
  const r = rig();
  execFileSync("mkfifo", [join(r.a.path, "pipe")]);
  const f = (await r.call("stat", { target: P, path: "f.txt" })) as Record<string, unknown>;
  assert.deepEqual(Object.keys(f).sort(), ["executable", "kind", "protectedPath", "protectedRules", "sensitive", "size", "version"]);
  assert.equal(f.kind, "file");
  assert.equal(f.size, 6);
  assert.equal(((await r.call("stat", { target: P, path: "f.txt" })) as { version: string }).version, f.version);
  writeFileSync(join(r.a.path, "f.txt"), "CHANGED!");
  assert.notEqual(((await r.call("stat", { target: P, path: "f.txt" })) as { version: string }).version, f.version);
  assert.equal(((await r.call("stat", { target: P, path: "pipe" })) as { kind: string }).kind, "other");
  mkdirSync(join(r.a.path, "d"));
  assert.equal(((await r.call("stat", { target: P, path: "d" })) as { kind: string }).kind, "dir");
  assert.equal(await r.outcome("stat", { target: P, path: "nope" }), "E_NOT_FOUND:not_found");
  await r.drained();
});

test("read: complete text with its digest, a cut text, binary, a special file, and the git directory through a link", { skip }, async () => {
  const r = rig();
  const t = (await r.call("read", { target: P, path: "f.txt" })) as Record<string, unknown>;
  assert.equal(t.text, "REPO-A");
  assert.equal(t.complete, true);
  assert.match(String(t.contentDigest), /^sha256:[0-9a-f]{64}$/);
  writeFileSync(join(r.a.path, "big.txt"), `${"a".repeat(MAX_FILES_TEXT_BYTES - 1)}€`);
  const big = (await r.call("read", { target: P, path: "big.txt" })) as Record<string, unknown>;
  assert.equal(big.complete, false);
  assert.equal(big.contentDigest, undefined);
  assert.equal(String(big.text).length, MAX_FILES_TEXT_BYTES - 1, "the unfinished euro sign is dropped, nothing else");
  writeFileSync(join(r.a.path, "bin"), Buffer.from([1, 2, 0, 3]));
  assert.equal(((await r.call("read", { target: P, path: "bin" })) as { kind: string }).kind, "binary");
  writeFileSync(join(r.a.path, "z.txt"), "x‍y");
  assert.equal(((await r.call("read", { target: P, path: "z.txt" })) as { suspicious: boolean }).suspicious, true);
  execFileSync("mkfifo", [join(r.a.path, "pipe")]);
  assert.equal(await r.outcome("read", { target: P, path: "pipe" }), "E_INVALID_ARGUMENT:not_regular");
  symlinkSync(".git", join(r.a.path, "g"));
  assert.equal(await r.outcome("read", { target: P, path: "g/config" }), "E_CONFLICT:symlink_escape", "an intermediate link is never followed");
  symlinkSync(".git/config", join(r.a.path, "gc"));
  assert.equal(await r.outcome("read", { target: P, path: "gc" }), "E_CONFLICT:git_dir", "a final link into .git is the git directory");
  symlinkSync("/etc/hostname", join(r.a.path, "out"));
  assert.equal(await r.outcome("read", { target: P, path: "out" }), "E_CONFLICT:symlink_escape");
  assert.equal(await r.outcome("read", { target: P, path: ".git/config" }), "E_INVALID_ARGUMENT", "the schema refuses .git first");
  await r.drained();
});

test("a sensitive read needs reveal, writes one audit row before any byte, and fails closed when the row cannot be written", { skip }, async () => {
  const r = rig();
  writeFileSync(join(r.a.path, ".env"), "TOKEN=abc");
  assert.equal(await r.outcome("read", { target: P, path: ".env" }), "E_CONFLICT:sensitive");
  assert.equal(r.reveals.length, 0);
  const out = (await r.call("read", { target: P, path: ".env", reveal: true })) as { text: string };
  assert.equal(out.text, "TOKEN=abc");
  assert.deepEqual(r.reveals, [{ action: "files.reveal", actor: "user", target: "project:p", connectionId: "c1", rule: "env-file" }]);
  r.failAudit();
  assert.equal(await r.outcome("read", { target: P, path: ".env", reveal: true }), "E_INTERNAL");
  assert.equal((await r.call("read", { target: P, path: "f.txt", reveal: true }) as { text: string }).text, "REPO-A", "reveal on an ordinary file writes nothing");
  await r.drained();
});

test("only the user's own desktop connection: a worker, the daemon, a plugin and a web client get not-found without any admission", { skip }, async () => {
  const r = rig();
  const callers: Array<[string, "desktop" | "web" | "plugin"]> = [["agent:w1", "desktop"], ["daemon", "desktop"], ["plugin:acme", "plugin"], ["user", "web"]];
  for (const [actor, kind] of callers) {
    for (const m of ["list", "stat", "read"] as const) {
      const payload = m === "list" ? { target: P, path: "" } : { target: P, path: "f.txt" };
      assert.equal(await r.outcome(m, payload, r.ctx(actor, new AbortController().signal, kind)), "E_NOT_FOUND:not_found", `${actor} ${kind} ${m}`);
    }
  }
  assert.equal(r.calls.length, 0, "no call was admitted: a web tunnel is the user actor, and is still refused");
});
