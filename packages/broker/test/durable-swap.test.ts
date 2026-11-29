// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4a (docs/design/discard-hunks.md section 0): the legacy compare-and-swap is durable. The exact call order on a recording
// file system; a failure before the rename leaves the name unchanged; at or after it the write is `possibly-written`; a file
// system that cannot sync refuses before anything is replaced.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ABSENT, BrokerError, contentDigest, nodeBrokerFs, swapContained, type BrokerFile, type BrokerFs } from "../src/index.js";
import { makeWorld } from "./helpers.js";
import { cleanupWorlds, worlds } from "./rig.js";

after(cleanupWorlds);
const arena = () => {
  const w = makeWorld();
  worlds.push(w);
  return w;
};
const dg = (t: string): string => contentDigest(Buffer.from(t));
const reason = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    assert.ok(e instanceof BrokerError, String(e));
    return e.reason;
  }
};
const noTemp = (dir: string): void => assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith(".axis-swap-")), []);
type Step = "write" | "chmod" | "sync" | "close" | "rename" | "link" | "syncDir" | "unlink";

/** nodeBrokerFs that logs the temporary file's steps and the swap's own calls, and can fail one of them. */
function recording(o: { fail?: Step; noSync?: boolean; noSyncDir?: boolean; noChmod?: boolean } = {}): { fs: BrokerFs; log: Step[] } {
  const log: Step[] = [];
  const step = async <T>(s: Step, fn: () => Promise<T>): Promise<T> => {
    log.push(s);
    if (o.fail === s) throw Object.assign(new Error("EIO"), { code: "EIO" });
    return fn();
  };
  const fs: BrokerFs = {
    ...nodeBrokerFs,
    async open(p, mode) {
      const f = await nodeBrokerFs.open(p, mode);
      if (!basename(p).startsWith(".axis-swap-")) return f;
      const t: BrokerFile = {
        stat: () => f.stat(), read: (n) => f.read(n), truncate: (n) => f.truncate(n), fdPath: () => f.fdPath(),
        write: (d) => step("write", () => f.write(d)),
        ...(o.noChmod === true ? {} : { chmod: (m: number) => step("chmod", () => (f.chmod as NonNullable<BrokerFile["chmod"]>)(m)) }),
        close: () => step("close", () => f.close()),
        ...(o.noSync === true ? {} : { sync: () => step("sync", () => (f.sync as NonNullable<BrokerFile["sync"]>)()) }),
      };
      return t;
    },
    rename: (a, b) => step("rename", () => (nodeBrokerFs.rename as NonNullable<BrokerFs["rename"]>)(a, b)),
    link: (a, b) => step("link", () => (nodeBrokerFs.link as NonNullable<BrokerFs["link"]>)(a, b)),
    unlink: (p) => step("unlink", () => (nodeBrokerFs.unlink as NonNullable<BrokerFs["unlink"]>)(p)),
  };
  if (o.noSyncDir === true) delete (fs as { syncDir?: unknown }).syncDir;
  else fs.syncDir = (p) => step("syncDir", () => (nodeBrokerFs.syncDir as NonNullable<BrokerFs["syncDir"]>)(p));
  return { fs, log };
}
const order = (log: readonly Step[], ...steps: Step[]): void => {
  const at = steps.map((s) => log.indexOf(s));
  assert.ok(at.every((i) => i >= 0), `all of ${steps.join(", ")} in ${log.join(", ")}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, `${steps.join(" < ")} in ${log.join(", ")}`);
};

test("a replace syncs the temporary file before closing and renaming it, and the directory after the rename", async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const r = recording();
  await swapContained(w.deps(r.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  order(r.log, "write", "chmod", "sync", "close", "rename", "syncDir");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "new");
  noTemp(w.wt);
});

test("a create syncs the temporary file before the link, and the directory after it", async () => {
  const w = arena();
  const r = recording();
  await swapContained(w.deps(r.fs), "wt1", "n.txt", Buffer.from("fresh"), { base: ABSENT, maxBytes: 1024 });
  order(r.log, "write", "sync", "close", "link", "unlink", "syncDir");
  assert.equal(readFileSync(join(w.wt, "n.txt"), "utf8"), "fresh");
  noTemp(w.wt);
});

test("a failure before the rename refuses with the name unchanged and no temporary file", async () => {
  for (const fail of ["write", "sync", "close"] as const) {
    const w = arena();
    writeFileSync(join(w.wt, "a.txt"), "old");
    const r = recording({ fail });
    assert.notEqual(await reason(swapContained(w.deps(r.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "possibly-written", fail);
    assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old", fail);
    assert.equal(r.log.includes("rename"), false, `${fail}: never renamed`);
    noTemp(w.wt);
  }
});

test("a failure of the rename, the link or the directory sync is possibly-written, never written or unchanged", async () => {
  for (const [fail, base] of [["rename", "old"], ["syncDir", "old"], ["link", ABSENT], ["syncDir", ABSENT]] as const) {
    const w = arena();
    if (base !== ABSENT) writeFileSync(join(w.wt, "a.txt"), "old");
    const r = recording({ fail });
    const path = base === ABSENT ? "n.txt" : "a.txt";
    assert.equal(await reason(swapContained(w.deps(r.fs), "wt1", path, Buffer.from("new"), { base: base === ABSENT ? ABSENT : dg(base), maxBytes: 1024 })), "possibly-written", `${fail} ${base}`);
    noTemp(w.wt);
  }
});

test("a file system that cannot sync refuses: a missing file sync before the rename, a missing directory sync before anything", async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const noFile = recording({ noSync: true });
  assert.equal(await reason(swapContained(w.deps(noFile.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "fs-error");
  assert.equal(readFileSync(join(w.wt, "a.txt"), "utf8"), "old");
  assert.equal(noFile.log.includes("rename"), false);
  noTemp(w.wt);
  const noDir = recording({ noSyncDir: true });
  assert.equal(await reason(swapContained(w.deps(noDir.fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "fs-error");
  assert.deepEqual(noDir.log, [], "refused before the temporary file exists");
});

test("a file system that cannot set the mode refuses the replace, so the file is never silently made private", async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.sh"), "old");
  chmodSync(join(w.wt, "a.sh"), 0o755);
  const r = recording({ noChmod: true });
  assert.equal(await reason(swapContained(w.deps(r.fs), "wt1", "a.sh", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 })), "fs-error");
  assert.equal(readFileSync(join(w.wt, "a.sh"), "utf8"), "old");
  assert.equal(statSync(join(w.wt, "a.sh")).mode & 0o777, 0o755);
  noTemp(w.wt);
});

test("a refused swap whose temporary file cannot be removed says temp-left; after a link or rename the answer stays possibly-written", async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  assert.equal(await reason(swapContained(w.deps(recording({ fail: "unlink" }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("other"), maxBytes: 1024 })), "temp-left");
  assert.equal(readdirSync(w.wt).filter((n) => n.startsWith(".axis-swap-")).length, 1, "the leftover is real and was reported");
  const v = arena();
  assert.equal(await reason(swapContained(v.deps(recording({ fail: "unlink" }).fs), "wt1", "n.txt", Buffer.from("n"), { base: ABSENT, maxBytes: 1024 })), "possibly-written", "linked, its temporary name stuck");
});

test("the legacy swap leaves no descriptor open, including the directory it opens to sync", async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const fds = (): number => readdirSync("/proc/self/fd").length;
  if (process.platform !== "linux") return;
  const before = fds();
  await swapContained(w.deps(), "wt1", "a.txt", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  await swapContained(w.deps(), "wt1", "n.txt", Buffer.from("n"), { base: ABSENT, maxBytes: 1024 });
  await swapContained(w.deps(recording({ fail: "syncDir" }).fs), "wt1", "a.txt", Buffer.from("x"), { base: dg("new"), maxBytes: 1024 }).catch(() => undefined);
  assert.equal(fds(), before);
});

test("a temp-left after a stale refusal says which refusal it followed, and setuid bits are never carried", async () => {
  const w = arena();
  writeFileSync(join(w.wt, "a.txt"), "old");
  const p = swapContained(w.deps(recording({ fail: "unlink" }).fs), "wt1", "a.txt", Buffer.from("new"), { base: dg("other"), maxBytes: 1024 });
  await assert.rejects(p, (e: unknown) => e instanceof BrokerError && e.reason === "temp-left" && e.details["refusal"] === "stale");
  const v = arena();
  writeFileSync(join(v.wt, "s.sh"), "old");
  chmodSync(join(v.wt, "s.sh"), 0o4755);
  await swapContained(v.deps(), "wt1", "s.sh", Buffer.from("new"), { base: dg("old"), maxBytes: 1024 });
  assert.equal(statSync(join(v.wt, "s.sh")).mode & 0o7777, 0o755);
});

test("a swap that may have replaced the file is audited as an effect of unknown outcome, never as no effect", async () => {
  const { rig, call } = await import("./rig.js");
  const { z } = await import("zod");
  const r = rig({ fs: { ...recording({ fail: "syncDir" }).fs } });
  writeFileSync(join(r.w.wt, "a.txt"), "old");
  r.broker.register({
    name: "swap_file", tier: "write", args: z.strictObject({ path: z.string() }),
    targets: (a: { path: string }) => [{ path: a.path, access: "write" as const }],
    run: async (ctx: { swapFile(p: string, d: Uint8Array, o: { base: string; maxBytes: number }): Promise<unknown> }, a: { path: string }) => ctx.swapFile(a.path, Buffer.from("new"), { base: dg("old"), maxBytes: 1024 }),
  } as never);
  assert.equal(await reason(r.broker.invoke(call("swap_file", { path: "a.txt" }))), "possibly-written");
  const result = r.events.find((e) => e.action === "broker.result")?.payload as { effects: number; endedBy: string | null; ok: boolean };
  assert.deepEqual([result.ok, result.effects, result.endedBy], [false, 1, "possibly-written"]);
});
