// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 5a (docs/design/files-contract.md sections 2, 3.4, 3.8 and 3.9): links followed by stat and read up to the hop
// limit, and a slow read under a root swap, a cancel and a timeout: the reply is held until the recheck, and every exit
// settles and frees its slot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_LINK_HOPS, nodeBrokerFs, type BrokerFile, type BrokerFs } from "../src/bindings/files-fs.js";
import { repo, skip } from "./files-admission-rig.js";
import { rig } from "./files-handlers-rig.js";

const P = { projectId: "p" };

/** A file system whose file reads wait on `during` before reading: the swap or the abort lands while the read is in flight. */
function slowReads(during: () => Promise<void>): BrokerFs {
  return {
    ...nodeBrokerFs,
    open: async (p, m): Promise<BrokerFile> => {
      const f = await nodeBrokerFs.open(p, m);
      return { ...f, read: async (max: number) => (await during(), f.read(max)), stat: () => f.stat(), fdPath: () => f.fdPath(), close: () => f.close() };
    },
  };
}

test("stat follows a final link and answers its target's kind; kind symlink and targetInside are never sent", { skip }, async () => {
  const r = rig();
  mkdirSync(join(r.a.path, "d"));
  symlinkSync("f.txt", join(r.a.path, "to-file"));
  symlinkSync("d", join(r.a.path, "to-dir"));
  const f = (await r.call("stat", { target: P, path: "to-file" })) as Record<string, unknown>;
  assert.equal(f.kind, "file");
  assert.equal(f.size, 6);
  assert.equal("targetInside" in f, false);
  assert.equal(((await r.call("stat", { target: P, path: "to-dir" })) as { kind: string }).kind, "dir");
  symlinkSync("/etc", join(r.a.path, "away"));
  assert.equal(await r.outcome("stat", { target: P, path: "away" }), "E_CONFLICT:symlink_escape");
  await r.drained();
});

test("a final-link chain of exactly the hop limit is followed by stat and read; one more hop refuses", { skip }, async () => {
  const r = rig();
  const chain = (prefix: string, hops: number): string => {
    for (let i = 0; i < hops; i++) symlinkSync(i === hops - 1 ? "f.txt" : `${prefix}${i + 1}`, join(r.a.path, `${prefix}${i}`));
    return `${prefix}0`;
  };
  const ok = chain("c", MAX_LINK_HOPS);
  const tooLong = chain("x", MAX_LINK_HOPS + 1);
  assert.equal(((await r.call("read", { target: P, path: ok })) as { text: string }).text, "REPO-A");
  assert.equal(((await r.call("stat", { target: P, path: ok })) as { kind: string }).kind, "file");
  assert.equal(await r.outcome("read", { target: P, path: tooLong }), "E_CONFLICT:symlink_escape");
  assert.equal(await r.outcome("stat", { target: P, path: tooLong }), "E_CONFLICT:symlink_escape");
  await r.drained();
});

test("a root replaced by another repository during a slow read: the reply is held for the recheck and holds nothing read", { skip }, async () => {
  let swapped = false;
  const r = rig({
    fs: slowReads(async () => {
      if (swapped) return;
      swapped = true;
      renameSync(r.a.path, `${r.a.path}.aside`);
      repo("A", r.root, "REPO-B");
      await new Promise((res) => setTimeout(res, 20));
    }),
  });
  assert.equal(await r.outcome("read", { target: P, path: "f.txt" }), "E_NOT_FOUND:not_found");
  await r.drained();
});

test("cancel, disconnect and the method timeout during a slow read all answer cancelled, settle, and free the slot", { skip }, async () => {
  for (const kind of ["cancel", "disconnect", "timeout"] as const) {
    const ac = new AbortController();
    const signal = kind === "timeout" ? AbortSignal.timeout(30) : ac.signal;
    const r = rig({
      fs: slowReads(async () => {
        if (kind !== "timeout") ac.abort();
        await new Promise((res) => setTimeout(res, 60));
      }),
    });
    assert.equal(await r.outcome("read", { target: P, path: "f.txt" }, r.ctx("user", signal)), "E_CANCELLED", kind);
    await r.drained();
    assert.equal(r.limit.active, 0, kind);
  }
});

test("a sensitive read whose root is swapped mid-read writes no reveal row: the row comes only after the recheck", { skip }, async () => {
  let swapped = false;
  const r = rig({
    fs: slowReads(async () => {
      if (swapped) return;
      swapped = true;
      renameSync(r.a.path, `${r.a.path}.aside`);
      repo("A", r.root, "REPO-B");
    }),
  });
  writeFileSync(join(r.a.path, ".env"), "K=V");
  assert.equal(await r.outcome("read", { target: P, path: ".env", reveal: true }), "E_NOT_FOUND:not_found");
  assert.equal(r.reveals.length, 0);
  await r.drained();
});

test("a file changed during the read is read once more; one that keeps changing refuses changed", { skip }, async () => {
  let changes = 1;
  const r = rig({
    fs: slowReads(async () => {
      if (changes-- > 0) appendFileSync(join(r.a.path, "f.txt"), "+");
    }),
  });
  assert.equal(((await r.call("read", { target: P, path: "f.txt" })) as { text: string }).text, "REPO-A+", "the retry reads the new bytes");
  changes = Number.POSITIVE_INFINITY;
  assert.equal(await r.outcome("read", { target: P, path: "f.txt" }), "E_CONFLICT:changed");
  await r.drained();
});
