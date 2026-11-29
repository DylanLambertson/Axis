// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for PV-N0c-2 PR N2 (docs/design/secret-broker-main.md §2.1, §2.2): `safeStorage` as main's secret store cipher,
// main's answers to `secrets.*`, and the store in main's seam (its bounded start before the fork and the routing).
//
//   npm run build && node scripts/mutation/secret-main-wiring.mjs "$PWD"
//
// Each mutant edits ONE compiled file under dist, runs the tests that must catch it, and restores the file (run.mjs). Not part
// of the gate: run it after a change to these files and state the result.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const H = `${root}/packages/daemon-host/dist`;
const D = `${root}/apps/desktop/dist/tsc`;
const F = { a: `${H}/src/main/secret-answers.js`, c: `${D}/main/secret-cipher.js`, s: `${D}/main/seam.js` };
const ANSWERS = `${H}/test/main-secret-answers.test.js`;
const SEAM = [`${D}/test/seam-secrets.test.js`, `${D}/test/seam.test.js`];
const T = { a: [ANSWERS, `${D}/test/seam-secrets.test.js`], c: [`${D}/test/secret-cipher.test.js`], s: SEAM };
const M = [
  // The bounded start.
  ["a", "the start bound raised past the anchor's", "export const SECRET_START_BOUND_MS = 120_000;", "export const SECRET_START_BOUND_MS = 600_000;"],
  ["a", "a hung start never resolves", 'emit("secret_start_timeout");\n                    resolve();', 'emit("secret_start_timeout");'],
  ["a", "a settled start leaves its bound armed", "timers.clear(handle);", ";"],
  ["a", "the start run again on every call", "started ??= new Promise", "started = new Promise"],
  // The routing and the answers.
  ["a", "every request taken as a secrets request", 'if (typeof type !== "string" || !SECRETS_TYPES.has(type))\n                return false;', ""],
  ["a", "a request not parsed again with its own schema", "const parsed = secretsRequestSchema.safeParse(message);", "const parsed = { success: true, data: message };"],
  ["a", "the answer under another requestId", "const requestId = m.requestId;", 'const requestId = "q0";'],
  ["a", "a put's label dropped", "...(m.meta.label === undefined ? {} : { label: m.meta.label })", ""],
  // The field-by-field rebuild of each request, and a late start.
  ["a", "a put's protection hard-coded", "protection: m.meta.protection", 'protection: "os_protected"'],
  ["a", "a put's backend hard-coded", "backend: m.meta.backend", 'backend: "gnome_libsecret"'],
  ["a", "a put's consent dropped", "weakConsent: m.meta.weakConsent", "weakConsent: false"],
  ["a", "remove not taken as a secrets request", '"secrets.meta", "secrets.remove", "secrets.list"', '"secrets.meta", "secrets.list"'],
  ["a", "remove rebuilt without its name", ' || m.type === "secrets.remove"', ""],
  ["a", "a late start reported again", "const end = () => {\n                    if (done)\n                        return;", 'const end = () => {\n                    if (done) {\n                        emit("secret_start_timeout");\n                        return;\n                    }'],
  ["a", "a type read that throws escapes", "catch {\n                return false; // not a request", "catch (e) {\n                throw e; // not a request"],
  // Documented equivalent: the parse guards against a store that drifts from the daemon's schema; today none can.
  ["a", "an answer sent without its own schema's parse", "send(reply, result.data);", "send(reply, answer.ok ? { type: \"secrets.result\", requestId, ok: true, value: answer.value } : { type: \"secrets.result\", requestId, ok: false, error: answer.error });", "the store builds every value fresh and checks names, secrets and metadata (cleanMeta: keys, label, storedAt, the closed backend and protection lists) by the daemon's own rules, so no store answer fails the schema or shares an object"],
  // The adapter.
  ["c", "availability taken from any truthy answer", "available: available === true", "available: Boolean(available)"],
  ["c", "the backend asked off Linux", 'if (platform === "linux") {', "if (true) {"],
  ["c", "an encrypt's native error text passed on", 'catch {\n                throw fail("encrypt");\n            }', "catch (e) {\n                throw e;\n            }"],
  ["c", "a decrypt's native error text passed on", 'catch {\n                throw fail("decrypt");\n            }', "catch (e) {\n                throw e;\n            }"],
  ["c", "the native buffer returned, not a copy", "return new Uint8Array(data);", "return data;"],
  ["c", "an oversized plain text passed on", "result.length > MAX_PLAIN_CHARS", "false"],
  ["c", "shouldReEncrypt dropped", "reencrypt === true ? { plain: result, reencrypt: true } : { plain: result }", "{ plain: result }"],
  ["c", "a v10 record refused here, as the anchor does", "const answer = (await safeStorage.decryptStringAsync(Buffer.from(data)));", 'if (data[2] !== 0x31) throw fail("decrypt");\n                const answer = (await safeStorage.decryptStringAsync(Buffer.from(data)));'],
  // The seam.
  ["s", "the fork no longer waits for the store's start", "Promise.all([answers.prepare(), secrets.start(), Promise.resolve()", "Promise.all([answers.prepare(), Promise.resolve()"],
  ["s", "the fork waits for the cipher's readiness", "Promise.all([answers.prepare(), secrets.start(),", 'Promise.all([answers.prepare(), secrets.start().then(() => new Promise((ok) => secrets.onRequest({ type: "secrets.info", requestId: "q0" }, ok))),'],
  ["s", "secrets.* not routed to the store", "if (!secrets.onRequest(message, reply))\n                answers.onRequest(message, reply);", "answers.onRequest(message, reply);"],
  ["s", "the store's routing swallows every request", "if (!secrets.onRequest(message, reply))\n                answers.onRequest(message, reply);", "secrets.onRequest(message, reply);"],
  ["s", "the record folder inside the daemon's data directory", "createSecretFiles(secretsDirPath(config.dataDir))", 'createSecretFiles(join(config.dataDir, "secrets"))'],
];
runMutants({ root, files: F, tests: T, mutants: M });
