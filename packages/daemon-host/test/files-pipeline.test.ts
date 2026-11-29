// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 5b (docs/design/files-contract.md sections 2, 3.5 and 5): axis.files/1 through the real daemon pipeline with the
// served policy rows: the user's desktop connection only (a plugin, a web client and a worker are denied by policy), the reveal
// row in the real audit log, and a root swapped during a slow read refused end to end. Linux only.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuditLog, openDatabase } from "@axis/audit";
import { Daemon, MemoryIdempotencyStore, memoryPair, protocolRegistry, type Identity, type IdentityVerifier } from "@axis/daemon";
import { filesMethods } from "@axis/protocol";
import { FilesCallLimit } from "../src/bindings/files-admission.js";
import { nodeBrokerFs, type BrokerFile, type BrokerFs } from "../src/bindings/files-fs.js";
import { createFilesService } from "../src/bindings/files.js";
import { composeFiles } from "../src/files-compose.js";
import { createFilesAuditSink, createFilesHandlers, FILES_PAYLOAD_ALLOWLIST } from "../src/handlers/files.js";
import { InMemoryTrustRegistry, RuleTablePolicy, WEB_ALLOWED } from "../src/index.js";
import { Client } from "./approvals-rig.js";
import { repo, skip, world } from "./files-admission-rig.js";

const C = "axis.files";
/** The attestation is "<actor>#<connection>#<clientKind>". */
const verifier: IdentityVerifier = {
  verify(att) {
    const [actor, conn, kind] = String(att).split("#") as [string, string, "desktop" | "web" | "plugin"];
    // A plugin identity is exactly what main mints for a plugin view: its own actor id, a p<n> window, a w<n> host, a project.
    if (kind === "plugin") return { connectionId: conn.padEnd(22, "_"), windowId: "p1", hostWindowId: "w1", workspaceId: "p", actorId: actor, actor: actor as Identity["actor"], trusted: true, clientKind: kind };
    return { connectionId: conn.padEnd(22, "_"), windowId: kind === "web" ? "web" : "win-1", actorId: `${actor}-id`, actor: actor as Identity["actor"], trusted: true, clientKind: kind };
  },
};

function setup(t: TestContext, fs?: BrokerFs) {
  const w = world();
  const db = openDatabase(":memory:");
  const audit = new AuditLog(db, { payloadAllowlist: { ...FILES_PAYLOAD_ALLOWLIST } });
  const limit = new FilesCallLimit();
  const files = createFilesService({ journal: w.journal, limit, platform: "linux", uid: process.getuid?.(), ...(fs === undefined ? {} : { fs }) });
  const trust = new InMemoryTrustRegistry();
  trust.set({ windowId: "win-1" }, true);
  const daemon = new Daemon({ identity: verifier, audit: { append: () => undefined }, registry: protocolRegistry, idempotency: new MemoryIdempotencyStore(), policy: new RuleTablePolicy(trust) });
  daemon.register(C, 1, createFilesHandlers({ files, audit: createFilesAuditSink(audit) }));
  const ports: { close(): void }[] = [];
  t.after(() => {
    daemon.stop();
    for (const p of ports) p.close();
  });
  const connect = async (att = "user#conn-1#desktop"): Promise<Client> => {
    const { client, server } = memoryPair();
    ports.push(client);
    const c = new Client(client);
    daemon.accept(server, att);
    client.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: C, versions: [1] }] });
    await c.until((m) => m.type !== undefined);
    return c;
  };
  const reveals = () => audit.list().filter((e) => e.action === "files.reveal");
  return { ...w, audit, limit, connect, reveals };
}
const P = { projectId: "p" };
const payloads = { list: { target: P, path: "" }, stat: { target: P, path: "f.txt" }, read: { target: P, path: "f.txt" } } as const;

