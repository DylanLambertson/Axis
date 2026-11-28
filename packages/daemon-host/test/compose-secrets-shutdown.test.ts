// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { GitRunner } from "@axis/git-ops";
import { composeDaemonHost, type ComposeOptions, type PtyPort } from "../src/index.js";
import { createLogger } from "../src/log/logger.js";
import { STOP_WAIT_MS } from "../src/compose-secrets.js";
import { hostFixture } from "../testing/host-fixture.js";
import { FakeSecretsMain } from "../testing/secrets-main.js";

// PV-N0c-1 review b nit: at shutdown, the startup reveal's read in flight gets up to STOP_WAIT_MS BEFORE the audit writers are
// sealed, so its row is written (a read whose row cannot be written is refused, and then not counted as validated), and no
// later entry is read. Through the real composition, with a model of main's broker on the control channel.

const pty: PtyPort = { spawn: () => Promise.reject(new Error("unused")) };
const runner: GitRunner = { run: () => Promise.reject(new Error("unused")) };
const snapshotter: NonNullable<ComposeOptions["snapshotter"]> = () => ({ before: () => Promise.resolve(), after: () => Promise.resolve({ drift: false }) });
const META = { storedAt: 5, backend: "gnome_libsecret", protection: "os_protected", weakConsent: false } as const;
const CONN = "anthropic-main";

async function shutDuringRead(readMs: number): Promise<{ lines: Array<Record<string, unknown>>; gets: number; stopMs: number }> {
  const fix = hostFixture();
  const main = new FakeSecretsMain();
  for (const id of [CONN, "other-conn"]) main.entries.set(id, { secret: `test-provider-key-${id}-0011`, meta: { ...META } });
  main.workMs = (op) => (op === "get" ? readMs : 0);
  fix.peer.onMessage((raw) => {
    const m = raw as { type: string; requestId: string };
    if (FakeSecretsMain.handles(m)) main.handle(m, (answer) => fix.peer.send(answer));
  });
  const lines: Array<Record<string, unknown>> = [];
  const logger = createLogger({ redactor: fix.redactor, clock: { now: () => Date.now(), monotonic: () => performance.now() }, level: "info", sink: { write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>) } });
  const { control: _control, ...ports } = fix.ports as typeof fix.ports & { control: unknown };
  const proc = new EventEmitter();
  const composed = composeDaemonHost({ config: fix.config, control: fix.client, ports: { ...ports, logger }, pty, ptyGitRunner: runner, snapshotter, process: proc, exit: () => undefined, secretBroker: { connectionId: CONN } });
  const getsSeen = () => main.seen.filter((m) => m.type === "secrets.get").length;
  try {
    await composed.start();
    while (getsSeen() === 0) await new Promise((r) => setTimeout(r, 5));
    const t = Date.now();
    proc.emit("SIGTERM");
    await composed.finished;
    const stopMs = Date.now() - t;
    await new Promise((r) => setTimeout(r, readMs + 300)); // a later entry, had one started, would have reached main by now
    return { lines, gets: getsSeen(), stopMs };
  } finally {
    await composed.stop();
    fix.cleanup();
  }
}

const startup = (lines: Array<Record<string, unknown>>) => lines.filter((l) => l["event"] === "secrets.startup").map((l) => [l["reason"], l["count"]]);

test("a startup read in flight at shutdown finishes and is audited before the seal; no later entry is read", async () => {
  const { lines, gets } = await shutDuringRead(400);
  assert.equal(gets, 1, "the reveal stopped after the read in flight");
  assert.deepEqual(startup(lines).filter(([r]) => r === "validated"), [["validated", 1]], "the read was audited, so the seal came after it");
});

test("a startup read slower than STOP_WAIT_MS holds the shutdown for STOP_WAIT_MS, not for the read", async () => {
  assert.equal(STOP_WAIT_MS, 1_000);
  const { gets, stopMs } = await shutDuringRead(4_000);
  assert.equal(gets, 1);
  assert.ok(stopMs >= STOP_WAIT_MS - 100, `shutdown waited for the read in flight (${stopMs} ms)`);
  assert.ok(stopMs < 3_500, `and no longer than its bound (${stopMs} ms)`);
});
