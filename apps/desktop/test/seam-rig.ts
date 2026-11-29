// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The seam's test rig (main/seam.ts): fakes of Electron's utility process, ports and timers around the real supervisors, answers,
// anchor store and secret store. Shared by seam.test.ts and seam-secrets.test.ts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeDialogPort, SecretCipher, SecretFiles } from "@axis/daemon-host/main";
import { startMainSeam, type SeamWindows, type UtilityChildLike } from "../main/seam.js";
import { safeStorageCipher } from "../main/safe-storage.js";
import { safeStorageSecretCipher } from "../main/secret-cipher.js";

type Listener = (value: never) => void;

export class FakeChild implements UtilityChildLike {
  readonly listeners = new Map<string, Listener[]>();
  readonly posted: Array<{ message: unknown; transfer?: unknown[] }> = [];
  readonly reads: string[] = [];
  killed = 0;
  constructor(
    readonly service: string,
    readonly pid: number,
    readonly log: string[],
  ) {}
  readonly stdout = { on: (_e: "data", _l: (c: unknown) => void) => void this.reads.push("stdout") };
  stderrListener: ((c: unknown) => void) | undefined;
  readonly stderr = { on: (_e: "data", l: (c: unknown) => void) => void ((this.stderrListener = l), this.reads.push("stderr")) };
  postMessage(message: unknown, transfer?: unknown[]): void {
    this.posted.push(transfer === undefined ? { message } : { message, transfer });
    const type = (message as { type?: string } | null)?.type;
    this.log.push(`post ${this.service} ${type}`);
    if (type === "shutdown") setImmediate(() => this.emit("exit", 0));
  }
  kill(): boolean {
    this.killed++;
    this.log.push(`kill ${this.service}`);
    setImmediate(() => this.emit("exit", 0));
    return true;
  }
  on(event: string, listener: Listener): unknown {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  off(event: string, listener: Listener): unknown {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((l) => l !== listener));
    return this;
  }
  once(event: string, listener: (code: number) => void): unknown {
    const wrap = ((v: never) => {
      this.off(event, wrap);
      listener(v);
    }) as Listener;
    return this.on(event, wrap);
  }
  emit(event: string, value: unknown): void {
    for (const l of [...(this.listeners.get(event) ?? [])]) l(value as never);
  }
}

/** A timer queue the test drives: `fire()` runs every timer due within `ms` of virtual time. */
export function fakeTimers() {
  let now = 0;
  const q: Array<{ at: number; fn: () => void; id: number }> = [];
  let id = 0;
  return {
    timers: { set: (fn: () => void, ms: number) => (q.push({ at: now + ms, fn, id: ++id }), id), clear: (h: unknown) => void q.splice(q.findIndex((t) => t.id === h) >>> 0, q.findIndex((t) => t.id === h) === -1 ? 0 : 1) },
    advance(ms: number) {
      now += ms;
      for (;;) {
        q.sort((a, b) => a.at - b.at);
        const t = q[0];
        if (t === undefined || t.at > now) return;
        q.shift();
        t.fn();
      }
    },
    now: () => now,
  };
}

export function rig(t: { after(fn: () => void): void }, packaged = false, bundleOverride?: string, windows?: SeamWindows, dialog?: NativeDialogPort, secrets: { cipher?: SecretCipher; files?: SecretFiles } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "axis-seam-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bundleDir = bundleOverride ?? join(root, "app", "dist", "app");
  const log: string[] = [];
  const forks: Array<{ entry: string; args: string[]; options: Record<string, unknown>; child: FakeChild }> = [];
  let pid = 100;
  const clock = fakeTimers();
  const lines: string[] = [];
  const cipher = safeStorageCipher(
    {
      isAsyncEncryptionAvailable: async () => (log.push("anchor read"), true),
      getSelectedStorageBackend: () => "gnome_libsecret",
      encryptStringAsync: async (s) => new TextEncoder().encode(`v11${s}`), // a keyring key's prefix
      decryptStringAsync: async (d) => ({ result: new TextDecoder().decode(d).slice(3) }),
    },
    "linux",
  );
  const seam = startMainSeam<{ port: number }>({
    platform: "linux",
    packaged,
    bundleDir,
    config: { dataDir: join(root, "data", "Axis", "daemon"), worktreeRoot: join(root, "data", "Axis", "worktrees"), platform: "linux", logLevel: "info", devDiagnostics: true },
    env: { PATH: "/usr/bin:/bin", HOME: root, SECRET_TOKEN: "s3cr3t", NODE_OPTIONS: "--inspect", LD_PRELOAD: "/x.so", SSH_AUTH_SOCK: "/tmp/agent.sock" },
    utilityProcess: {
      fork: ((entry: string, args: string[], options: Record<string, unknown>) => {
        const child = new FakeChild(String(options["serviceName"]), ++pid, log);
        log.push(`fork ${String(options["serviceName"])}`);
        forks.push({ entry, args, options, child });
        return child;
      }) as never,
    },
    createChannel: () => ({ port1: { port: 1 }, port2: { port: 2 } }),
    closePort: () => {},
    cipher,
    secretCipher:
      secrets.cipher ??
      safeStorageSecretCipher(
        {
          isAsyncEncryptionAvailable: async () => true,
          getSelectedStorageBackend: () => "gnome_libsecret",
          encryptStringAsync: async (s) => new TextEncoder().encode(`v11${s}`),
          decryptStringAsync: async (d) => ({ result: new TextDecoder().decode(d).slice(3) }),
        },
        "linux",
      ),
    ...(secrets.files === undefined ? {} : { secretFiles: secrets.files }),
    randomBytes: (n) => new Uint8Array(randomBytes(n)),
    hmacSha256: () => new Uint8Array(32),
    now: clock.now,
    timers: clock.timers,
    killPid: (p) => void log.push(`killPid ${p}`),
    log: { trace: (l) => void lines.push(l), warn: (l) => void lines.push(l), error: (l) => void lines.push(l) },
    ...(windows === undefined ? {} : { windows }),
    ...(dialog === undefined ? {} : { dialog }),
  });
  return { seam, log, forks, clock, lines, bundleDir, root };
}

export const settle = () => new Promise((r) => setImmediate(r));
export const until = async (cond: () => boolean, what: string) => {
  const end = Date.now() + 5_000;
  while (!cond() && Date.now() < end) await settle();
  assert.ok(cond(), what);
};
