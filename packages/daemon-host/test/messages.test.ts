// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inboundMessageSchema, outboundMessageSchema } from "../src/index.js";

const chal = "A".repeat(43);
const proof = "p".repeat(32);
const head = { seq: 3, hash: "a".repeat(64) };

const inbound: Record<string, unknown> = {
  init: { type: "init", config: { dataDir: "/x" } },
  connect: { type: "connect", cid: "conn-0001", attestation: { identity: { actor: "user" }, issuedAt: 1, mac: "m".repeat(43) } },
  "anchor.result": { type: "anchor.result", requestId: "r1", anchor: head },
  "anchor.result (none)": { type: "anchor.result", requestId: "r1", anchor: null },
  "anchor.ack": { type: "anchor.ack", seq: 3 },
  "native.result": { type: "native.result", challengeId: chal, proof, confirmed: true, windowId: "win-1" },
  "trust.result": { type: "trust.result", requestId: "r2", trusted: false },
  "trust.set": { type: "trust.set", windowId: "win-1", trusted: true },
  "settings.result": { type: "settings.result", requestId: "r3", key: "axis.git.runHooks", value: true },
  "projects.inspect": { type: "projects.inspect", requestId: "r5", path: "/work/repo" },
  "projects.register": { type: "projects.register", requestId: "r4", path: "/work/repo", commonDir: "/work/repo/.git", gitDirId: "64768:131073", trusted: true },
  "projects.trust": { type: "projects.trust", requestId: "r6", projectId: "p-1", path: "/work/repo", commonDir: "/work/repo/.git", gitDirId: "64768:131073", trusted: true },
  "projects.trust (revoke)": { type: "projects.trust", requestId: "r6", projectId: "p-1", path: "/work/repo", trusted: false },
  "projects.describe": { type: "projects.describe", requestId: "r7", projectId: "p-1" },
  shutdown: { type: "shutdown" },
  "window.gone": { type: "window.gone", windowId: "w12", epoch: 1 },
};

test("every inbound message of the design table parses, and a stray key refuses it", () => {
  for (const [name, msg] of Object.entries(inbound)) {
    assert.equal(inboundMessageSchema.safeParse(msg).success, true, name);
    assert.equal(inboundMessageSchema.safeParse({ ...(msg as object), extra: 1 }).success, false, `${name} + extra`);
  }
});

test("inbound refusals: unknown type, bad ids, relative path, unknown setting, bad anchor", () => {
  const bad: unknown[] = [
    { type: "nope" }, {}, null, "shutdown", [],
    { ...(inbound["trust.result"] as object), requestId: "has space" },
    { ...(inbound["projects.register"] as object), path: "relative/dir" },
    { ...(inbound["projects.register"] as object), path: "/a\0b" },
    { ...(inbound["projects.register"] as object), commonDir: undefined },
    { ...(inbound["projects.register"] as object), commonDir: "rel/.git" },
    { ...(inbound["projects.inspect"] as object), path: "relative" },
    { ...(inbound["projects.trust"] as object), commonDir: undefined },
    { ...(inbound["projects.trust"] as object), gitDirId: undefined },
    { ...(inbound["projects.register"] as object), gitDirId: undefined },
    { ...(inbound["projects.register"] as object), gitDirId: "1:2:3" },
    { ...(inbound["projects.describe"] as object), projectId: "has space" },
    { ...(inbound["projects.describe"] as object), path: "/p" },
    { ...(inbound["projects.trust (revoke)"] as object), commonDir: "/work/repo/.git" },
    { ...(inbound["projects.trust"] as object), projectId: "has space" },
    { ...(inbound["settings.result"] as object), key: "axis.other" },
    { ...(inbound["anchor.result"] as object), anchor: { seq: 0, hash: "a".repeat(64) } },
    { ...(inbound["anchor.ack"] as object), seq: 1.5 },
    { ...(inbound["native.result"] as object), challengeId: "short" },
    { ...(inbound["connect"] as object), cid: "x" },
    // window.gone names a code window only (PV-K2 K2-g4a): not a plugin view, not a free id, nothing else.
    { type: "window.gone" },
    { type: "window.gone", windowId: "p12", epoch: 1 },
    { type: "window.gone", windowId: "win-1", epoch: 1 },
    { type: "window.gone", windowId: "w", epoch: 1 },
    { type: "window.gone", windowId: "w12345678901", epoch: 1 },
    { type: "window.gone", windowId: " w1", epoch: 1 },
    { type: "window.gone", windowId: 12, epoch: 1 },
    { ...(inbound["connect"] as object), attestation: { identity: {}, issuedAt: -1, mac: "m".repeat(43) } },
  ];
  for (const b of bad) assert.equal(inboundMessageSchema.safeParse(b).success, false, JSON.stringify(b)?.slice(0, 60));
});

