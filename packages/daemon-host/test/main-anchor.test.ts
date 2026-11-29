// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { anchorFilePath, createAnchorFile } from "../src/main/anchor-file.js";
import { ANCHOR_FIRST_BOUND_MS, ANCHOR_LATER_BOUND_MS, anchorRecordText, createAnchorStore, parseAnchorRecord, type AnchorCipher, type AnchorFile } from "../src/main/anchor-store.js";
import { testCipher } from "../testing/main-fakes.js";

const H = "ab".repeat(32);

const memFile = (data: Uint8Array | null | Error): AnchorFile & { writes: Uint8Array[] } => {
  const f = {
    writes: [] as Uint8Array[],
    read: () => (data instanceof Error ? Promise.reject(data) : Promise.resolve(data)),
    write: (d: Uint8Array) => (f.writes.push(d), Promise.resolve()),
  };
  return f;
};

test("the record text is exact and parses back; any other text is not a record", () => {
  assert.equal(anchorRecordText({ seq: 12, hash: H }), `axis.anchor/1 {"hash":"${H}","seq":12}`);
  assert.deepEqual(parseAnchorRecord(anchorRecordText({ seq: 12, hash: H })), { seq: 12, hash: H });
  for (const bad of [
    `axis.anchor/2 {"hash":"${H}","seq":12}`,
    `axis.anchor/1 {"seq":12,"hash":"${H}"}`,
    `axis.anchor/1 {"hash":"${H}","seq":012}`,
    `axis.anchor/1 {"hash":"${H}","seq":0}`,
    `axis.anchor/1 {"hash":"${H.toUpperCase()}","seq":1}`,
    `axis.anchor/1 {"hash":"${H}","seq":1} `,
    `axis.anchor/1 {"hash":"${H}","seq":1,"x":1}`,
    `axis.anchor/1 {"hash":"${H}","seq":99999999999999999}`,
    "",
  ]) {
    assert.equal(parseAnchorRecord(bad), undefined, bad);
  }
  assert.throws(() => anchorRecordText({ seq: 0, hash: H }));
  assert.throws(() => anchorRecordText({ seq: 1, hash: "x" }));
});

test("read: a record, a definite absence, and every failure is unavailable (never absent)", async () => {
  const c = testCipher();
  assert.deepEqual(await createAnchorStore(c, memFile(c.encrypt(anchorRecordText({ seq: 3, hash: H })))).read(), { kind: "anchor", head: { seq: 3, hash: H } });
  assert.deepEqual(await createAnchorStore(c, memFile(null)).read(), { kind: "absent" });
  assert.deepEqual(await createAnchorStore(c, memFile(new Error("EACCES"))).read(), { kind: "unavailable", reason: "read_failed" });
  assert.deepEqual(await createAnchorStore(c, memFile(c.encrypt("garbage"))).read(), { kind: "unavailable", reason: "corrupt" });
  const throwing: AnchorCipher = { ...c, decrypt: () => { throw new Error("bad"); } };
  assert.deepEqual(await createAnchorStore(throwing, memFile(new Uint8Array([1]))).read(), { kind: "unavailable", reason: "decrypt_failed" });
  // An insecure or missing backend is unavailable even when the file does not exist: "absent" is said only when a record could have been written securely.
  for (const status of ["insecure", "unavailable"] as const) {
    assert.deepEqual(await createAnchorStore(testCipher(status), memFile(null)).read(), { kind: "unavailable", reason: "insecure_backend" });
  }
  const broken: AnchorCipher = { ...c, status: () => { throw new Error("x"); } };
  assert.deepEqual(await createAnchorStore(broken, memFile(null)).read(), { kind: "unavailable", reason: "insecure_backend" });
});

test("write encrypts the exact record and refuses an insecure backend", async () => {
  const c = testCipher();
  const f = memFile(null);
  await createAnchorStore(c, f).write({ seq: 9, hash: H });
  assert.equal(c.decrypt(f.writes[0]!), anchorRecordText({ seq: 9, hash: H }));
  assert.notEqual(Buffer.from(f.writes[0]!).toString("utf8"), anchorRecordText({ seq: 9, hash: H }), "not the plain text");
  await assert.rejects(createAnchorStore(testCipher("insecure"), f).write({ seq: 10, hash: H }));
  assert.equal(f.writes.length, 1);
});

function box(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "axis-anchor-"));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("the anchor file sits next to the daemon directory, never inside it", () => {
  const p = anchorFilePath(join("/base", "Axis", "daemon"));
  assert.equal(p, join("/base", "Axis", "anchor", "audit-anchor.v1"));
  assert.equal(p.startsWith(join("/base", "Axis", "daemon")), false);
});

