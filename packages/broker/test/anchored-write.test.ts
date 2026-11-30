// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4a (docs/design/discard-hunks.md section 0, files-contract.md section 3.2): the anchored durable replace. Every path is
// one name through a handle; the temporary file is never left behind before the rename and a failed removal is said; at
// or after the rename the write is possibly-written. Linux only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ABSENT, BrokerError, nodeBrokerFs, replaceAnchored, TEMP_NAME_TRIES } from "../src/index.js";
import { arena, dg, reason, skip, temps, traced } from "./anchored-rig.js";

test("a replace and a create through the anchor: content, the replaced file's mode kept, a new file private, no temporary left", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/a.sh"), "old");
  chmodSync(join(w.wt, "d/a.sh"), 0o755);
  const r = await replaceAnchored(w.deps(), "wt1", "d/a.sh", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  assert.equal(r.digest, dg("new"));
  assert.equal(readFileSync(join(w.wt, "d/a.sh"), "utf8"), "new");
  assert.equal(statSync(join(w.wt, "d/a.sh")).mode & 0o777, 0o755);
  await replaceAnchored(w.deps(), "wt1", "top.txt", Buffer.from("t"), { base: ABSENT, maxBytes: 1024 });
  assert.equal(statSync(join(w.wt, "top.txt")).mode & 0o777, 0o600);
  assert.deepEqual([temps(w.wt), temps(join(w.wt, "d"))], [[], []]);
});

test("every path is the registered root or one name under a /proc/self/fd handle: no absolute path, no slash, no dot-dot", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d/e"), { recursive: true });
  writeFileSync(join(w.wt, "d/e/a.txt"), "old");
  const t = traced();
  await replaceAnchored(w.deps(t.fs), "wt1", "d/e/a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  await replaceAnchored(w.deps(t.fs), "wt1", "d/e/b.txt", Buffer.from("b"), { base: ABSENT, maxBytes: 1024 });
  assert.ok(t.paths.length > 10);
  for (const p of t.paths) {
    if (p === w.wt) continue;
    const m = /^\/proc\/self\/fd\/\d+(?:\/([^/]+))?$/.exec(p);
    assert.ok(m !== null && m[1] !== "..", p);
  }
});

test("the base is compared through the parent handle: a stale base or a vanished file refuses, unchanged, no temporary", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "a.txt", Buffer.from("new"), { base: dg("other"), maxBytes: 1024 })), "stale");
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "a.txt", Buffer.from("new"), { base: ABSENT, maxBytes: 1024 })), "stale");
  // Changed after the temporary file is written: the check runs after it, before the rename.
  const t = traced({ onWrite: () => writeFileSync(join(w.wt, "a.txt"), "theirs") });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "stale");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "theirs");
  assert.deepEqual(temps(w.wt), []);
});

test("a failure before the rename refuses with no temporary left; a missing sync refuses; a failed removal is temp-left", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  for (const failTemp of ["write", "sync"] as const) {
    assert.notEqual(await reason(replaceAnchored(w.deps(traced({ failTemp }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written");
    assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old");
    assert.deepEqual(temps(w.wt), [], failTemp);
  }
  assert.equal(await reason(replaceAnchored(w.deps(traced({ noSync: true }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "fs-error");
  assert.deepEqual(temps(w.wt), []);
  assert.equal(await reason(replaceAnchored(w.deps(traced({ failTemp: "sync", fail: "unlink" }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "temp-left");
  assert.equal(temps(w.wt).length, 1, "the leftover is real and was reported");
});

test("the rename, the link or the directory sync failing is possibly-written", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/a.txt"), "old");
  writeFileSync(join(w.wt, "a.txt"), "old");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "rename" }).fs), "wt1", "d/a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "link" }).fs), "wt1", "d/n.txt", Buffer.from("new"), { base: ABSENT, maxBytes: 1024 })), "possibly-written");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "syncDir" }).fs), "wt1", "d/a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written");
  assert.equal(readFileSync(join(w.wt, "d/a.txt"), "utf8"), "new", "the rename happened; only its durability is unknown");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "syncDir" }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written", "at the root, through the anchor");
});

test("temporary names collide at most a bounded number of times", { skip }, async () => {
  const w = arena();
  assert.equal(TEMP_NAME_TRIES, 4, "the bound is pinned, not read from the code under test");
  await replaceAnchored(w.deps(traced({ collide: 3 }).fs), "wt1", "a.txt", Buffer.from("x"), { base: ABSENT, maxBytes: 1024 });
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "x");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ collide: 4 }).fs), "wt1", "b.txt", Buffer.from("x"), { base: ABSENT, maxBytes: 1024 })), "exists");
});