test("the user's desktop connection lists, stats and reads; every answer passes the contract's response schema", { skip }, async (t) => {
  const s = setup(t);
  const user = await s.connect();
  for (const [m, payload] of Object.entries(payloads)) {
    const res = await user.call(C, m, payload);
    assert.equal(res.ok, true, `${m}: ${JSON.stringify(res.error)}`);
    assert.ok(filesMethods[m as keyof typeof filesMethods].response.safeParse(res.result).success, m);
  }
  assert.equal(s.limit.active, 0);
});

test("a plugin, a web client and a worker are denied every method by policy, before any admission", { skip }, async (t) => {
  const s = setup(t);
  for (const att of ["plugin:acme#conn-2#plugin", "user#conn-3#web", "agent:w1#conn-4#desktop"]) {
    const c = await s.connect(att);
    for (const [m, payload] of Object.entries(payloads)) {
      const res = await c.call(C, m, payload);
      assert.equal(res.error?.code, "E_POLICY_DENIED", `${att} ${m}`);
    }
  }
  assert.equal([...WEB_ALLOWED].some((k) => k.startsWith("axis.files/")), false);
  assert.equal(s.limit.active, 0, "no call was admitted");
});

test("a sensitive read: refused without reveal; with it, one reveal row in the real audit log, ids and the rule only", { skip }, async (t) => {
  const s = setup(t);
  writeFileSync(join(s.a.path, ".env"), "TOKEN=abc");
  const user = await s.connect();
  const plain = await user.call(C, "read", { target: P, path: ".env" });
  assert.deepEqual([plain.error?.code, plain.error?.details], ["E_CONFLICT", { reason: "sensitive" }]);
  assert.equal(s.reveals().length, 0);
  const shown = await user.call(C, "read", { target: P, path: ".env", reveal: true });
  assert.equal((shown.result as { text?: string } | undefined)?.text, "TOKEN=abc");
  const rows = s.reveals();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.target, "project:p");
  assert.deepEqual(Object.keys(rows[0]?.payload as object).sort(), ["connectionId", "rule"]);
  assert.equal((rows[0]?.payload as { rule: string }).rule, "env-file");
  assert.ok(!JSON.stringify(rows[0]).includes(".env") && !JSON.stringify(rows[0]).includes("TOKEN"), "no path and no content in the row");
});

test("a root replaced by another repository during a slow read is refused end to end, with nothing read in the answer", { skip }, async (t) => {
  let swap: (() => void) | undefined;
  const fs: BrokerFs = {
    ...nodeBrokerFs,
    open: async (p, m): Promise<BrokerFile> => {
      const f = await nodeBrokerFs.open(p, m);
      return { ...f, read: async (max: number) => (swap?.(), (swap = undefined), await new Promise((r) => setTimeout(r, 20)), f.read(max)), stat: () => f.stat(), fdPath: () => f.fdPath(), close: () => f.close() };
    },
  };
  const s = setup(t, fs);
  swap = () => {
    renameSync(s.a.path, `${s.a.path}.aside`);
    repo("A", s.root, "REPO-B");
  };
  const user = await s.connect();
  const res = await user.call(C, "read", payloads.read);
  assert.deepEqual([res.error?.code, res.error?.details], ["E_NOT_FOUND", { reason: "not_found" }]);
  assert.ok(!JSON.stringify(res).includes("REPO"), "neither repository's bytes");
  assert.equal(s.limit.active, 0);
});

test("the composition serves axis.files/1 only on Linux", () => {
  const all = composeFiles({ platform: "darwin" as NodeJS.Platform, contracts: undefined as readonly string[] | undefined }).contracts ?? [];
  assert.equal(all.includes("axis.files"), false);
  assert.ok(all.includes("axis.review"), "and drops nothing else");
  assert.deepEqual(composeFiles({ platform: "win32" as NodeJS.Platform, contracts: ["axis.files", "axis.git"] }).contracts, ["axis.git"]);
  const kept = { platform: "linux" as NodeJS.Platform, contracts: ["axis.files"] };
  assert.equal(composeFiles(kept), process.platform === "linux" ? kept : composeFiles(kept), "unchanged where it holds");
});
