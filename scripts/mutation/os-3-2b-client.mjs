// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the production renderer's daemon client (OS-3.2b PR A): the zod-free renderer port client, the reconnect
// core's close-before-adoption fix, the bridge's connect path, the rail rule, main's broker refund of a `not_ready` connect,
// the frame URL fragment rule, and the coalesced refusal log, over the compiled files.
//
//   npm run build && node scripts/mutation/os-3-2b-client.mjs "$PWD"
//
// Each mutant edits ONE file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs). Not part of
// the gate. The real-host conformance (test/packages/renderer-port-conformance.test.mjs) and the Electron smokes
// (smoke/client.test.mjs, smoke/connect.test.mjs) run the same code end to end.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const C = `${root}/packages/shell-core/dist`;
const A = `${root}/apps/desktop/dist/tsc`;
const F = {
  p: `${C}/src/daemon/axisRendererPortClient.js`,
  r: `${C}/src/daemon/axisDaemonReconnect.js`,
  b: `${A}/renderer/data/bridge.js`,
  k: `${A}/renderer/modules/railRule.js`,
  i: `${A}/main/renderer-ipc.js`,
  m: `${root}/packages/daemon-host/dist/src/main/connect-broker.js`,
  w: `${root}/packages/desktop-main/dist/src/window-registry.js`,
  q: `${C}/src/daemon/axisRateBudget.js`,
};
const T = {
  p: [`${C}/test/daemon/axisRendererPortClient.test.js`],
  r: [`${C}/test/daemon/axisDaemonReconnect.test.js`, `${C}/test/daemon/axisConnectBudget.test.js`],
  b: [`${A}/test/bridge-connect.test.js`, `${A}/test/project-actions.test.js`],
  k: [`${A}/test/rail-rule.test.js`, `${A}/test/frame.test.js`],
  i: [`${A}/test/renderer-ipc.test.js`],
  m: [`${root}/packages/daemon-host/dist/test/main-broker-refund.test.js`, `${root}/packages/daemon-host/dist/test/main-broker.test.js`],
  w: [`${root}/packages/desktop-main/dist/test/window-registry.test.js`],
  q: [`${C}/test/daemon/axisRendererPortClient.test.js`, `${C}/test/daemon/axisModuleSend.test.js`],
};
const M = [
  // The port client: frames.
  ["p", "P1 a forbidden key passes the frame walk", "if (typeof key !== 'string' || FORBIDDEN.has(key)) {", "if (typeof key !== 'string') {"],
  ["p", "P2 no depth cap and shared references pass", "if (typeof v !== 'object' || depth > AXIS_FRAME_MAX_DEPTH || seen.has(v)) {", "if (typeof v !== 'object') {"],
  ["p", "P3 a duplicate contract in the welcome", " || selected.has(c.id)) {", ") {"],
  ["p", "P4 an answer of any version", "f.ok === true && exactly(f, ['v', 'id', 'ok', 'result']) && f.v === 1 && typeof f.id", "f.ok === true && exactly(f, ['v', 'id', 'ok', 'result']) && typeof f.id"],
  ["p", "P5 the result not copied", "result: wireDataCopy(f.result) }", "result: f.result }"],
  ["p", "P6 a client-side code taken from the daemon", "typeof code === 'string' && code.startsWith('E_') ? code : undefined", "code"],
  // The port client: calls.
  ["p", "P7 an unselected contract sent", "        if (version === undefined) {\n            return Promise.reject(new AxisPortError('E_VERSION_UNSUPPORTED'));\n        }\n", ""],
  ["p", "P8 no cap on waiting calls", "if (this.#waiting.size >= Math.min(AXIS_PORT_MAX_PENDING, this.#welcome.maxInFlight) || ", "if (false || "],
  ["p", "P9 no cancel sent on abort", "                    cancel();\n                    settle(new AxisPortError('E_CANCELLED'));", "                    settle(new AxisPortError('E_CANCELLED'));"],
  ["p", "P10 no timeout", "}, this.#welcome.maxTimeoutMs + AXIS_PORT_ANSWER_MARGIN_MS);", "}, 1e9);"],
  ["p", "P11 a call settled twice", "if (!this.#waiting.delete(id)) {", "if (!this.#waiting.delete(id) && false) {", "every path to settle first checks the waiting table (a duplicate answer is dropped in #receive, abort and the timer test #waiting.has), so a second settle is never reached; the guard is a second layer"],
  ["p", "P13 a cancelled call's expected answer counted as dropped", "                this.#abandoned.set(id, this.#timers.set(() => this.#abandoned.delete(id), this.#welcome.maxTimeoutMs + AXIS_PORT_ANSWER_MARGIN_MS));\n", ""],
  ["p", "P14 the expected answer taken more than once", "                this.#abandoned.delete(answer.id);\n", ""],
  ["p", "P12 dropped frames never close the connection", "if (++this.#dropped > AXIS_PORT_MAX_DROPPED) {", "if (false) {"],
  // The reconnect core: a close before adoption.
  ["r", "R1 a dead connection adopted", "            if (closedEarly) {\n                releaseBound();\n                client.close();\n                this.failed();\n                return;\n            }\n", ""],
  ["r", "R2 an early close forgotten", "                closedEarly = true;\n", ""],
  // The bridge.
  ["b", "B1 another page's message taken", "if (event.source !== w || event.origin !== origin)", "if (false)"],
  ["b", "B2 two attempts at once", "    if (router.connect !== undefined)\n        return Promise.reject(new Error(\"busy\"));\n", ""],
  ["b", "B3 any nonce's answer taken", "if (answered !== nonce)", "if (false)"],
  ["b", "B4 an answer with no port or two taken", "if (ports.length !== 1 || (keys", "if ((keys"],
  ["b", "B5 main's error text passed on", 'typeof error === "string" && REASON.test(error) ? error : "refused"', 'String(error)'],
  ["b", "B6 the port's close not reported", "            port.onClose(onClose);\n", ""],
  ["b", "B7 a stray connect port left open after connecting", "    router.connected = true;\n", ""],
  ["b", "B8 a port inside a frame adopted", "        closeAll([...event.ports]); // a port inside a frame is never adopted\n", ""],
  ["b", "B9 no welcome bound on the attempt", "}, AXIS_WELCOME_TIMEOUT_MS);", "}, 1e9);"],
  // The rail rule.
  ["k", "K1 the rail blinks back on connecting", "    return shown; // connecting: as it was", "    return true;"],
  ["k", "K3 a degraded reconnect keeps the items hidden", 'if (status === "ready" || status === "degraded")', 'if (status === "ready")'],
  ["k", "K2 module items without a client", "if (!hasClient || status === undefined", "if (status === undefined"],
  // Main: the broker refund (its own commit).
  ["m", "M1 no refund", "            this.#refund(id);\n", ""],
  ["m", "M2 unbounded refunds", "        if (b.free < 1)\n            return;\n", ""],
  ["m", "M3 a refund past the burst", "b.tokens = Math.min(this.#burst, b.tokens + 1);", "b.tokens = b.tokens + 1;", "a refund always follows its own #take in the same call with no time between, so tokens are at most burst - 1 + 1; the min is a second layer (the test 'a refund never lifts the bucket past its burst' checks the outcome)"],
  ["m", "M5 a refund on a stop", "if (stopped !== undefined)\n                return refused(stopped);", "if (stopped !== undefined) {\n                this.#refund(id);\n                return refused(stopped);\n            }"],
  ["m", "M6 a refund for a refused sender", 'if (typeof id === "string")\n            return refused(id);', 'if (typeof id === "string") {\n            this.#refund(sender.codeWindowId);\n            return refused(id);\n        }'],
  ["m", "M4 a refund that spends nothing free", "        b.free -= 1;\n", ""],
  // Main: the frame URL fragment rule (its own commit).
  ["w", "W1 the fragment not accepted", "withoutFragment(frameUrl) !== entry.appUrl", "frameUrl !== entry.appUrl"],
  ["w", "W2 no length cap", "    if (url.length > MAX_FRAME_URL)\n        return undefined;\n", ""],
  ["w", "W3 everything after a # in the base", 'const at = url.indexOf("#");', 'const at = url.lastIndexOf("#");'],
  // Main: the coalesced refusal log.
  ["i", "I1 a line per refusal", "if (t - entry.at >= REFUSAL_LOG_INTERVAL_MS) {", "if (true) {"],
  // The fold after review.
  ["p", "P15 strays never reset by a good answer", "        this.#dropped = 0; // a good answer: strays before it do not add up\n", ""],
  ["p", "P16 the welcome's maxInFlight ignored", "Math.min(AXIS_PORT_MAX_PENDING, this.#welcome.maxInFlight)", "AXIS_PORT_MAX_PENDING"],
  ["p", "P17 no cap on the answers still due", " || this.#abandoned.size >= AXIS_PORT_MAX_PENDING) {", ") {"],
  ["b", "B10 a refusal's ports left open", "            if (error !== undefined) {\n                closeAll(ports);", "            if (error !== undefined) {"],
  ["b", "B11 any length of reason passed on", "const REASON = /^[a-z_]{1,40}$/;", "const REASON = /^[a-z_]+$/;"],
  ["b", "B12 the attempt's timer left running after an answer", "            clearTimeout(timer);\n", ""],
  ["k", "K4 the rail hidden during the first connect", "const shown = useRef(true);", "const shown = useRef(false);"],
  ["m", "M7 the free bucket uncapped after idling", "b.free = Math.min(this.#freeBurst, b.free + Math.max(0, now - b.freeAt) / this.#freeRefillMs);", "b.free = b.free + Math.max(0, now - b.freeAt) / this.#freeRefillMs;"],
  ["i", "I2 the leftover count never written at close", "            if (entry.pending > 0)", "            if (false)"],
  // OS-3.2b PR B: a due answer is forgotten only by its timer, and the connection's message budget.
  ["p", "P18 a due answer never forgotten", "this.#abandoned.set(id, this.#timers.set(() => this.#abandoned.delete(id), ", "this.#abandoned.set(id, this.#timers.set(() => undefined, "],
  ["p", "P20 a due answer's timer kept", "                this.#timers.clear(this.#abandoned.get(answer.id));\n", ""],
  ["p", "P21 the close keeps the due timers", "        for (const timer of this.#abandoned.values()) {\n            this.#timers.clear(timer);\n        }\n", ""],
  ["p", "P22 the oldest due answer forgotten past 64", "this.#abandoned.set(id, this.#timers.set(() => this.#abandoned.delete(id), this.#welcome.maxTimeoutMs + AXIS_PORT_ANSWER_MARGIN_MS));", "this.#abandoned.set(id, this.#timers.set(() => this.#abandoned.delete(id), this.#welcome.maxTimeoutMs + AXIS_PORT_ANSWER_MARGIN_MS)); if (this.#abandoned.size > AXIS_PORT_MAX_PENDING) this.#abandoned.delete(this.#abandoned.keys().next().value);"],
  ["p", "P19 no connection message budget", "        if (!this.#budget.take(AXIS_MESSAGES_PER_CALL)) {", "        if (false) {"],
  ["q", "Q1 a clock going back refills", "        if (t > this.#last) {", "        if (t !== this.#last) {", "the refill is linear in time: a step back subtracts what the step forward to the same time adds back, so the tokens at any later time are the same; what the guard keeps is that a clock going back refills nothing, which holds either way"],
  ["q", "Q2 a refill past the burst", "this.#tokens = Math.min(this.burst, this.#tokens + ((t - this.#last) * this.perSecond) / 1000);", "this.#tokens = this.#tokens + ((t - this.#last) * this.perSecond) / 1000;"],
  ["q", "Q3 a take with too few tokens", "        if (this.#tokens < n) {", "        if (this.#tokens < 0) {"],
  ["q", "Q4 a take spends nothing", "        this.#tokens -= n;\n", ""],
  ["q", "Q5 one message charged per call", "export const AXIS_MESSAGES_PER_CALL = 2;", "export const AXIS_MESSAGES_PER_CALL = 1;"],
];
runMutants({ root, files: F, tests: T, mutants: M });