test("the real file: absent (also with no directory) is null; a write is durable, 0600 in a 0700 directory, and leaves no temporary file", async () => {
  const b = box();
  try {
    const path = join(b.root, "Axis", "anchor", "audit-anchor.v1");
    const f = createAnchorFile(path);
    assert.equal(await f.read(), null);
    await f.write(new Uint8Array([1, 2, 3]));
    assert.deepEqual(await f.read(), new Uint8Array([1, 2, 3]));
    await f.write(new Uint8Array([4]));
    assert.deepEqual(await f.read(), new Uint8Array([4]));
    assert.deepEqual(readdirSync(join(b.root, "Axis", "anchor")), ["audit-anchor.v1"]);
    if (process.platform !== "win32") {
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(statSync(join(b.root, "Axis", "anchor")).mode & 0o777, 0o700);
    }
  } finally {
    b.cleanup();
  }
});

test("the real file: a directory, an oversized file, a parent that is a file and a symlink all throw (the store reports them unavailable)", async (t) => {
  const b = box();
  try {
    const dirAt = join(b.root, "d", "audit-anchor.v1");
    mkdirSync(dirAt, { recursive: true });
    await assert.rejects(createAnchorFile(dirAt).read());
    const big = join(b.root, "big");
    writeFileSync(big, Buffer.alloc(5000));
    await assert.rejects(createAnchorFile(big).read());
    const parentFile = join(b.root, "file");
    writeFileSync(parentFile, "x");
    await assert.rejects(createAnchorFile(join(parentFile, "audit-anchor.v1")).read());
    await assert.rejects(createAnchorFile(join(parentFile, "audit-anchor.v1")).write(new Uint8Array([1])));
    const store = createAnchorStore(testCipher(), createAnchorFile(dirAt));
    assert.deepEqual(await store.read(), { kind: "unavailable", reason: "read_failed" });
    const target = join(b.root, "target");
    writeFileSync(target, "x");
    const link = join(b.root, "link");
    try {
      symlinkSync(target, link);
    } catch {
      t.diagnostic("symlinks not available here; the symlink case is not checked");
      return;
    }
    await assert.rejects(createAnchorFile(link).read());
  } finally {
    b.cleanup();
  }
});

test("the real file: a failed write removes its temporary file and keeps the old record", async () => {
  const b = box();
  try {
    const dir = join(b.root, "anchor");
    const path = join(dir, "audit-anchor.v1");
    const f = createAnchorFile(path);
    await f.write(new Uint8Array([7]));
    // A directory where the record is makes the rename fail.
    rmSync(path);
    mkdirSync(join(path, "inner"), { recursive: true });
    await assert.rejects(f.write(new Uint8Array([8])));
    assert.deepEqual(readdirSync(dir), ["audit-anchor.v1"], "no temporary file left behind");
    await assert.rejects(f.write(new Uint8Array(0)), "an empty record is refused");
    // A record that grows past the bound between the check and the read is still refused (bounded read on the handle).
    const g = createAnchorFile(join(dir, "other"));
    await g.write(new Uint8Array(4096));
    assert.equal((await g.read())?.length, 4096, "exactly the bound is readable");
    writeFileSync(join(dir, "other"), Buffer.alloc(4097));
    await assert.rejects(g.read());
  } finally {
    b.cleanup();
  }
});

// The async cipher (the own shell: Electron 45's safeStorage on Linux works only through its async API). Mutants: N1 an async
// status not awaited (a pending promise read as secure, or as insecure); N2 a rejecting status, decrypt or encrypt escaping as a
// throw or carrying its message; N3 two operations interleaved on the file; N4 a failed operation blocking the ones after it; N5
// a non-byte ciphertext written.
const asyncCipher = (over: Partial<Record<"status" | "encrypt" | "decrypt", () => Promise<never>>> = {}, delayMs = 0): AnchorCipher & { log: string[] } => {
  const sync = testCipher();
  const log: string[] = [];
  const later = <T>(v: T): Promise<T> => new Promise((res) => setTimeout(() => res(v), delayMs));
  return {
    log,
    status: over.status ?? (() => later("secure" as const)),
    encrypt: over.encrypt ?? ((plain: string) => (log.push("encrypt"), later(sync.encrypt(plain)))),
    decrypt: over.decrypt ?? ((data: Uint8Array) => (log.push("decrypt"), later(sync.decrypt(data)))),
  };
};
const SECRET = "s3cr3t-cipher-error";

