// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3b case (b), on the real composed host: a trust-gated tier-4 call on a registered but UNTRUSTED project is refused with the
// method's own E_CONFLICT untrusted_project BEFORE any challenge, so main is never asked for a native
// dialog; the same call on a trusted project does reach main's dialog (the positive control). A retry that carries the issued
// approval after the project's trust was revoked is refused the same way, before the spend. Mutants: the pre-check removed.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { test } from "node:test";
import type { ElectronPortLike } from "@axis/daemon";
import type { GitRunner } from "@axis/git-ops";
import { composeDaemonHost, type ComposeOptions, type PtyPort } from "../src/index.js";
import { signMainAttestation } from "../src/main/attest-sign.js";
import { hostFixture } from "../testing/host-fixture.js";
import { createGitFixture, gitSkipReason } from "../testing/git-fixture.js";
import { Client, newKey } from "./approvals-rig.js";

const POSIX = process.platform !== "win32" && typeof process.getuid === "function";
const pty: PtyPort = { spawn: () => Promise.reject(new Error("unused")) };
const runner: GitRunner = { run: async () => ({ code: 0, stdout: "", stderr: "" }) };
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
function repo(root: string, name: string): string {
  const p = join(root, name);
  mkdirSync(join(p, ".git", "objects"), { recursive: true });
  mkdirSync(join(p, ".git", "refs"));
  writeFileSync(join(p, ".git", "HEAD"), "ref: refs/heads/main\n");
  return realpathSync(p);
}

