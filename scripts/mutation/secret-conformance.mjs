// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for PV-N0c-2 PR N3 (docs/design/secret-broker-main.md §4): the conformance list against the real store (through
// apps/desktop's run, which reaches the list by the `test` export condition) and against the model FakeSecretsMain (through
// daemon-host's run). Each §4 pair is a mutant here that its scenario must kill; the bundle pairs (the test condition turned on,
// a relative import around the exports map) are in-memory esbuild builds in apps/desktop/test/bundle.test.mjs.
//
//   npm run build && node scripts/mutation/secret-conformance.mjs "$PWD"
//
// Each mutant edits ONE compiled file under dist, runs the tests that must catch it, and restores the file (run.mjs). Not part
// of the gate: run it after a change to these files and state the result.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const H = `${root}/packages/daemon-host/dist`;
const F = { s: `${H}/src/main/secret-store.js`, r: `${H}/src/main/secret-readiness.js`, f: `${H}/testing/secrets-main.js` };
const REAL = [`${root}/apps/desktop/dist/tsc/test/secrets-conformance.test.js`];
const T = { s: REAL, r: REAL, f: [`${H}/test/secrets-conformance.test.js`] };
const M = [
  // The real store, through the real list.
  ["s", "an overdue run gives up its slot", "overdue = true;\n                            noteOverdue();", "overdue = true;\n                            running -= 1;\n                            pump();\n                            noteOverdue();"],
  ["s", "an overdue run gives up its name", "overdue = true;\n                            noteOverdue();", "overdue = true;\n                            busyNames.delete(key);\n                            pump();\n                            noteOverdue();"],
  ["s", "an expired waiting put stays queued and runs", "waiting.splice(at, 1);\n                            outstanding -= 1;", ";"],
  ["s", "no request refused at the caps", "if (outstanding >= MAX_OUTSTANDING || (!runsNow && waiting.length >= MAX_WAITING)) {", "if (false) {"],
  ["s", "info queued behind the slots", "if (isInfo) {", "if (isInfo && running < MAX_RUNNING) {"],
  ["s", "a metadata mismatch accepted", "if (r.meta.backend !== n.backend || r.meta.protection !== n.protection)\n                    throw new Refusal(\"refused\", \"secret_refused_elsewhere\");", ";"],
  ["s", "a v10 record read as protected", "protection: linux ? prefixProtection(ct) :", 'protection: linux ? "os_protected" :'],
  ["s", "file-only requests wait for readiness", 'const needsReady = isInfo || r.type === "secrets.put" || r.type === "secrets.get";', "const needsReady = true;"],
  ["r", "the readiness waiter cap removed", "if (waiters.size >= MAX_READY_WAITERS)\n                return false;", ""],
  // The model: main's numbers and its info bypass.
  ["f", "the model runs 8 at once", "this.#maxRunning = options.maxRunning ?? 2;", "this.#maxRunning = options.maxRunning ?? 8;"],
  // Documented equivalent: with 2 running and 4 waiting, at most 6 are ever outstanding (an expired waiter leaves, an overdue run
  // keeps its slot), so the fence of 6 is never what refuses; it is kept, as in the store, so a change to either cap stays bounded.
  ["f", "the model allows 8 outstanding", "this.#maxOutstanding = options.maxOutstanding ?? 6;", "this.#maxOutstanding = options.maxOutstanding ?? 8;", "running plus waiting is at most 2 + 4 = 6, so the waiting cap refuses first"],
  ["f", "the model admits a fifth readiness waiter", "if (this.#readyWaiters.size >= MAX_READY_WAITERS) {", "if (false) {"],
  ["f", "a waiter woken by the model's readiness gets a fresh budget", "this.#admit(m, op, name, send, failed, timer, (f) => (onBudget = f), { before, slot, free, leave });", "this.#timers.clear(timer);\n                const fresh = this.#timers.set(() => onBudget(), this.#budget[op]);\n                this.#admit(m, op, name, send, failed, fresh, (f) => (onBudget = f), { before, slot, free, leave });"],
  ["f", "a readiness waiter in the model keeps no place for its name", "if (name !== undefined)\n                this.#held.set(name, slot);", ";"],
  ["f", "the model's readiness waiters take slots", 'if (this.#readinessHeld && (op === "info" || op === "put" || op === "get")) {', 'if (this.#readinessHeld && (op === "info" || op === "put" || op === "get" || op === "list" || op === "meta" || op === "remove")) {'],
  ["f", "the model refuses info at saturation", 'if (op === "info")\n            return refuse(', 'if (op === "info" && this.#outstanding < this.#maxOutstanding)\n            return refuse('],
  ["f", "an expired waiter in the model still runs", 'st.phase = "left";', ";"],
];
runMutants({ root, files: F, tests: T, mutants: M, nodeArgs: ["--conditions=test"] });