test("async: a record round-trips; an insecure or unavailable async status is refused", async () => {
  const f = memFile(null);
  const c = asyncCipher();
  await createAnchorStore(c, f).write({ seq: 4, hash: H });
  assert.deepEqual(await createAnchorStore(c, memFile(f.writes[0]!)).read(), { kind: "anchor", head: { seq: 4, hash: H } });
  for (const status of ["insecure", "unavailable"] as const) {
    const s = createAnchorStore({ ...c, status: async () => status }, memFile(null));
    assert.deepEqual(await s.read(), { kind: "unavailable", reason: "insecure_backend" }, `N1: ${status}`);
    await assert.rejects(s.write({ seq: 1, hash: H }), /anchor backend not secure/);
  }
});

test("async: every rejection maps to its closed reason and carries nothing of the cipher's error", async () => {
  const reject = () => Promise.reject(new Error(SECRET));
  const good = testCipher();
  const record = good.encrypt(anchorRecordText({ seq: 2, hash: H }));
  assert.deepEqual(await createAnchorStore(asyncCipher({ status: reject }), memFile(record)).read(), { kind: "unavailable", reason: "insecure_backend" }, "N2: status");
  assert.deepEqual(await createAnchorStore(asyncCipher({ decrypt: reject }), memFile(record)).read(), { kind: "unavailable", reason: "decrypt_failed" }, "N2: decrypt");
  const f = memFile(null);
  const err = await createAnchorStore(asyncCipher({ encrypt: reject }), f).write({ seq: 2, hash: H }).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof Error && err.message === "anchor encrypt failed", "N2: encrypt is a closed error");
  assert.equal(JSON.stringify(err).includes(SECRET) || String((err as Error).message).includes(SECRET) || (err as Error).stack?.includes(SECRET), false, "N2: nothing of the cipher's error");
  assert.deepEqual(f.writes, [], "nothing written");
  const notBytes = createAnchorStore({ ...asyncCipher(), encrypt: async () => "plain" as never }, f);
  await assert.rejects(notBytes.write({ seq: 2, hash: H }), /anchor encrypt failed/, "N5");
  assert.deepEqual(f.writes, []);
  const throwingSync: AnchorCipher = { ...good, decrypt: () => { throw new Error(SECRET); } };
  assert.deepEqual(await createAnchorStore(throwingSync, memFile(record)).read(), { kind: "unavailable", reason: "decrypt_failed" }, "the sync shape, unchanged");
});

test("async: reads and writes run one at a time in call order, and a failure does not block the next", async () => {
  const order: string[] = [];
  let stored: Uint8Array | null = null;
  const file: AnchorFile = {
    read: async () => (order.push("file.read"), stored),
    write: async (d) => {
      order.push("file.write:start");
      await new Promise((r) => setTimeout(r, 20));
      stored = d;
      order.push("file.write:end");
    },
  };
  const c = asyncCipher({}, 15);
  const store = createAnchorStore(c, file);
  const w = store.write({ seq: 5, hash: H });
  const r = store.read();
  const [, got] = await Promise.all([w, r]);
  assert.deepEqual(order, ["file.write:start", "file.write:end", "file.read"], "N3: the read waits for the whole write");
  assert.deepEqual(got, { kind: "anchor", head: { seq: 5, hash: H } }, "N3: and so reads what was written");
  const failing = createAnchorStore({ ...c, encrypt: () => Promise.reject(new Error(SECRET)) }, file);
  const bad = failing.write({ seq: 6, hash: H }).catch(() => "failed");
  const after = failing.read();
  assert.equal(await bad, "failed");
  assert.deepEqual(await after, { kind: "anchor", head: { seq: 5, hash: H } }, "N4: the read after a failed write still runs");
});

// Review M2: a hung cipher call. Mutants: H1 no bound (the queue wedges); H2 the same bound for every operation, or the wrong
// one first; H3 a timed-out read answering anything but the reason of the step it hung in; H4 a late encrypt writing after its
// operation timed out; H5 the queue not moving on after a timeout.
function fakeTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  const bounds: number[] = [];
  let id = 0;
  return {
    timers: { set: (fn: () => void, ms: number) => (bounds.push(ms), pending.set(++id, { fn, ms }), id), clear: (h: unknown) => void pending.delete(h as number) },
    pending,
    bounds,
    fire: () => {
      for (const [k, t] of [...pending]) {
        pending.delete(k);
        t.fn();
      }
    },
  };
}
const never = <T>(): Promise<T> => new Promise<T>(() => {});
const tick = () => new Promise((r) => setImmediate(r));