test("a link at the name is refused, never written through; a parent swapped during the write refuses with nothing written", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "real.txt"), "old");
  symlinkSync("real.txt", join(w.wt, "ln"));
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "ln", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "symlink-escape");
  assert.equal(readFileSync(join(w.wt, "real.txt"), "utf8"), "old");
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/a.txt"), "old");
  const t = traced({ onWrite: () => (renameSync(join(w.wt, "d"), join(w.wt, "d.aside")), mkdirSync(join(w.wt, "d")), writeFileSync(join(w.wt, "d/a.txt"), "decoy")) });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "d/a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "swapped", "the parent is no longer at its place under the root");
  assert.equal(readFileSync(join(w.wt, "d.aside/a.txt"), "utf8"), "old", "nothing written in the moved directory");
  assert.equal(readFileSync(join(w.wt, "d/a.txt"), "utf8"), "decoy", "nor in the directory now at the path");
  assert.deepEqual([temps(join(w.wt, "d.aside")), temps(join(w.wt, "d"))], [[], []]);
});

test("no anchor, another platform, a closed owner and a Git directory are refused", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  assert.equal(await reason(replaceAnchored({ registry: w.registry, fs: nodeBrokerFs }, "wt1", "a.txt", Buffer.from("x"), { base: dg("old"), maxBytes: 1024 })), "invalid-call");
  assert.equal(await reason(replaceAnchored({ ...w.deps(), platform: "darwin" }, "wt1", "a.txt", Buffer.from("x"), { base: dg("old"), maxBytes: 1024 })), "anchor-unsupported");
  mkdirSync(join(w.wt, "sub/.git"), { recursive: true });
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "sub/.git/config", Buffer.from("x"), { base: ABSENT, maxBytes: 1024 })), "protected-path");
  w.anchor.closed = true;
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "a.txt", Buffer.from("x"), { base: dg("old"), maxBytes: 1024 })), "anchor-closed");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old");
});

test("nothing but the broker itself imports the anchored replace (it is DC-4's core primitive)", () => {
  const root = fileURLToPath(new URL("../../../../", import.meta.url)); // decoded: a checkout path may hold a space
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const n of readdirSync(dir)) {
      if (n === "node_modules" || n === "dist" || n.startsWith(".")) continue;
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|mts|mjs|js)$/.test(n) && readFileSync(p, "utf8").includes("replaceAnchored")) hits.push(p.slice(root.length));
    }
  };
  walk(join(root, "packages"));
  // DC-4's users outside the broker: the discard backup store and the discard's working-tree writer, and nothing else.
  const users = new Set(["packages/broker/src/contain-anchored-write.ts", "packages/broker/src/index.ts", "packages/daemon-host/src/bindings/backup-store.ts", "packages/daemon-host/src/bindings/discard-fs.ts"]);
  const outside = hits.filter((h) => !h.startsWith("packages/broker/test/") && !users.has(h));
  assert.deepEqual(outside, [], "no package source but the broker's own, the backup store and the discard writer names it");
  assert.ok(hits.includes("packages/broker/src/index.ts"));
});

