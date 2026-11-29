// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md section 3.8): the call's broker file system owns what the broker opens and is read-only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { nodeBrokerFs, type BrokerDir, type BrokerFs, type FileStat } from "../src/bindings/files-fs.js";
import { Admission, AdmissionRefusal, FilesCallLimit } from "../src/bindings/files-admission.js";
import { admittedFs } from "../src/bindings/files-fs.js";

const st: FileStat = { id: "1:1", kind: "dir", nlink: 1, size: 0, mtime: "0", ctime: "0" };
function fakeDir(log: string[], slow: Promise<void>): BrokerDir {
  return {
    stat: async () => st,
    fdPath: async () => "/x",
    childBase: () => "/proc/self/fd/9",
    lstatChild: async () => (await slow, log.push("lstat done"), st),
    async *names() {
      yield { raw: Buffer.from("a") };
    },
    close: async () => void log.push("closed"),
  };
}

test("a directory's close waits for a child lookup through it, and settlement waits for both", async () => {
  const log: string[] = [];
  let release = (): void => undefined;
  const slow = new Promise<void>((r) => (release = r));
  const inner: BrokerFs = { ...nodeBrokerFs, openDir: async () => fakeDir(log, slow) };
  const adm = new Admission(new FilesCallLimit(), "p");
  const fs = admittedFs(adm, inner);
  const dir = await (fs.openDir as (p: string) => Promise<BrokerDir>)("/x");
  const lookup = dir.lstatChild(Buffer.from("a"));
  const closing = dir.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(log, [], "not closed while the lookup is in flight");
  release();
  await Promise.all([lookup, closing]);
  assert.deepEqual(log, ["lstat done", "closed"]);
  await adm.settle();
  assert.equal(adm.open, 0);
});

test("the enumeration is charged while it runs, and an open after settlement began is closed on arrival", async () => {
  const log: string[] = [];
  const inner: BrokerFs = { ...nodeBrokerFs, openDir: async () => fakeDir(log, Promise.resolve()) };
  const adm = new Admission(new FilesCallLimit(), "p");
  const fs = admittedFs(adm, inner);
  const dir = await (fs.openDir as (p: string) => Promise<BrokerDir>)("/x");
  for await (const _ of dir.names()) assert.equal(adm.open, 2, "the directory and its enumeration");
  assert.equal(adm.open, 1);
  const settling = adm.settle();
  await assert.rejects((fs.openDir as (p: string) => Promise<BrokerDir>)("/x"), (e: unknown) => e instanceof AdmissionRefusal && e.reason === "anchor_closed");
  await settling;
  assert.deepEqual(log, ["closed", "closed"], "the owned one at settlement, the late one on arrival");
});

test("read-only: no other open mode and no mutating call", async () => {
  const fs = admittedFs(new Admission(new FilesCallLimit(), "p"));
  await assert.rejects(fs.open("/x", "create"));
  await assert.rejects(fs.open("/x", "overwrite"));
  assert.throws(() => (fs.rename as (a: string, b: string) => unknown)("/a", "/b"));
  assert.throws(() => (fs.unlink as (a: string) => unknown)("/a"));
});

test("settlement waits for a child lookup through an owned directory before it closes that directory", async () => {
  const log: string[] = [];
  let release = (): void => undefined;
  const slow = new Promise<void>((r) => (release = r));
  const inner: BrokerFs = { ...nodeBrokerFs, openDir: async () => fakeDir(log, slow) };
  const adm = new Admission(new FilesCallLimit(), "p");
  const fs = admittedFs(adm, inner);
  const dir = await (fs.openDir as (p: string) => Promise<BrokerDir>)("/x");
  const lookup = dir.lstatChild(Buffer.from("a"));
  const settling = adm.settle();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(log, [], "a timed-out or aborted call does not close the descriptor under a lookup");
  release();
  await Promise.all([lookup, settling]);
  assert.deepEqual(log, ["lstat done", "closed"]);
});

test("an owned directory and file pass their sync through (a durable writer reusing them must find it), and none is made up", async () => {
  const log: string[] = [];
  const withSync: BrokerDir = { ...fakeDir(log, Promise.resolve()), sync: async () => void log.push("dir synced") };
  const adm = new Admission(new FilesCallLimit(), "p");
  const fs = admittedFs(adm, { ...nodeBrokerFs, openDir: async () => withSync });
  const dir = await (fs.openDir as (p: string) => Promise<BrokerDir>)("/x");
  await (dir.sync as () => Promise<void>)();
  assert.deepEqual(log, ["dir synced"]);
  const bare = await (admittedFs(adm, { ...nodeBrokerFs, openDir: async () => fakeDir(log, Promise.resolve()) }).openDir as (p: string) => Promise<BrokerDir>)("/x");
  assert.equal(bare.sync, undefined, "a directory without sync stays without it, so a durable writer refuses up front");
  const real = await admittedFs(adm).open(fileURLToPath(import.meta.url), "read");
  assert.equal(typeof real.sync, "function");
  await real.close();
  await adm.settle();
});
