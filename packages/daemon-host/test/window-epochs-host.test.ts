// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2 review S2 (the reviewer's repro, as assertions), on the real composed host with identities signed as main signs them:
// after window.gone { w5, epoch 1 } the epoch-1 connection is closed, a connect signed with the ended epoch is refused at accept,
// the next epoch is served, and another window's and an epoch-less (Code OSS) connection are untouched.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { test } from "node:test";
import type { ElectronPortLike } from "@axis/daemon";
import type { GitRunner } from "@axis/git-ops";
import { composeDaemonHost, type ComposeOptions, type PtyPort } from "../src/index.js";
import { signMainAttestation } from "../src/main/attest-sign.js";
import { hostFixture } from "../testing/host-fixture.js";
import { Client } from "./approvals-rig.js";

const pty: PtyPort = { spawn: () => Promise.reject(new Error("unused")) };
const runner: GitRunner = { run: () => Promise.reject(new Error("unused")) };
const snapshotter: NonNullable<ComposeOptions["snapshotter"]> = () => ({ before: () => Promise.resolve(), after: () => Promise.resolve({ drift: false }) });
const hmac = (key: Uint8Array, text: string): Uint8Array => new Uint8Array(createHmac("sha256", key).update(text, "utf8").digest());
function electronLike(p: MessagePort): ElectronPortLike {
  return {
    on(event: "message" | "close", listener: (...args: unknown[]) => void) {
      if (event === "message") p.on("message", (data: unknown) => listener({ data, ports: [] }));
      else p.on("close", () => listener());
      return this;
    },
    postMessage: (m: unknown) => p.postMessage(m),
    start: () => p.start(),
    close: () => p.close(),
  } as ElectronPortLike;
}

test("window.gone closes the ended epoch's connection and refuses a connect signed with it", async () => {
  const fix = hostFixture();
  const { control: _control, ...ports } = fix.ports as typeof fix.ports & { control: unknown };
  let onPort: ((data: unknown, port: ElectronPortLike) => void) | undefined;
  const composed = composeDaemonHost({
    config: fix.config, control: fix.client, ports, pty, ptyGitRunner: runner, snapshotter, process: new EventEmitter(), exit: () => undefined,
    portSource: { onPort: (h) => ((onPort = h), () => undefined) },
  });
  const open: MessagePort[] = [];
  const connect = async (windowId: string, windowEpoch?: number): Promise<Client> => {
    const { port1, port2 } = new MessageChannel();
    open.push(port1);
    const identity = { connectionId: randomBytes(16).toString("base64url"), windowId, actorId: "local-user", actor: "user" as const, trusted: false, clientKind: "desktop" as const, ...(windowEpoch === undefined ? {} : { windowEpoch }) };
    (onPort as (data: unknown, port: ElectronPortLike) => void)({ type: "connect", attestation: signMainAttestation(hmac, fix.config.attestationKey, identity, Date.now()) }, electronLike(port2));
    const c = new Client(port1 as never);
    await c.hello();
    return c;
  };
  const served = async (c: Client): Promise<boolean> => {
    try {
      const r = await c.call("axis.approvals", "pending", {});
      return (r as { ok?: boolean }).ok === true;
    } catch {
      return false;
    }
  };
  try {
    await composed.start();
    const old = await connect("w5", 1);
    const other = await connect("w6", 1);
    const legacy = await connect("w5");
    assert.equal(await served(old), true, "served before the end");
    fix.peer.send({ type: "window.gone", windowId: "w5", epoch: 1 });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await served(old), false, "the ended epoch's connection is closed");
    const late = await connect("w5", 1);
    assert.equal(late.all[0]?.type, "hello-rejected", "a connect signed with the ended epoch is refused at accept");
    const next = await connect("w5", 2);
    assert.equal(next.all[0]?.type, "welcome");
    assert.equal(await served(next), true, "the next lifetime is served");
    assert.equal(await served(other), true, "another window is untouched");
    assert.equal(await served(legacy), true, "an epoch-less identity keeps today's behaviour");
  } finally {
    for (const p of open) p.close();
    await composed.stop?.();
  }
});

// Review 2 N1 (the reviewer's R2-F and R2-G): the ended-epoch check runs in the same synchronous block as the registration, so the
// guarantee holds however window.gone is delivered. Mutants: X1 a macrotask between the check and the registration; X2 the admit
// check removed.
function rawRig() {
  const fix = hostFixture();
  const { control: _control, ...ports } = fix.ports as typeof fix.ports & { control: unknown };
  let onPort: ((data: unknown, port: ElectronPortLike) => void) | undefined;
  const composed = composeDaemonHost({
    config: fix.config, control: fix.client, ports, pty, ptyGitRunner: runner, snapshotter, process: new EventEmitter(), exit: () => undefined,
    portSource: { onPort: (h) => ((onPort = h), () => undefined) },
  });
  const open: MessagePort[] = [];
  /** Deliver the connect synchronously (accept runs now); the hello is sent by the caller. */
  const raw = (windowId: string, windowEpoch?: number): Client => {
    const { port1, port2 } = new MessageChannel();
    open.push(port1);
    const identity = { connectionId: randomBytes(16).toString("base64url"), windowId, actorId: "local-user", actor: "user" as const, trusted: false, clientKind: "desktop" as const, ...(windowEpoch === undefined ? {} : { windowEpoch }) };
    (onPort as (data: unknown, port: ElectronPortLike) => void)({ type: "connect", attestation: signMainAttestation(hmac, fix.config.attestationKey, identity, Date.now()) }, electronLike(port2));
    return new Client(port1 as never);
  };
  const connect = async (windowId: string, windowEpoch?: number): Promise<Client> => {
    const c = raw(windowId, windowEpoch);
    await c.hello();
    return c;
  };
  const served = async (c: Client): Promise<boolean> => {
    try {
      const r = await Promise.race([c.call("axis.approvals", "pending", {}), new Promise((res) => setTimeout(() => res({ timeout: true }), 3000))]);
      return (r as { ok?: boolean }).ok === true;
    } catch {
      return false;
    }
  };
  const gone = (windowId: string, epoch: number) => fix.peer.send({ type: "window.gone", windowId, epoch });
  const settle = () => new Promise((r) => setTimeout(r, 150));
  const done = async () => { for (const p of open) p.close(); await composed.stop?.(); };
  return { composed, raw, connect, served, gone, settle, done };
}

test("R2-F: window.gone as the NEXT macrotask after the connect closes the just-accepted session", async () => {
  const r = rawRig();
  try {
    await r.composed.start();
    const c = r.raw("w5", 1);
    setImmediate(() => r.gone("w5", 1));
    c.port.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: "axis.approvals", versions: [1] }] });
    await r.settle();
    assert.equal(await r.served(c), false, "accepted then closed by the next-task window.gone");
  } finally {
    await r.done();
  }
});

test("R2-G: window.gone delivered as a MICROTASK right after the connect: the session is never served", async () => {
  const r = rawRig();
  try {
    await r.composed.start();
    const c = r.raw("w5", 1);
    r.gone("w5", 1);
    c.port.postMessage({ type: "hello", protocolVersions: [1], contracts: [{ id: "axis.approvals", versions: [1] }] });
    await r.settle();
    assert.equal(await r.served(c), false, "X2: refused at the registration, whatever the delivery order");
  } finally {
    await r.done();
  }
});