test("the base is checked after the temporary file is synced, every handle path is used while registered as pending, no descriptor leaks", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const t = traced({ onSync: () => writeFileSync(join(w.wt, "a.txt"), "theirs"), anchor: w.anchor });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "stale", "a change during the sync is seen");
  assert.deepEqual(t.unpending, []);
  const fdCount = (): number => readdirSync("/proc/self/fd").length;
  const before = fdCount();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/b.txt"), "theirs");
  for (const fail of [undefined, "rename", "syncDir", "unlink"] as const) {
    const u = traced({ anchor: w.anchor, ...(fail === undefined ? {} : { fail }) });
    await replaceAnchored(w.deps(u.fs), "wt1", "d/b.txt", Buffer.from(`x${fail}`), { base: dg(readFileSync(join(w.wt, "d/b.txt"), "utf8")), maxBytes: 1024 }).catch(() => undefined);
    await replaceAnchored(w.deps(u.fs), "wt1", `d/n-${fail}.txt`, Buffer.from("n"), { base: ABSENT, maxBytes: 1024 }).catch(() => undefined);
    assert.deepEqual(u.unpending, [], String(fail));
  }
  assert.equal(fdCount(), before, "the parent, temporary, current and root handles are all closed");
});

test("once the rename or link was attempted, a failed cleanup never turns the answer into temp-left", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: ["rename", "unlink"] }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: ["link", "unlink"] }).fs), "wt1", "n.txt", Buffer.from("new"), { base: ABSENT, maxBytes: 1024 })), "possibly-written");
  // A create linked but whose temporary name cannot go: written, with a second link; possibly-written, not temp-left.
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "unlink" }).fs), "wt1", "m.txt", Buffer.from("m"), { base: ABSENT, maxBytes: 1024 })), "possibly-written");
});

test("a create whose directory sync fails is possibly-written with its temporary name already gone (one link)", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d"));
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "syncDir" }).fs), "wt1", "d/n.txt", Buffer.from("n"), { base: ABSENT, maxBytes: 1024 })), "possibly-written");
  assert.deepEqual(temps(join(w.wt, "d")), []);
  assert.equal(statSync(join(w.wt, "d/n.txt")).nlink, 1);
});

test("a mode changed between the walk and the base check refuses stale: the replacement would carry the old mode", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.sh"), "old");
  chmodSync(join(w.wt, "a.sh"), 0o644);
  const t = traced({ onWrite: () => chmodSync(join(w.wt, "a.sh"), 0o755) });
  assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "a.sh", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "stale");
  assert.equal(readFileSync(join(w.wt, "a.sh"), "utf8"), "old");
});

test("the root renamed away during the write refuses before the rename, as any anchored open does", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const t = traced({ onWrite: () => renameSync(w.wt, `${w.wt}.moved`) });
  try {
    assert.equal(await reason(replaceAnchored(w.deps(t.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "swapped");
    assert.equal(readFileSync(join(`${w.wt}.moved`, "a.txt"), "utf8"), "old");
    assert.deepEqual(temps(`${w.wt}.moved`), []);
  } finally {
    renameSync(`${w.wt}.moved`, w.wt);
  }
});

test("at the root too, no descriptor leaks, including the root directory opened for the sync", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "r.txt"), "old");
  const fdCount = (): number => readdirSync("/proc/self/fd").length;
  const before = fdCount();
  await replaceAnchored(w.deps(), "wt1", "r.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  await replaceAnchored(w.deps(), "wt1", "r2.txt", Buffer.from("n"), { base: ABSENT, maxBytes: 1024 });
  await replaceAnchored(w.deps(traced({ fail: "syncDir" }).fs), "wt1", "r.txt", Buffer.from("x"), { base: dg("new"), maxBytes: 1024 }).catch(() => undefined);
  assert.equal(fdCount(), before);
});

test("the caller's guard refuses before any temporary file exists", { skip }, async () => {
  const w = arena();
  let seen = "";
  const guard = (t: { rel: string }): void => {
    seen = t.rel;
    throw new BrokerError("E_POLICY_DENIED", "protected-path", "the caller protects this path");
  };
  assert.equal(await reason(replaceAnchored(w.deps(), "wt1", "ci.yml", Buffer.from("x"), { base: ABSENT, maxBytes: 1024, guard })), "protected-path");
  assert.equal(seen, "ci.yml");
  assert.deepEqual(temps(w.wt), []);
});

