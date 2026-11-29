// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 5b (docs/design/files-contract.md sections 2, 3.7 and 3.8): through the real pipeline: an untrusted project read
// exactly like a trusted one, a plugin with every grant still denied, the contract unserved where it is not composed, a hung
// call answered at its timeout while its slot stays charged, the per-project and daemon-wide call limits, and no files route
// from the composer, messaging or CLI code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { protocolRegistry, type ContractRegistry } from "@axis/daemon";
import { nodeBrokerFs, type BrokerFile, type BrokerFs } from "../src/bindings/files-fs.js";
import { RULES } from "../src/index.js";
import { repo, skip } from "./files-admission-rig.js";
import { C, setup } from "./files-pipeline-rig.js";

const P = { projectId: "p" };

test("an untrusted project is read like a trusted one: the same sensitive refusal, the same one reveal row, its row untouched", { skip }, async (t) => {
  const s = setup(t);
  const row = { ...s.a, trusted: false };
  s.projects.set("p", row);
  writeFileSync(join(s.a.path, ".env"), "K=V");
  const user = await s.connect();
  assert.equal(((await user.call(C, "read", { target: P, path: "f.txt" })).result as { text: string }).text, "REPO-A");
  assert.deepEqual((await user.call(C, "read", { target: P, path: ".env" })).error?.details, { reason: "sensitive" });
  assert.equal(((await user.call(C, "read", { target: P, path: ".env", reveal: true })).result as { text: string }).text, "K=V");
  assert.equal(s.reveals().length, 1);
  assert.deepEqual(Object.keys(s.reveals()[0]?.payload as object).sort(), ["connectionId", "rule"], "the host's own allow-list keeps both keys");
  assert.equal(s.projects.get("p"), row);
  assert.equal(row.trusted, false, "files never changes the trust row");
  for (const m of ["list", "stat", "read"]) assert.deepEqual(RULES[`axis.files/1.${m}`], { tier: m === "read" ? 1 : 0, actors: ["user"], trust: "none" }, m);
});

test("a plugin granted every permission is still denied every files method", { skip }, async (t) => {
  const everything = { state: () => ({ enabled: true, permissions: ["agents.read", "messages.send", "tasks.read", "tasks.write", "pages.read", "pages.write", "runs.start", "files.read"] }) };
  const s = setup(t, { plugins: everything });
  const c = await s.connect("plugin:acme#conn-2#plugin");
  for (const [m, payload] of [["list", { target: P, path: "" }], ["stat", { target: P, path: "f.txt" }], ["read", { target: P, path: "f.txt" }]] as const) {
    assert.equal((await c.call(C, m, payload)).error?.code, "E_POLICY_DENIED", m);
  }
  assert.equal(s.limit.active, 0);
});

test("where the composition drops axis.files, hello leaves it out and every method answers E_METHOD_NOT_FOUND, the session intact", { skip }, async (t) => {
  const without: ContractRegistry = { lookup: (c, v, m) => (c === C ? undefined : protocolRegistry.lookup(c, v, m)), versions: (c) => (c === C ? [] : protocolRegistry.versions(c)) };
  const s = setup(t, { registry: without });
  // The shell offers every contract it knows; the welcome keeps the ones served.
  const user = await s.connect("user#conn-1#desktop", [C, "axis.review"]);
  const welcome = user.all.find((m) => m.type === "welcome") as { contracts?: Array<{ id: string }> } | undefined;
  assert.deepEqual(welcome?.contracts?.map((c) => c.id), ["axis.review"]);
  for (const m of ["list", "stat", "read"]) assert.equal((await user.call(C, m, { target: P, path: "f.txt" })).error?.code, "E_METHOD_NOT_FOUND", m);
  assert.equal((await user.call(C, "read", { target: P, path: "f.txt" })).error?.code, "E_METHOD_NOT_FOUND", "the connection still answers");
});

function hungOpens(): { fs: BrokerFs; release(): void } {
  let release = (): void => undefined;
  const gate = new Promise<void>((r) => (release = r));
  return { fs: { ...nodeBrokerFs, open: async (p, m): Promise<BrokerFile> => (await gate, nodeBrokerFs.open(p, m)) }, release: () => release() };
}

test("a hung call is answered at its timeout, its slot stays charged until the file system returns, then it settles", { skip }, async (t) => {
  const hung = hungOpens();
  const s = setup(t, hung);
  const user = await s.connect();
  user.port.postMessage({ v: 1, id: "slow", contract: C, contractVersion: 1, method: "read", payload: { target: P, path: "f.txt" }, timeoutMs: 100 });
  const answer = await user.until((m) => m.id === "slow");
  assert.equal((answer as { error?: { code: string } }).error?.code, "E_TIMEOUT");
  assert.equal(s.limit.active, 1, "the stuck open still holds its slot");
  hung.release();
  for (let i = 0; i < 100 && s.limit.active > 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.limit.active, 0);
});

test("one project holds at most 8 calls and the daemon at most 32: the 9th and the 33rd are refused at once", { skip }, async (t) => {
  const hung = hungOpens();
  const s = setup(t, hung);
  for (const id of ["q1", "q2", "q3", "q4"]) s.projects.set(id, repo(id, s.root));
  const conns = await Promise.all([s.connect("user#conn-a#desktop"), s.connect("user#conn-b#desktop"), s.connect("user#conn-c#desktop")]);
  const pending: Array<Promise<unknown>> = [];
  let n = 0;
  for (const id of ["p", "q1", "q2", "q3"]) for (let i = 0; i < 8; i++) pending.push((conns[n++ % 3] as (typeof conns)[number]).call(C, "read", { target: { projectId: id }, path: "f.txt" }));
  for (let i = 0; i < 200 && s.limit.active < 32; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.limit.active, 32);
  const ninth = await (conns[0] as (typeof conns)[number]).call(C, "read", { target: P, path: "f.txt" });
  assert.equal((ninth as { error?: { code: string } }).error?.code, "E_UNAVAILABLE", "a 9th call for one project");
  const extra = await (conns[1] as (typeof conns)[number]).call(C, "read", { target: { projectId: "q4" }, path: "f.txt" });
  assert.equal((extra as { error?: { code: string } }).error?.code, "E_UNAVAILABLE", "the 33rd call daemon-wide, for a fresh project");
  hung.release();
  const done = (await Promise.all(pending)) as Array<{ ok?: boolean }>;
  assert.ok(done.every((d) => d.ok === true));
  assert.equal(s.limit.active, 0);
});

test("no composer, messaging or CLI code reaches the files service or names the contract", () => {
  const src = fileURLToPath(new URL("../../src/", import.meta.url)); // decoded: a checkout path may hold a space
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : n.endsWith(".ts") ? [join(dir, n)] : []));
  const callers = [...files(join(src, "composer")), ...files(join(src, "messages")), ...files(join(src, "runs")), ...readdirSync(join(src, "bindings")).filter((n) => /^agent/.test(n)).map((n) => join(src, "bindings", n))];
  assert.ok(callers.length > 10);
  for (const f of callers) assert.doesNotMatch(readFileSync(f, "utf8"), /files-(admission|fs|wire)\.js|bindings\/files\.js|handlers\/files\.js|axis\.files/, f);
});
