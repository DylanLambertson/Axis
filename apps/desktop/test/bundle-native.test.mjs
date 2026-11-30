// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P4: what the bundles hold of the native terminal. Off (every build until P6): the pty entry holds none of the loader and
// spawns exactly today's refusal. On: only the pty entry holds it, with the list from the manifest. Main, preload, the daemon and
// the renderer never hold the loader, the spawn choice or our utils.js; no bundle names the attestations.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TEST_BUNDLE_MARKER, assertShippable, bundle } from "../scripts/bundle.mjs";
import { NativeInputError, nativeList, readManifest } from "../scripts/native-stage.mjs";

const MANIFEST = join(dirname(fileURLToPath(import.meta.url)), "..", "native", "node-pty.manifest.json");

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

test("on: only the pty entry holds the loader, with the manifest's list (linux-x64's one promoted entry and the runtime files)", () => {
  assert.ok(inOutput(on.meta.ptyEntry)["pty/native-loader.ts"] > 0, "the loader is in (so the off check is not vacuous)");
  const text = readFileSync(join(on.out, "pty-entry.cjs"), "utf8");
  assert.ok(text.includes(UNAVAILABLE));
  const m = readManifest(MANIFEST);
  const list = text.match(/var define_AXIS_NATIVE_LIST_default = (\{[^\n]*\});\n/);
  assert.ok(list !== null, "the bundled list");
  assert.deepEqual(Function(`return (${list[1]});`)(), nativeList(m, `${process.platform}-${process.arch}`), "exactly the manifest's list for this platform");
  if (`${process.platform}-${process.arch}` === "linux-x64") assert.ok(list[1].includes(m.native["linux-x64"][0].sha256), "the promoted hash is bundled");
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

test("a bundle with a native build stages it only for a promoted platform and only the promoted bytes: refused, nothing staged", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "axis-bundle-native-"));
  test.after(() => rmSync(out, { recursive: true, force: true }));
  // linux-x64 is promoted: a native directory without the promoted build is refused.
  await assert.rejects(bundle(out, { native: out, platform: "linux", arch: "x64" }), (e) => e instanceof NativeInputError && /missing build\/Release\/pty\.node/.test(e.message));
  assert.equal(existsSync(join(out, "native", "node-pty")), false);
  // An unpromoted manifest (a fixture outside the repository) is refused before anything is read.
  const raw = JSON.parse(readFileSync(MANIFEST, "utf8"));
  raw.native["linux-x64"] = "unpromoted";
  const fixture = join(mkdtempSync(join(tmpdir(), "axis-bundle-native-")), "unpromoted.json");
  t.after(() => rmSync(dirname(fixture), { recursive: true, force: true }));
  writeFileSync(fixture, JSON.stringify(raw));
  const out2 = mkdtempSync(join(tmpdir(), "axis-bundle-native-"));
  test.after(() => rmSync(out2, { recursive: true, force: true }));
  await assert.rejects(bundle(out2, { native: out2, platform: "linux", arch: "x64", manifestPath: fixture }), (e) => e instanceof NativeInputError && /no promoted native build/.test(e.message));
  assert.equal(existsSync(join(out2, "native", "node-pty")), false);
});