test("after one failed rename or link the temporary file is still removed: possibly-written, nothing left over", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "rename" }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written");
  assert.deepEqual(temps(w.wt), []);
  assert.equal(await reason(replaceAnchored(w.deps(traced({ fail: "link" }).fs), "wt1", "n.txt", Buffer.from("new"), { base: ABSENT, maxBytes: 1024 })), "possibly-written");
  assert.deepEqual(temps(w.wt), []);
});

test("beforeRename sees the replaced file and its parent through their handles, last; a refusal there places nothing", { skip }, async () => {
  const w = arena();
  mkdirSync(join(w.wt, "d"));
  writeFileSync(join(w.wt, "d/a.txt"), "old");
  const mode = statSync(join(w.wt, "d/a.txt")).mode & 0o777;
  const seen: Array<{ id: string; uid?: number; gid?: number; parentId: string; tempMode?: number | undefined; tempOwner?: Array<number | undefined> }> = [];
  await replaceAnchored(w.deps(), "wt1", "d/a.txt", Buffer.from("new"), {
    base: dg("old"),
    maxBytes: 1024,
    beforeRename: (replaced, parent, temp) => void seen.push({ id: replaced.id, ...(replaced.uid === undefined ? {} : { uid: replaced.uid }), ...(replaced.gid === undefined ? {} : { gid: replaced.gid }), parentId: parent.id, tempMode: temp.mode, tempOwner: [temp.uid, temp.gid] }),
  });
  const before = statSync(join(w.wt, "d"), { bigint: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.parentId, `${before.dev}:${before.ino}`, "the parent's own identity");
  assert.deepEqual([seen[0]?.uid, seen[0]?.gid], [process.getuid?.(), process.getgid?.()], "the owner and group are reported");
  assert.equal(seen[0]?.tempMode, mode, "the temporary file already has the replaced file's mode");
  assert.deepEqual(seen[0]?.tempOwner, [process.getuid?.(), process.getgid?.()], "and the owner the rename will give the name");
  writeFileSync(join(w.wt, "d/a.txt"), "old");
  const refused = replaceAnchored(w.deps(), "wt1", "d/a.txt", Buffer.from("new"), {
    base: dg("old"),
    maxBytes: 1024,
    beforeRename: () => {
      throw new BrokerError("E_CONFLICT", "stale", "the caller refused");
    },
  });
  assert.equal(await reason(refused), "stale");
  assert.equal(readFileSync(join(w.wt, "d/a.txt"), "utf8"), "old", "nothing placed");
  assert.deepEqual(temps(join(w.wt, "d")), [], "the temporary file is removed");
  // A create never calls it: there is no replaced file.
  let calls = 0;
  await replaceAnchored(w.deps(), "wt1", "d/new.txt", Buffer.from("n"), { base: ABSENT, maxBytes: 1024, beforeRename: () => void calls++ });
  assert.equal(calls, 0);
});

test("nodeBrokerFs reports a gid that is not the uid: a system file whose owner and group differ", { skip }, async (t) => {
  const candidates = ["/etc/shadow", "/etc/gshadow", "/usr/bin/crontab", "/usr/bin/chage", "/var/mail", "/var/log/btmp", "/var/cache/man"];
  const found = candidates.map((p) => ({ p, s: (() => { try { return statSync(p); } catch { return undefined; } })() })).find((c) => c.s !== undefined && c.s.uid !== c.s.gid);
  if (found === undefined) return t.skip("no file with a different owner and group on this system");
  const st = await nodeBrokerFs.lstat(found.p);
  assert.deepEqual([st.uid, st.gid], [found.s?.uid, found.s?.gid], found.p);
});

test("nodeBrokerFs reports the owner and group of a file", { skip }, async () => {
  const w = arena();
  writeFileSync(join(w.wt, "o.txt"), "o");
  const st = await nodeBrokerFs.lstat(join(w.wt, "o.txt"));
  assert.deepEqual([st.uid, st.gid], [statSync(join(w.wt, "o.txt")).uid, statSync(join(w.wt, "o.txt")).gid]);
});
