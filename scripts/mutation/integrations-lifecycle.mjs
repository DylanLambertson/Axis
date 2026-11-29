// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for PV-N2-disc slice 2, PR B1 (docs/design/integrations-disconnect.md §3): the per-integration lifecycle record
// and the read fences, before disconnect is served.
//
//   npm run build && node scripts/mutation/integrations-lifecycle.mjs "$PWD"
//
// Each mutant edits ONE compiled file under dist, runs the tests that must catch it, and restores the file (run.mjs). Lines
// with a fifth field are documented equivalents: they run and must survive. Not part of the gate: run it after a change to
// these files and state the result.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const H = `${root}/packages/daemon-host/dist`;
const F = { l: `${H}/src/integrations/lifecycle.js`, s: `${H}/src/integrations/service.js` };
const LIFE = [`${H}/test/integrations/lifecycle.test.js`, `${H}/test/integrations/service.test.js`];
const T = { l: LIFE, s: LIFE };
const M = [
  // Fence 1 and the pending state (S3).
  ["l", "a read is admitted while a disconnect is pending", "if (r.disconnecting)\n            return undefined;", ""],
  ["l", "disconnecting is never set", "r.disconnecting = true;", ";"],
  ["s", "fence 1 ignores a refused admission", 'lifecycle.admitRead(connector.id) ?? refuse("not_connected")', 'lifecycle.admitRead(connector.id) ?? { signal: new AbortController().signal, valid: () => true, release: () => undefined }'],
  // Fence 2 (S2), fence 3, fence 4 (S4).
  ["s", "fence 2 removed", '        if (invalidated())\n            return refusedReveal("not_connected");\n', ""],
  ["s", "fence 3 removed", '            if (!ticket.valid())\n                refuse("not_connected");\n', ""],
  ["s", "the send ignores the lifecycle signal", "AbortSignal.any([signal, ticket.signal])", "signal"],
  ["s", "the send's cause read from the combined signal", '                if (invalidated())\n                    return refuse("not_connected");\n', ""],
  // The two causes kept apart (the caller-cancel tests).
  ["s", "an invalidation wins over the caller's cancellation", "const invalidated = () => !signal.aborted && !ticket.valid();", "const invalidated = () => !ticket.valid();"],
  ["s", "the send's catch decided by the ticket alone (both causes answer not_connected)", '                if (invalidated())\n                    return refuse("not_connected");\n', '                if (!ticket.valid())\n                    return refuse("not_connected");\n'],
  // The combined mutant of §9: the generation comparison AND the abort both gone, only `disconnecting` left (S2).
  ["l", "validity reduced to the pending state", "valid: () => !r.disconnecting && r.generation === generation && !controller.signal.aborted,", "valid: () => !r.disconnecting,"],
  // The abort fan-out, its scope, and cleanup.
  ["l", "the abort fan-out removed", "for (const c of admitted)\n            c.abort();", ";"],
  ["l", "an invalidation aborts every integration's reads", "const admitted = [...r.controllers];", "const admitted = [...this.#records.values()].flatMap((x) => [...x.controllers]);"],
  ["s", "a ticket never released", "ticket.release();", ";"],
  // Documented equivalent: under the disconnect-only invariant every raise also aborts the admitted tickets, and fence 1
  // covers later reads, so the generation comparison alone changes no outcome (integrations-disconnect.md §9).
  ["l", "the generation comparison removed", "r.generation === generation && ", "", "every raise is paired with the abort of every admitted ticket"],
  ["l", "the aborted-ticket check removed", " && !controller.signal.aborted", "", "invalidate is the only writer of the generation and aborts in the same step, so a stale generation already covers every aborted ticket"],
  // Not a mutant here: linking the lifecycle controller to the caller's signal is not expressible in lifecycle.ts (it never
  // sees that signal), and under `invalidated()`'s caller guard it would change no outcome of the read path.
];
runMutants({ root, files: F, tests: T, mutants: M });
