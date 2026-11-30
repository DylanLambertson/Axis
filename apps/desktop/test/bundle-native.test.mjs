// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P4: what the bundles hold of the native terminal. Off (every build until P6): the pty entry holds none of the loader and
// spawns exactly today's refusal. On: only the pty entry holds it, with the list from the manifest. Main, preload, the daemon and
// the renderer never hold the loader, the spawn choice or our utils.js; no bundle names the attestations.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_BUNDLE_MARKER, assertShippable, bundle } from "../scripts/bundle.mjs";
import { NativeInputError } from "../scripts/native-stage.mjs";

const UNAVAILABLE = "native terminal backend unavailable";
const built = async (opts) => {
  const out = mkdtempSync(join(tmpdir(), "axis-bundle-native-"));
  test.after(() => rmSync(out, { recursive: true, force: true }));
  return { out, meta: await bundle(out, opts) };
};
const off = await built({});
const on = await built({ nativeTerminal: true });
/** Each source file's bytes in a bundle's one output. */
const inOutput = (m) => Object.fromEntries(Object.entries(Object.values(m.outputs).find((o) => o.entryPoint !== undefined)?.inputs ?? {}).map(([k, v]) => [k, v.bytesInOutput]));
const texts = (root) => readdirSync(root, { recursive: true }).filter((f) => /\.(c|m)?js$/.test(f)).map((f) => join(root, f));

test("off: the pty entry holds none of the loader, and its spawn is exactly today's refusal", () => {
  const bytes = inOutput(off.meta.ptyEntry);
  assert.equal(bytes["pty/native-loader.ts"] ?? 0, 0, "no byte of the loader");
  assert.ok(bytes["pty/pty-spawn.ts"] > 0 && bytes["pty/pty-entry.ts"] > 0);
  const text = readFileSync(join(off.out, "pty-entry.cjs"), "utf8");
  assert.equal(text.includes(UNAVAILABLE), false);
  assert.equal(/createRequire|realpathSync\(|O_NOFOLLOW/.test(text.slice(text.indexOf("// pty/pty-spawn.ts"))), false, "nothing of the loader after the package code");
  assert.match(text, /var refusedSpawn = \(\(\) => \{\n\s+throw new Error\("no terminal backend"\);\n\s*\}\);/);
  assert.match(text, /spawn: refusedSpawn,/);
});

test("on: only the pty entry holds the loader, with the manifest's list (EMPTY while linux-x64 is unpromoted)", () => {
  assert.ok(inOutput(on.meta.ptyEntry)["pty/native-loader.ts"] > 0, "the loader is in (so the off check is not vacuous)");
  const text = readFileSync(join(on.out, "pty-entry.cjs"), "utf8");
  assert.ok(text.includes(UNAVAILABLE));
  assert.match(text, /var define_AXIS_NATIVE_LIST_default = \{ native: \[\], runtime: \[\] \};/, "the unpromoted platform bundles an empty list, which the loader refuses");
  // The whole wiring, pinned: the loader for the copy beside the entry's own file, with the bundled list.
  assert.match(text, /spawn: terminalSpawn\(!0, \(\) => entryLoader\(define_AXIS_NATIVE_LIST_default, __dirname, stderr\)\),/);
  assert.match(text, /function entryLoader\(list2, dir, stderr2\) \{\n\s+return createNativeLoader\(\{ list: list2, root: \(0, import_node_path\d+\.join\)\(dir, "native", "node-pty"\), platform: process\.platform, arch: process\.arch, uid: process\.getuid\?\.\(\) \?\? -1, requireFrom: import_node_module\.createRequire, stderr: stderr2 \}\);/);
  for (const { meta } of [off, on]) {
    for (const [name, m] of Object.entries(meta)) {
      // No bundle, the pty entry included, holds node-pty's own code: it is loaded at run time from the staged copy only.
      assert.deepEqual(Object.keys(m.inputs).filter((i) => /node_modules\/node-pty\//.test(i)), [], `the ${name} bundle holds node-pty`);
      if (name === "ptyEntry") continue;
      const hits = Object.keys(m.inputs).filter((i) => /pty\/native-loader\.ts|pty\/pty-spawn\.ts|native\/node-pty-utils\.js/.test(i));
      assert.deepEqual(hits, [], `the ${name} bundle holds native terminal code`);
    }
  }
});

test("a native-terminal build is a TEST bundle (stamped, refused by assertShippable); the off build is not", () => {
  assert.equal(existsSync(join(on.out, TEST_BUNDLE_MARKER)), true);
  assert.throws(() => assertShippable(on.out), /must never ship/);
  assert.equal(existsSync(join(off.out, TEST_BUNDLE_MARKER)), false);
  assertShippable(off.out);
});

test("no bundle names the attestations: they are a record, never a run-time input", () => {
  for (const { out } of [off, on]) for (const f of texts(out)) assert.equal(/attestations/.test(readFileSync(f, "utf8")), false, f);
});

test("a bundle with a native build stages it only for a promoted platform (linux-x64 is not yet): refused, nothing staged", async () => {
  const out = mkdtempSync(join(tmpdir(), "axis-bundle-native-"));
  test.after(() => rmSync(out, { recursive: true, force: true }));
  await assert.rejects(bundle(out, { native: out, platform: "linux", arch: "x64" }), (e) => e instanceof NativeInputError && /no promoted native build/.test(e.message));
  assert.equal(existsSync(join(out, "native", "node-pty")), false);
});
