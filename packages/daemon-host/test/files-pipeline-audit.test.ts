// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 5b review fold: the host's own files assembly (`createFilesServing`) through the real pipeline: a reveal whose
// audit row cannot be written returns nothing read, each row notes the anchor schedule, the per-project limit with the
// global slots free, the plugin deny prefix on its own, and the platform half of the serving predicate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { nodeBrokerFs, type BrokerFile, type BrokerFs } from "../src/bindings/files-fs.js";
import { servesFiles } from "../src/files-compose.js";
import { PLUGIN_METHOD_SETS } from "../src/policy/plugin-rules.js";
import { repo, skip } from "./files-admission-rig.js";
import { C, setup } from "./files-pipeline-rig.js";

const P = { projectId: "p" };

test("a reveal whose audit row cannot be written fails closed with nothing read; every written row notes the anchor schedule", { skip }, async (t) => {
  const ok = setup(t);
  writeFileSync(join(ok.a.path, ".env"), "TOKEN=abc");
  const user = await ok.connect();
  await user.call(C, "read", { target: P, path: ".env", reveal: true });
  assert.equal(ok.reveals().length, 1);
  assert.equal(ok.noteWrites(), 1, "the host's writer is told of the row");
  const failing = setup(t, { failAudit: true });
  writeFileSync(join(failing.a.path, ".env"), "TOKEN=abc");
  const u2 = await failing.connect();
  const res = await u2.call(C, "read", { target: P, path: ".env", reveal: true });
  assert.equal(res.error?.code, "E_INTERNAL");
  assert.ok(!JSON.stringify(res).includes("TOKEN"), "no byte of the file");
  assert.equal(failing.noteWrites(), 0);
  assert.equal(((await u2.call(C, "read", { target: P, path: "f.txt" })).result as { text: string }).text, "REPO-A", "an ordinary read writes no row");
});

test("the per-project limit holds with the daemon-wide slots free: the 9th call for one project is refused, another project's is admitted", { skip }, async (t) => {
  let release = (): void => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const fs: BrokerFs = { ...nodeBrokerFs, open: async (p, m): Promise<BrokerFile> => (await gate, nodeBrokerFs.open(p, m)) };
  const s = setup(t, { fs });
  s.projects.set("q1", repo("q1", s.root));
  const user = await s.connect();
  const pending = Array.from({ length: 8 }, () => user.call(C, "read", { target: P, path: "f.txt" }));
  for (let i = 0; i < 200 && s.limit.active < 8; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.limit.active, 8);
  assert.equal((await user.call(C, "read", { target: P, path: "f.txt" })).error?.code, "E_UNAVAILABLE", "a 9th for p, with 24 global slots free");
  const other = user.call(C, "read", { target: { projectId: "q1" }, path: "f.txt" });
  for (let i = 0; i < 200 && s.limit.active < 9; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.limit.active, 9, "q1 was admitted");
  release();
  assert.ok((await Promise.all([...pending, other])).every((a) => a.ok === true));
});

test("the deny prefix alone stops a plugin: files methods put into its granted set are still denied by policy", { skip }, async (t) => {
  const sets = { ...PLUGIN_METHOD_SETS, "files.read": [...(PLUGIN_METHOD_SETS["files.read"] ?? []), "axis.files/1.list", "axis.files/1.stat", "axis.files/1.read"] };
  const s = setup(t, { sets, plugins: { state: () => ({ enabled: true, permissions: ["files.read"] }) } });
  const c = await s.connect("plugin:acme#conn-2#plugin");
  for (const [m, payload] of [["list", { target: P, path: "" }], ["stat", { target: P, path: "f.txt" }], ["read", { target: P, path: "f.txt" }]] as const) {
    assert.equal((await c.call(C, m, payload)).error?.code, "E_POLICY_DENIED", m);
  }
});

test("the serving predicate needs the process itself on Linux, not only the configured platform", () => {
  const real = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  try {
    Object.defineProperty(process, "platform", { value: "darwin" });
    assert.equal(servesFiles("linux"), false);
  } finally {
    Object.defineProperty(process, "platform", real);
  }
  assert.equal(servesFiles("darwin"), false);
  assert.equal(servesFiles("linux"), process.platform === "linux");
});
