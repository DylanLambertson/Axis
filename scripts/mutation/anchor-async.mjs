// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the audit anchor over Electron's async safeStorage API (fix/anchor-async-safestorage), over the compiled files
// of @axis/daemon-host (the store) and apps/desktop (the safeStorage adapter).
//
//   npm run build && npx tsc -b apps/desktop && node scripts/mutation/anchor-async.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs). The
// names are the ids in each test file's mutant list. Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const DH = `${root}/packages/daemon-host/dist`;
const D = `${root}/apps/desktop/dist/tsc`;
const F = { s: `${DH}/src/main/anchor-store.js`, c: `${D}/main/safe-storage.js` };
const T = { s: [`${DH}/test/main-anchor.test.js`, `${D}/test/safe-storage.test.js`], c: [`${D}/test/safe-storage.test.js`] };
const M = [
  ["s", "N1 an async status not awaited", 'return (await cipher.status()) === "secure";', 'return cipher.status() === "secure";'],
  ["s", "N2 an async decrypt not awaited", "text = await cipher.decrypt(data);", "text = cipher.decrypt(data);"],
  ["s", "N2 the cipher's encrypt error carried", "data = await cipher.encrypt(anchorRecordText(head));\n            }\n            catch {\n                throw new Error(\"anchor encrypt failed\");", "data = await cipher.encrypt(anchorRecordText(head));\n            }\n            catch (e) {\n                throw e;"],
  ["s", "N3 operations not serialised", "const run = tail.then(() => {", "const run = Promise.resolve().then(() => {"],
  ["s", "N3 serialised but the read skips the queue", "read: () => serial(async (_alive, stage) => {", "read: () => ((op, t) => op(() => true, () => {}))(async (_alive, stage) => {"],
  ["s", "N5 a non-byte ciphertext written", "if (!(data instanceof Uint8Array))\n                throw new Error(\"anchor encrypt failed\");", ""],
  ["s", "N6 a rejecting status read as secure", "        catch {\n            return false;\n        }\n    };\n    return {", "        catch {\n            return true;\n        }\n    };\n    return {"],
  ["s", "H1 no bound", "                }, bound);", "                }, 2 ** 31 - 1);"],
  ["s", "H2 every operation gets the startup bound", "        first = false;\n", ""],
  ["s", "H3 a timed-out read answers absent", "(stage) => ({ kind: \"unavailable\", reason: stage })", "() => ({ kind: \"absent\" })"],
  ["s", "H4 a late encrypt writes", "            if (!commit())\n                return;", ""],
  ["s", "H6 the bound left running during the file write", "                        return false;\n                    timers.clear(timer);\n                    return true;", "                        return false;\n                    return true;"],
  ["s", "H7 the bound not cleared on success", "                    live = false;\n                    timers.clear(timer);\n                    resolve(v);", "                    live = false;\n                    resolve(v);"],
  ["s", "H5 a late answer overrides the timeout", "                op(commit, (s) => void (stage = s)).then((v) => {\n                    if (!live)\n                        return;", "                op(commit, (s) => void (stage = s)).then((v) => {", "equivalent: a promise settles once, so after the timeout's answer a late resolve changes nothing (the write's own alive() check, H4, is what stops a late effect)"],
  ["s", "L3 a non-string decrypt read as corrupt", 'if (typeof text !== "string")\n                return { kind: "unavailable", reason: "decrypt_failed" };', ""],
  ["c", "K1 an unavailable async encryptor accepted", "if ((await safeStorage.isAsyncEncryptionAvailable()) !== true)", "if (false)"],
  ["c", "K3 the Linux checks skipped", "if (!linux)\n                return \"secure\";", "return \"secure\";"],
  ["c", "K4 the synchronous encrypt used", "await safeStorage.encryptStringAsync(plain)", "safeStorage.encryptString(plain)"],
  ["c", "K4 the synchronous availability used", "await safeStorage.isAsyncEncryptionAvailable()", "safeStorage.isEncryptionAvailable()"],
  ["c", "K5 a decrypt answer without a string result accepted", 'if (typeof result !== "string")\n                throw new Error("decrypt failed");', "", "defence in depth: the anchor store maps a non-string decrypt to decrypt_failed itself (L3)"],
  ["c", "K6 a non-byte ciphertext accepted (new Uint8Array of a string is empty bytes)", 'if (!(data instanceof Uint8Array))\n            throw new Error("encrypt failed");', ""],
  ["c", "K7 the key probe skipped", "                await encrypt(PROBE); // the key itself must be the keyring's", ""],
  ["c", "K8 a v10 ciphertext written", '        if (linux && !keyringCiphertext(data))\n            throw new Error("encrypt failed");', ""],
  ["c", "K9 a stored v10 record trusted", '            if (linux && !keyringCiphertext(data))\n                throw new Error("decrypt failed");', ""],
  ["c", "K9 only the first byte checked", "data.length >= 3 && data[0] === 0x76 && data[1] === 0x31 && data[2] === 0x31", "data.length >= 1 && data[0] === 0x76"],
  ["c", "K10 the v11 rule applied off Linux", 'const linux = platform === "linux";', "const linux = true;"],
  ["c", "K13 the v11 rule applied on win32", 'const linux = platform === "linux";', 'const linux = platform !== "darwin";'],
  ["c", "K11 a deny-list instead of the allow-list", "if (!KEYRING_BACKENDS.has(backend))", 'if (backend === "basic_text" || backend === "unknown")'],
  ["c", "K12 a throwing backend lookup read as a real backend", "            catch {\n                backend = \"unknown\";\n            }", "            catch {\n                backend = \"gnome_libsecret\";\n            }"],
];
runMutants({ root, files: F, tests: T, mutants: M });
