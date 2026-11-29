// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The secret store in main's seam (PV-N0c-2, docs/design/secret-broker-main.md §2.2), through the real startMainSeam, supervisor,
// store and record folder: the bounded start before the fork, a readiness that never settles not holding the daemon, the routing of
// `secrets.*` (and only that) to the store, and the folder next to, never inside, the daemon's data directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { SECRET_START_BOUND_MS, secretsDirPath, type SecretFiles } from "@axis/daemon-host/main";
import { safeStorageSecretCipher } from "../main/secret-cipher.js";
import { rig, settle, until } from "./seam-rig.js";

const daemonOf = (r: ReturnType<typeof rig>) => r.forks.find((f) => f.options["serviceName"] === "axis-daemon");
const resultsOf = (r: ReturnType<typeof rig>) => daemonOf(r)!.child.posted.map((p) => p.message as { type?: string; requestId?: string; ok?: boolean; error?: string; value?: unknown }).filter((m) => m.type === "secrets.result");

/** A cipher whose readiness never settles: availability is asked and never answered. */
const hungCipher = () =>
  safeStorageSecretCipher(
    {
      isAsyncEncryptionAvailable: () => new Promise<boolean>(() => undefined),
      getSelectedStorageBackend: () => "gnome_libsecret",
      encryptStringAsync: () => new Promise<Uint8Array>(() => undefined),
      decryptStringAsync: () => new Promise<{ result: string }>(() => undefined),
    },
    "linux",
  );

test("a readiness that never settles does not hold the fork: the daemon starts, info fails at its budget, list is answered", async (t) => {
  const r = rig(t, false, undefined, undefined, undefined, { cipher: hungCipher() });
  await until(() => r.forks.length === 2, "the daemon forked although readiness never settles");
  const d = daemonOf(r)!;
  d.child.emit("message", { type: "secrets.info", requestId: "i1" });
  d.child.emit("message", { type: "secrets.list", requestId: "l1" });
  await until(() => resultsOf(r).some((m) => m.requestId === "l1"), "list answered while readiness hangs");
  assert.deepEqual(resultsOf(r).find((m) => m.requestId === "l1"), { type: "secrets.result", requestId: "l1", ok: true, value: { op: "list", entries: [] } });
  assert.equal(resultsOf(r).some((m) => m.requestId === "i1"), false, "info still waiting");
  r.clock.advance(5_000);
  await until(() => resultsOf(r).some((m) => m.requestId === "i1"), "info answered at its budget");
  assert.deepEqual(resultsOf(r).find((m) => m.requestId === "i1"), { type: "secrets.result", requestId: "i1", ok: false, error: "failed" });
  await r.seam!.shutdown();
});

test("a hung store start holds the fork to its 120 s bound, never longer, and is reported", async (t) => {
  let checks = 0;
  const files: SecretFiles = {
    check: () => (checks++, new Promise<void>(() => undefined)),
    read: async () => null,
    write: async () => undefined,
    remove: async () => false,
    names: async () => [],
    cleanup: async () => 0,
  };
  const r = rig(t, false, undefined, undefined, undefined, { files });
  await until(() => r.forks.length === 1 && checks === 1, "the pty process forked and the store's start began");
  for (let i = 0; i < 20; i++) await settle();
  r.clock.advance(SECRET_START_BOUND_MS - 1);
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(daemonOf(r), undefined, "no fork before the store's start settled or its bound passed");
  r.clock.advance(1);
  await until(() => daemonOf(r) !== undefined, "the daemon forked at the bound");
  assert.ok(r.lines.includes("axis secrets: secret_start_timeout"), JSON.stringify(r.lines));
  await r.seam!.shutdown();
});

test("secrets.* from the daemon is answered by the store to the daemon; other requests still reach main's answers", async (t) => {
  const r = rig(t);
  await until(() => r.forks.length === 2, "both forked");
  const d = daemonOf(r)!;
  d.child.emit("message", { type: "secrets.put", requestId: "p1", name: "anthropic", secret: "canary-secret-value-0061", meta: { storedAt: 1, backend: "gnome_libsecret", protection: "os_protected", weakConsent: false } });
  await until(() => resultsOf(r).length === 1, "put answered");
  d.child.emit("message", { type: "secrets.get", requestId: "g1", name: "anthropic" });
  await until(() => resultsOf(r).length === 2, "get answered");
  d.child.emit("message", { type: "secrets.remove", requestId: "r1", name: "anthropic" });
  await until(() => resultsOf(r).length === 3, "remove answered");
  assert.deepEqual(resultsOf(r).map((m) => [m.requestId, m.ok]), [["p1", true], ["g1", true], ["r1", true]]);
  assert.deepEqual(resultsOf(r)[2]!.value, { op: "remove", removed: true });
  d.child.emit("message", { type: "settings.get", requestId: "s1", key: "axis.git.runHooks" });
  await until(() => d.child.posted.some((p) => (p.message as { type?: string }).type === "settings.result"), "settings still answered");
  assert.equal(r.lines.some((l) => l.includes("canary-secret-value-0061") || l.includes("anthropic")), false, "no secret or name in main's log");
  await r.seam!.shutdown();
});

test("the record folder is <base>/secrets, created 0700 by the start, never under the daemon's data directory", async (t) => {
  const r = rig(t);
  await until(() => r.forks.length === 2, "both forked");
  const dataDir = join(r.root, "data", "Axis", "daemon");
  const dir = join(dirname(dataDir), "secrets");
  assert.equal(secretsDirPath(dataDir), dir);
  assert.ok(statSync(dir).isDirectory());
  if (process.platform !== "win32") assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(existsSync(join(dataDir, "secrets")), false);
  for (const root of ["/home/u/.local/share/Axis/daemon", "/var/tmp/axis-other/daemon"]) {
    const s = secretsDirPath(root);
    assert.equal(s, join(dirname(root), "secrets"));
    assert.equal(s.startsWith(`${root}/`), false, `${s} is not under ${root}`);
  }
  await r.seam!.shutdown();
});

test("the seam hands out no secret store or cipher: its object holds exactly the supervisor, the answers and its lifecycle", async (t) => {
  const r = rig(t);
  await until(() => r.forks.length === 2, "both forked");
  assert.deepEqual(Object.keys(r.seam!).sort(), ["answers", "ptyStatus", "shutdown", "started", "supervisor"]);
  assert.equal(Object.keys(r.seam!.answers).some((k) => /secret|cipher/i.test(k)), false);
  await r.seam!.shutdown();
});