test("M2: a hung status, file read or decrypt fails closed with its own reason after the bound, and the queue moves on", async () => {
  const good = testCipher();
  const record = good.encrypt(anchorRecordText({ seq: 3, hash: H }));
  for (const [hang, reason] of [["status", "insecure_backend"], ["read", "read_failed"], ["decrypt", "decrypt_failed"]] as const) {
    const t = fakeTimers();
    const cipher: AnchorCipher = { status: hang === "status" ? never : good.status, encrypt: good.encrypt, decrypt: hang === "decrypt" ? never : good.decrypt };
    let reads = 0;
    const file: AnchorFile = { read: () => (reads++ === 0 && hang === "read" ? never() : Promise.resolve(record)), write: async () => undefined };
    const store = createAnchorStore(cipher, file, { timers: t.timers });
    const stuck = store.read();
    await tick();
    assert.deepEqual([...t.pending.values()].map((p) => p.ms), [ANCHOR_FIRST_BOUND_MS], "H2: the first operation gets the startup bound");
    t.fire();
    assert.deepEqual(await stuck, { kind: "unavailable", reason }, `H1/H3: ${hang}`);
    if (hang === "read") {
      const next = store.read();
      assert.deepEqual(await next, { kind: "anchor", head: { seq: 3, hash: H } }, "H5: the queue moved on");
      assert.deepEqual(t.bounds, [ANCHOR_FIRST_BOUND_MS, ANCHOR_LATER_BOUND_MS], "H2: later operations get the shorter bound");
    }
  }
});

test("M2: a write whose encrypt hangs times out, and its late ciphertext is never written", async () => {
  const t = fakeTimers();
  const good = testCipher();
  let release: (v: Uint8Array) => void = () => {};
  let calls = 0;
  const cipher: AnchorCipher = { status: good.status, decrypt: good.decrypt, encrypt: (p) => (calls++ === 0 ? new Promise<Uint8Array>((res) => (release = res)) : good.encrypt(p)) };
  const writes: Uint8Array[] = [];
  const store = createAnchorStore(cipher, { read: async () => writes.at(-1) ?? null, write: async (d) => void writes.push(d) }, { timers: t.timers });
  const w1 = store.write({ seq: 1, hash: H });
  await tick();
  t.fire();
  await assert.rejects(w1, /anchor write timed out/);
  await store.write({ seq: 2, hash: H });
  release(good.encrypt(anchorRecordText({ seq: 1, hash: H }))); // the hung encrypt answers late
  await tick();
  await tick();
  assert.equal(writes.length, 1, "H4: only the newer write landed");
  assert.deepEqual(await store.read(), { kind: "anchor", head: { seq: 2, hash: H } });
});

test("L3: a decrypt that answers a non-string is decrypt_failed, not corrupt", async () => {
  const good = testCipher();
  const store = createAnchorStore({ ...good, decrypt: async () => 7 as never }, memFile(new Uint8Array([1])));
  assert.deepEqual(await store.read(), { kind: "unavailable", reason: "decrypt_failed" });
});

// Review 2: a file write outliving the bound. Mutants: H6 the bound left running during the file write (a newer write can then
// land before it, and the older one after: a rollback); H7 the bound not cleared on success.
test("H6: a committed file write is never abandoned: the queue holds it, and the stored seq never goes back", async () => {
  const t = fakeTimers();
  const good = testCipher();
  const stored: number[] = [];
  let releaseFirst: () => void = () => {};
  let writes = 0;
  const file: AnchorFile = {
    read: async () => null,
    write: (d) => {
      const seq = parseAnchorRecord(good.decrypt(d))!.seq;
      if (writes++ === 0) return new Promise<void>((res) => (releaseFirst = () => (stored.push(seq), res())));
      stored.push(seq);
      return Promise.resolve();
    },
  };
  const store = createAnchorStore(good, file, { timers: t.timers });
  const w5 = store.write({ seq: 5, hash: H });
  await tick();
  assert.equal(t.pending.size, 0, "H6: the bound stopped when the file write began");
  t.fire();
  const w6 = store.write({ seq: 6, hash: H });
  await tick();
  assert.deepEqual(stored, [], "the newer write waits for the stalled one");
  releaseFirst();
  await w5;
  await w6;
  assert.deepEqual(stored, [5, 6], "H6: never 6 then 5");
});

test("H7: a successful operation leaves no timer behind", async () => {
  const t = fakeTimers();
  const good = testCipher();
  const store = createAnchorStore(good, memFile(good.encrypt(anchorRecordText({ seq: 1, hash: H }))), { timers: t.timers });
  await store.read();
  await store.write({ seq: 2, hash: H });
  assert.equal(t.pending.size, 0, "H7");
});