test("tasks.start on an untrusted project or from a revoked window is refused before any dialog, and on the approval's retry; a trusted one reaches main's dialog", { skip: POSIX ? (gitSkipReason() ?? false) : "POSIX uid is needed" }, async () => {
  const fix = hostFixture();
  // The trusted project is a real repository: its worker needs a real home workspace (a call the handler would refuse for an
  // unknown worker draws no dialog, so the positive control needs a worker it would use).
  const gfx = createGitFixture();
  // Main's half of T3 (trust.check) for the worktree and the worker's home: the window is live.
  fix.peer.onMessage((raw) => {
    const m = raw as Record<string, unknown>;
    if (m["type"] === "trust.check") fix.peer.send({ type: "trust.result", requestId: m["requestId"], trusted: true });
  });
  // The repositories live outside the host's data base (dirname(dataDir) is an excluded root).
  const repos = mkdtempSync(join(tmpdir(), "axis-precheck-repos-"));
  const { control: _control, ...ports } = fix.ports as typeof fix.ports & { control: unknown };
  let onPort: ((data: unknown, port: ElectronPortLike) => void) | undefined;
  const composed = composeDaemonHost({
    config: fix.config, control: fix.client, ports, pty, ptyGitRunner: runner, snapshotter, process: new EventEmitter(), exit: () => undefined,
    portSource: { onPort: (h) => ((onPort = h), () => undefined) },
  });
  const open: MessagePort[] = [];
  const answer = async (type: string, requestId: string): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 2000; i++) {
      const m = fix.sent.find((x) => x["type"] === type && x["requestId"] === requestId);
      if (m !== undefined) return m;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no ${type} ${requestId}`);
  };
  const register = async (path: string, trusted: boolean, n: string): Promise<string> => {
    fix.peer.send({ type: "projects.inspect", requestId: `i-${n}`, path });
    const i = await answer("projects.inspected", `i-${n}`);
    assert.equal(i["ok"], true, JSON.stringify(i));
    fix.peer.send({ type: "projects.register", requestId: `r-${n}`, path, commonDir: i["commonDir"], gitDirId: i["gitDirId"], trusted });
    const r = await answer("projects.result", `r-${n}`);
    assert.equal(r["ok"], true, JSON.stringify(r));
    return r["projectId"] as string;
  };
  try {
    await composed.start();
    const { port1, port2 } = new MessageChannel();
    open.push(port1);
    const identity = { connectionId: randomBytes(16).toString("base64url"), windowId: "w1", actorId: "local-user", actor: "user" as const, trusted: false, clientKind: "desktop" as const, windowEpoch: 1 };
    (onPort as (data: unknown, port: ElectronPortLike) => void)({ type: "connect", attestation: signMainAttestation(hmac, fix.config.attestationKey, identity, Date.now()) }, electronLike(port2));
    const c = new Client(port1 as never);
    await c.hello();
    const dialogs = (): number => fix.sent.filter((m) => m["type"] === "native.confirm").length;
    const reasonOf = (m: { error?: { details?: unknown } }): unknown => (m.error?.details as { reason?: string } | undefined)?.reason;
    const send = async (payload: Record<string, unknown>, key: string) => {
      const before = dialogs();
      const out = await c.call("axis.tasks", "start", payload, key);
      await new Promise((r) => setTimeout(r, 200));
      return { out, dialogs: dialogs() - before };
    };
    const startOn = async (projectId: string, n: string, worker = "w-none") => {
      const task = await c.call("axis.tasks", "create", { projectId, title: `T ${n}`, body: "do it" }, newKey());
      assert.equal(task.ok, true, JSON.stringify(task));
      const payload = { taskId: (task.result as { task: { taskId: string } }).task.taskId, worker, seq: 1, promptDigest: "a".repeat(64) };
      const key = newKey();
      return { ...(await send(payload, key)), payload, key };
    };
    const untrustedProject = await register(repo(repos, "untrusted"), false, "u");
    const u = await startOn(untrustedProject, "u");
    assert.deepEqual([u.out.error?.code, reasonOf(u.out)], ["E_CONFLICT", "untrusted_project"], JSON.stringify(u.out));
    assert.equal(u.dialogs, 0, "no native dialog for a call that cannot succeed");
    const trustedPath = realpathSync(gfx.repo);
    const trustedProject = await register(trustedPath, true, "t");
    const ws = await c.call("axis.worktrees", "create", { projectId: trustedProject, name: "Worker home" }, newKey());
    assert.equal(ws.ok, true, JSON.stringify(ws));
    const made = await c.call("axis.agents", "create", { projectId: trustedProject, name: "Planner", launch: { kind: "composer", connection: "conn", modelId: "m", mode: "agent" }, home: { existing: (ws.result as { id: string }).id } }, newKey());
    assert.equal(made.ok, true, JSON.stringify(made));
    const t = await startOn(trustedProject, "t", (made.result as { agent: { id: string } }).agent.id);
    assert.equal(t.out.error?.code, "E_APPROVAL_REQUIRED", `positive control: ${JSON.stringify(t.out)}`);
    assert.equal(t.dialogs, 1, "the trusted project's call does reach main's dialog");
    // The retry path: the approval was issued, then the project's trust was revoked. The retry carrying it is refused untrusted
    // by the pre-check, before the spend (positive control: the same retry before the revoke is not refused untrusted).
    const challengeId = (t.out.error?.details as { challenge: { challengeId: string } }).challenge.challengeId;
    const early = await send({ ...t.payload, approval: { challengeId } }, t.key);
    assert.notEqual(reasonOf(early.out), "untrusted_project", `positive control: ${JSON.stringify(early.out)}`);
    fix.peer.send({ type: "projects.trust", requestId: "rv-t", projectId: trustedProject, path: trustedPath, trusted: false });
    assert.equal((await answer("projects.result", "rv-t"))["ok"], true);
    const retried = await send({ ...t.payload, approval: { challengeId } }, t.key);
    assert.deepEqual([retried.out.error?.code, reasonOf(retried.out)], ["E_CONFLICT", "untrusted_project"], JSON.stringify(retried.out));
    assert.equal(retried.dialogs, 0);
    // A window-wide revoke (main's trust.set) is refused earlier still, by the policy step (rule-table-policy #trustOk), with the
    // pipeline's own E_POLICY_DENIED and no dialog. The pre-check adds the revokes policy cannot see: those scoped to the call's
    // workspace (the push's workspace, the worker's home), covered in trust-precheck.test.ts.
    const third = await register(repo(repos, "third"), true, "w");
    fix.peer.send({ type: "trust.set", windowId: "w1", trusted: false });
    await new Promise((r) => setTimeout(r, 100));
    const w = await startOn(third, "w");
    assert.equal(w.out.error?.code, "E_POLICY_DENIED", JSON.stringify(w.out));
    assert.equal(w.dialogs, 0, "a revoked window draws no dialog");
  } finally {
    for (const p of open) p.close();
    await composed.stop?.();
    fix.cleanup();
    gfx.cleanup();
    rmSync(repos, { recursive: true, force: true });
  }
});
