// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The conformance list of main's secret store (PV-N0c-2, docs/design/secret-broker-main.md §4) against the REAL main: main's
// answers (createMainSecrets) over the real store, the real record folder in a temporary directory, and the real safeStorage
// adapter over a fake asynchronous safeStorage whose cipher and write steps a scenario can hold. Both harnesses, raw and end to
// end, every scenario (none is skipped for the real store). The list comes through the `test` export condition only.
import { test } from "node:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_FRAME_TAG, base64, createMainSecrets, createSecretFiles, fileOf, nameOf, type SecretFiles } from "@axis/daemon-host/main";
import { END_TO_END_SCENARIOS, RAW_SCENARIOS, type HeldStep, type Hold, type MainFactory } from "@axis/daemon-host/testing/secrets-conformance";
import { safeStorageSecretCipher } from "../main/secret-cipher.js";

const roots: string[] = [];
test.after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
/** The record name inside a frame `axis.secret/1\n<name>\n<secret>`; undefined for the readiness probe. */
const frameName = (plain: string): string | undefined => (plain.startsWith(`${SECRET_FRAME_TAG}\n`) ? plain.split("\n")[1] : undefined);

const realFactory: MainFactory = {
  label: "real",
  real: true,
  async create({ timers, slowMs, fastMs, holdReady }) {
    let releaseReady: () => void = () => undefined;
    const ready = holdReady === true ? new Promise<void>((r) => (releaseReady = r)) : Promise.resolve();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "axis-conformance-")));
    roots.push(root);
    const disk = createSecretFiles(join(root, "secrets"));
    const holds: Array<{ step: HeldStep; name: string; start: () => void; gate: Promise<void> }> = [];
    // Every file and cipher call in flight, and how many of them a scenario holds: main is quiet when the two are equal.
    let inFlight = 0;
    let held = 0;
    const track = async <T>(f: () => Promise<T>): Promise<T> => {
      inFlight += 1;
      try {
        return await f();
      } finally {
        inFlight -= 1;
      }
    };
    const gate = async (step: HeldStep, name: string | undefined): Promise<void> => {
      const i = holds.findIndex((h) => h.step === step && h.name === name);
      if (i < 0) return;
      const [h] = holds.splice(i, 1);
      h!.start();
      held += 1;
      try {
        await h!.gate;
      } finally {
        held -= 1;
      }
    };
    const failAfter = new Set<string>();
    let writes = 0;
    const files: SecretFiles = {
      check: () => track(() => disk.check()),
      read: (file) => track(() => disk.read(file)),
      remove: (file) => track(() => disk.remove(file)),
      names: () => track(() => disk.names()),
      cleanup: () => track(() => disk.cleanup()),
      write: (file, data) =>
        track(async () => {
          writes += 1;
          const name = nameOf(file) ?? undefined;
          await gate("write", name);
          await disk.write(file, data);
          if (name !== undefined && failAfter.delete(name)) throw new Error("folder sync failed"); // landed, then failed
        }),
    };
    // A keyring's key: `v11` and the frame's bytes (a test cipher: reversible, not secret).
    const cipher = safeStorageSecretCipher(
      {
        // The readiness wait itself is not counted: a held readiness is a held step.
        isAsyncEncryptionAvailable: async () => (await ready, true),
        getSelectedStorageBackend: () => "gnome_libsecret",
        encryptStringAsync: (plain) =>
          track(async () => {
            await gate("cipher", frameName(plain));
            return enc(`v11${plain}`);
          }),
        decryptStringAsync: (data) =>
          track(async () => {
            const plain = dec(data).slice(3);
            await gate("cipher", frameName(plain));
            return { result: plain };
          }),
      },
      "linux",
    );
    const secrets = createMainSecrets({ cipher, files, platform: "linux", timers, budgets: { slowMs, fastMs } });
    await secrets.start();
    return {
      handle: (m, reply) => void secrets.onRequest(m as never, reply),
      hold(step, name): Hold {
        let started = false;
        let markStarted: () => void = () => undefined;
        let release: () => void = () => undefined;
        const startedP = new Promise<void>((r) => (markStarted = r));
        const g = new Promise<void>((r) => (release = r));
        holds.push({ step, name, gate: g, start: () => ((started = true), markStarted()) });
        return { started: startedP, isStarted: () => started, release };
      },
      snapshot: async (name) => {
        const bytes = await disk.read(fileOf(name));
        return bytes === null ? null : dec(bytes);
      },
      writes: () => writes,
      // A hand-placed record under Chromium's fixed key: `v10` over the exact frame, with the metadata given.
      placeWeak: async (name, secret, meta) => disk.write(fileOf(name), enc(JSON.stringify({ v: 1, meta, ct: base64(enc(`v10${SECRET_FRAME_TAG}\n${name}\n${secret}`)) }))),
      failAfterWrite: (name) => void failAfter.add(name),
      releaseReady: () => releaseReady(),
      quiet: () => inFlight === held,
    };
  },
};

for (const s of RAW_SCENARIOS) test(`raw ${s.row}: ${s.title}`, { timeout: 20_000 }, () => s.run(realFactory));
for (const s of END_TO_END_SCENARIOS) test(`end to end ${s.row}: ${s.title}`, { timeout: 20_000 }, () => s.run(realFactory));
