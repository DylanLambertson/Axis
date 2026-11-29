// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for PV-N0c-2 PR N1 (docs/design/secret-broker-main.md §2.1): main's secret store over an asynchronous cipher,
// with one shared readiness outside the running slots, the probe that decides protection, and the rules for late cipher and
// file work.
//
//   npm run build && node scripts/mutation/secret-store-async.mjs "$PWD"
//
// Each mutant edits ONE compiled file under dist, runs the tests that must catch it, and restores the file (run.mjs). Not part
// of the gate: run it after a change to these files and state the result.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const H = `${root}/packages/daemon-host/dist`;
// `q` is the store again, run against the readiness tests only: a mutant there fails fast (10 s test bounds), while the store
// tests would each wait out their 60 s budgets.
const F = { r: `${H}/src/main/secret-readiness.js`, s: `${H}/src/main/secret-store.js`, q: `${H}/src/main/secret-store.js` };
const TESTS = [`${H}/test/main-secret-readiness.test.js`, `${H}/test/main-secret-store.test.js`];
const T = { r: TESTS, s: TESTS, q: [`${H}/test/main-secret-readiness.test.js`] };
const M = [
  // The readiness: one step, bounded waiters, nothing kept for a waiter that left.
  ["r", "the waiter cap removed", "if (waiters.size >= MAX_READY_WAITERS)\n                return false;", ""],
  ["r", "a waiter that left is still woken", "waiters.delete(wake);", ";"],
  ["r", "the step repeated on every use", "if (begun)\n            return;", ""],
  // The probe decides protection; the backend list is closed.
  ["r", "the probe's prefix ignored", 'protection = ct instanceof Uint8Array && keyProtection(ct) === "os_protected" ? "os_protected" : "none";', 'protection = "os_protected";'],
  ["r", "an unrecognised backend name cast into the list", '(CLOSED_BACKENDS.has(raw) ? raw : "unknown")', "raw"],
  // Every put checks its own ciphertext.
  ["s", "the per-put prefix check removed", 'if (linux && keyProtection(ct) !== "os_protected")\n                    throw new Refusal("refused", "secret_refused_prefix");', ""],
  // Late work: a late encrypt writes nothing; a started write keeps its name until it settles.
  ["s", "no budget check at all in a put or get (a late encrypt writes, a late plaintext is used)", "const run = async (r, overdue) => {", "const run = async (r, overdue_) => {\n        const overdue = () => false;"],
  ["s", "the check right after the encrypt removed (file calls follow a late encrypt)", "step(); // the late ciphertext is dropped: no file call follows", ";"],
  ["s", "the check after the folder check removed", "await files.check();\n                step();\n                const record", "await files.check();\n                const record"],
  ["s", "the check after the existing-record read removed", "const existing = await files.read(fileOf(r.name));\n                step();", "const existing = await files.read(fileOf(r.name));"],
  ["s", "a get decrypts after its budget", "throw new Refusal(\"failed\"); // already answered: no keyring call (no prompt) for it", ";"],
  // Documented equivalent: the answer is already settled (`answered`), and a late plaintext is only ever dropped.
  ["s", "the late-plaintext check removed", "if (overdue())\n                    throw new Refusal(\"failed\"); // a late plaintext is dropped", "", "finish() ignores any answer after the first, and the frame check that follows emits no event for a valid plaintext"],
  // The store's own readiness bookkeeping.
  ["s", "an expired waiter never leaves the readiness set", "readiness.leave(wake);", ";"],
  ["s", "a pending readiness reported as the platform's none off Linux", "(readiness.peek()?.protection ?? meta.protection)", "now().protection"],
  ["s", "a name waiting for readiness holds nothing", "if (named)\n                        hold(key, seq);", ";"],
  // The hold's release paths, and a woken request's place in the queue when every slot is busy.
  ["s", "a request refused at the readiness cap keeps its name held", "if (!readiness.join(wake)) {\n                        if (named)\n                            unhold(key, seq);", "if (!readiness.join(wake)) {"],
  ["q", "a woken waiter keeps its name held", "if (named)\n                        unhold(key, seq);\n                    admit();", "admit();"],
  ["s", "a woken request queued at the tail", "waiting.splice(later < 0 ? waiting.length : later, 0, entry);", "waiting.push(entry);"],
  ["s", "no pump after an expired readiness waiter", "pump(); // a request queued behind this name may start now", ";"],
  // Documented equivalents: each only delays a request that is then bounded by its own budget, or guards a case no path reaches.
  ["s", "no pump after an overloaded wake", 'emit("secret_overloaded");\n                        finish({ ok: false, error: "failed" });\n                        pump();', 'emit("secret_overloaded");\n                        finish({ ok: false, error: "failed" });', "an overloaded wake starts nothing and holds nothing; a request it could have unblocked is bounded by its own budget, and every other settle pumps"],
  ["s", "the earlier-queued-same-name check in admit removed", " && !waiting.some((w) => w.key === key && w.seq < seq)", "", "every path that frees an earlier queued request for the name pumps it first, so none is ever left queued while a later one is admitted (defence in depth)"],
  ["s", "a later readiness waiter blocks an earlier queued request", "[...(readyHeld.get(key) ?? [])].some((h) => h < seq)", "readyHeld.has(key)"],
  ["s", "a timed-out running write gives up its name", 'else if (phase === "running") {\n                            overdue = true;', 'else if (phase === "running") {\n                            busyNames.delete(key);\n                            overdue = true;'],
  // Who waits for readiness, and info's own budget.
  ["s", "put and get no longer wait for readiness", 'const needsReady = isInfo || r.type === "secrets.put" || r.type === "secrets.get";', "const needsReady = isInfo;"],
  ["s", "file-only requests wait for readiness too", 'const needsReady = isInfo || r.type === "secrets.put" || r.type === "secrets.get";', "const needsReady = true;"],
  ["s", "a rotated key not reported", 'emit("secret_reencrypt_advised");', ";"],
];
runMutants({ root, files: F, tests: T, mutants: M });