test("outbound messages: the design table parses; free text and non-closed codes do not", () => {
  const ok: unknown[] = [
    { type: "ready", protocolVersion: 1, contracts: ["axis.audit"] },
    { type: "ready", protocolVersion: 1, contracts: [], degraded: "behind_anchor" },
    { type: "anchor.get", requestId: "r1" },
    { type: "anchor.put", ...head },
    { type: "native.confirm", challengeId: chal, proof, windowId: "win-1", summary: "Push axis/x" },
    { type: "trust.check", requestId: "r1", windowId: "w", workspaceId: "ws", projectId: "p", projectPath: "/w/r" },
    { type: "trust.check", requestId: "r1", windowId: "w", projectId: "p", projectPath: "/w/r" },
    { type: "trust.check", requestId: "r1", windowId: "w", projectId: "p", projectPath: "/w/r", windowEpoch: 3 },
    { type: "settings.get", requestId: "r1", key: "axis.cliAgents" },
    { type: "projects.result", requestId: "r1", ok: true, projectId: "p1" },
    { type: "projects.result", requestId: "r1", ok: false, code: "E_CONFLICT", reason: "nested_project" },
    { type: "projects.inspected", requestId: "r1", ok: true, commonDir: "/w/r/.git", gitDirId: "1:2", remoteKnown: true, remote: { name: "origin", url: "https://h/x.git" }, remotes: 1 },
    { type: "projects.inspected", requestId: "r1", ok: true, commonDir: "/w/r/.git", gitDirId: "1:2", registered: { projectId: "p-1", trusted: false }, remoteKnown: false, remote: null, remotes: 0 },
    { type: "projects.inspected", requestId: "r1", ok: false, code: "E_INVALID_ARGUMENT", reason: "not_a_repository" },
    { type: "projects.described", requestId: "r1", ok: true, name: "shop", path: "/w/r", trusted: false },
    { type: "projects.described", requestId: "r1", ok: false, code: "E_NOT_FOUND" },
    { type: "fatal", code: "E_INTERNAL" },
    { type: "log", level: "info", event: "host.ready", fields: { count: 1 } },
  ];
  for (const m of ok) assert.equal(outboundMessageSchema.safeParse(m).success, true, JSON.stringify(m));
  const bad: unknown[] = [
    { type: "ready", protocolVersion: 1, contracts: [], degraded: "Free text with spaces" },
    { type: "fatal", code: "E_MADE_UP" },
    { type: "projects.result", requestId: "r1", ok: false, code: "E_NOPE" },
    { type: "projects.described", requestId: "r1", ok: false, code: "E_NOT_FOUND", projectId: "p-1" },
    { type: "projects.described", requestId: "r1", ok: true, name: "shop", path: "rel", trusted: false },
    { type: "trust.check", requestId: "r1", windowId: "w", projectId: "p" },
    { type: "trust.check", requestId: "r1", windowId: "w", projectId: "p", projectPath: "rel/r" },
    ...[0, -1, 1.5, "3"].map((windowEpoch) => ({ type: "trust.check", requestId: "r1", windowId: "w", projectId: "p", projectPath: "/w/r", windowEpoch })),
    { type: "projects.inspected", requestId: "r1", ok: true, commonDir: "/w/r/.git", gitDirId: "1:2", remoteKnown: true, remote: { name: "origin", url: "https://h/\u202ex" }, remotes: 1 },
    { type: "projects.inspected", requestId: "r1", ok: true, commonDir: "/w/r/.git", gitDirId: "1:2", remoteKnown: true, remote: null, remotes: 65 },
    { type: "projects.inspected", requestId: "r1", ok: true, commonDir: "/w/r/.git", gitDirId: "1:2", remoteKnown: true, remote: null, remotes: 0, path: "/leak" },
    { type: "native.confirm", challengeId: chal, proof, windowId: "w", summary: "multi\nline" },
    { type: "log", level: "info", event: "Host Ready" },
    { type: "log", level: "info", event: "x", fields: { nested: { a: 1 } } },
  ];
  for (const m of bad) assert.equal(outboundMessageSchema.safeParse(m).success, false, JSON.stringify(m));
});
