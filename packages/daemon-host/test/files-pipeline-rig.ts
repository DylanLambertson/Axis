// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The real daemon pipeline over the files handlers: real repositories, the served policy rows, a real audit log with the
// host's own payload allow-list, and connections by attestation "<actor>#<connection>#<clientKind>".
import type { TestContext } from "node:test";
import { AuditLog, openDatabase } from "@axis/audit";
import { Daemon, MemoryIdempotencyStore, memoryPair, protocolRegistry, type ContractRegistry, type Identity, type IdentityVerifier } from "@axis/daemon";
import { FilesCallLimit } from "../src/bindings/files-admission.js";
import type { BrokerFs } from "../src/bindings/files-fs.js";
import { createFilesService } from "../src/bindings/files.js";
import { createFilesAuditSink, createFilesHandlers } from "../src/handlers/files.js";
import { HOST_PAYLOAD_ALLOWLIST } from "../src/host.js";
import { InMemoryTrustRegistry, RuleTablePolicy } from "../src/index.js";
import type { PluginGrantReader } from "../src/policy/rule-table-policy.js";
import { Client } from "./approvals-rig.js";
import { world } from "./files-admission-rig.js";

export interface PipelineOptions {
  readonly fs?: BrokerFs;
  readonly plugins?: PluginGrantReader;
  /** The contract registry the daemon serves from; files handlers are registered only when it offers axis.files. */
  readonly registry?: ContractRegistry;
}
export const C = "axis.files";
/** The attestation is "<actor>#<connection>#<clientKind>". */
export const verifier: IdentityVerifier = {
  verify(att) {
    const [actor, conn, kind] = String(att).split("#") as [string, string, "desktop" | "web" | "plugin"];
    // A plugin identity is exactly what main mints for a plugin view: its own actor id, a p<n> window, a w<n> host, a project.
    if (kind === "plugin") return { connectionId: conn.padEnd(22, "_"), windowId: "p1", hostWindowId: "w1", workspaceId: "p", actorId: actor, actor: actor as Identity["actor"], trusted: true, clientKind: kind };
    return { connectionId: conn.padEnd(22, "_"), windowId: kind === "web" ? "web" : "win-1", actorId: `${actor}-id`, actor: actor as Identity["actor"], trusted: true, clientKind: kind };
  },
};

export function setup(t: TestContext, o: PipelineOptions = {}) {
  const w = world();
  const db = openDatabase(":memory:");
  const audit = new AuditLog(db, { payloadAllowlist: HOST_PAYLOAD_ALLOWLIST });
  const limit = new FilesCallLimit();
  const files = createFilesService({ journal: w.journal, limit, platform: "linux", uid: process.getuid?.(), ...(o.fs === undefined ? {} : { fs: o.fs }) });
  const trust = new InMemoryTrustRegistry();
  trust.set({ windowId: "win-1" }, true);
  const daemon = new Daemon({ identity: verifier, audit: { append: () => undefined }, registry: o.registry ?? protocolRegistry, idempotency: new MemoryIdempotencyStore(), policy: new RuleTablePolicy(trust, undefined, o.plugins) });
  if ((o.registry ?? protocolRegistry).versions(C).includes(1)) daemon.register(C, 1, createFilesHandlers({ files, audit: createFilesAuditSink(audit) }));
  const ports: { close(): void }[] = [];
  t.after(() => {
    daemon.stop();
    for (const p of ports) p.close();
  });
  const connect = async (att = "user#conn-1#desktop", offered: readonly string[] = [C]): Promise<Client> => {
    const { client, server } = memoryPair();
    ports.push(client);
    const c = new Client(client);
    daemon.accept(server, att);
    client.postMessage({ type: "hello", protocolVersions: [1], contracts: offered.map((id) => ({ id, versions: [1] })) });
    await c.until((m) => m.type !== undefined);
    return c;
  };
  const reveals = () => audit.list().filter((e) => e.action === "files.reveal");
  return { ...w, audit, limit, connect, reveals };
}
