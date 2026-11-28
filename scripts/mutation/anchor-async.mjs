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
  ["s", "N3 operations not serialised", "const run = tail.then(op, op);", "const run = op();"],
  ["s", "N3 serialised but the read skips the queue", "read: () => serial(async () => {", "read: () => (async () => {"],
  ["s", "N5 a non-byte ciphertext written", "if (!(data instanceof Uint8Array))\n                throw new Error(\"anchor encrypt failed\");", ""],
  ["s", "N6 a rejecting status read as secure", "        catch {\n            return false;\n        }\n    };\n    let tail", "        catch {\n            return true;\n        }\n    };\n    let tail"],
  ["c", "K1 an unavailable async encryptor accepted", "if ((await safeStorage.isAsyncEncryptionAvailable()) !== true)", "if (false)"],
  ["c", "K2 basic_text accepted", 'backend === "basic_text" || ', ""],
  ["c", "K2 unknown accepted", ' || backend === "unknown" ?', " ?"],
  ["c", "K3 the Linux backend check skipped", 'if (platform === "linux") {', "if (false) {"],
  ["c", "K4 the synchronous encrypt used", "await safeStorage.encryptStringAsync(plain)", "safeStorage.encryptString(plain)"],
  ["c", "K4 the synchronous availability used", "await safeStorage.isAsyncEncryptionAvailable()", "safeStorage.isEncryptionAvailable()"],
  ["c", "K5 a decrypt answer without a string result accepted", 'if (typeof result !== "string")\n                throw new Error("decrypt failed");', ""],
  ["c", "K6 a non-byte ciphertext accepted (new Uint8Array of a string is empty bytes, which the store would write)", 'if (!(data instanceof Uint8Array))\n                throw new Error("encrypt failed");', ""],
];
runMutants({ root, files: F, tests: T, mutants: M });
