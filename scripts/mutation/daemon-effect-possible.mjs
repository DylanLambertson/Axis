// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the daemon's request-scoped "effect possible" flag (HandlerContext.effectPossible, built in
// packages/daemon/src/execute.ts; docs/design/integrations-disconnect.md §2.1): a side-effecting handler that says its effect
// may have happened and then fails keeps its idempotency key unknown.
//
//   npm run build && node scripts/mutation/daemon-effect-possible.mjs "$PWD"
//
// Each mutant edits ONE compiled file under dist, runs the tests that must catch it, and restores the file (run.mjs). Lines
// with a fifth field are documented equivalents: they run and must survive. Not part of the gate: run it after a change to
// these files and state the result.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon/dist`;
const F = { x: `${D}/src/execute.js` };
const TESTS = [`${D}/test/effect-possible.test.js`, `${D}/test/journal-store.test.js`];
const T = { x: TESTS };
const CLOSURE = "effectPossible: () => {\n                if (sideEffecting)\n                    a.state.effectPossible = true;\n            },";
const M = [
  ["x", "the flag never set", CLOSURE, "effectPossible: () => {},"],
  ["x", "the flag honoured for a method that is not side-effecting", CLOSURE, "effectPossible: () => {\n                a.state.effectPossible = true;\n            },"],
  ["x", "the context lacks the function", CLOSURE, ""],
  ["x", "one function shared by every request", CLOSURE, "effectPossible: globalThis.__axisShared ??= () => {\n                if (sideEffecting)\n                    a.state.effectPossible = true;\n            },"],
];
runMutants({ root, files: F, tests: T, mutants: M });
