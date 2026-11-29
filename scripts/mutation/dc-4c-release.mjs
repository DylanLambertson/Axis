// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the discard release and settlement (DC-4c-3b: packages/daemon-host/src/discard/release.ts and
// settle.ts): the approval inside the intent, the intent before the deletion, one finalisation, the startup order, the
// readiness predicate and a failed observation.
//
//   npm run build && node scripts/mutation/dc-4c-release.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
// Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const F = { r: `${D}/src/discard/release.js`, s: `${D}/src/discard/settle.js` };
const ALL = ["discard-release", "discard-release-crash", "discard-settle"].map((n) => `${D}/test/${n}.test.js`);
const T = { r: ALL, s: ALL };
const INTENT = "const state = journal.discards.releaseIntent(operationId);\n                    if (state === \"pending\")\n                        row(d.operation.workspaceId, operationId, \"start\");\n                    if (approval.consume(operationId) !== true)\n                        throw discardError(\"not_allowed\");";
const M = [
  ["r", "the approval consumed before the journal's refusals", INTENT, "if (approval.consume(operationId) !== true)\n                        throw discardError(\"not_allowed\");\n                    const state = journal.discards.releaseIntent(operationId);\n                    if (state === \"pending\")\n                        row(d.operation.workspaceId, operationId, \"start\");"],
  ["r", "the approval consumed before the start row", INTENT, "const state = journal.discards.releaseIntent(operationId);\n                    if (approval.consume(operationId) !== true)\n                        throw discardError(\"not_allowed\");\n                    if (state === \"pending\")\n                        row(d.operation.workspaceId, operationId, \"start\");"],
  ["r", "the approval's answer ignored", "if (approval.consume(operationId) !== true)", "if (approval.consume(operationId) === undefined && false)"],
  ["r", "no start row", 'if (state === "pending")\n                        row(d.operation.workspaceId, operationId, "start");\n', ""],
  ["r", "the deletion before the intent", "                await complete(operationId);\n                return { released: true };", "                return { released: true };"],
  ["r", "a deletion without a recorded intent", 'if (d.operation.release !== "pending")\n            throw discardError("not_allowed");', ""],
  ["r", "a finalisation without the deletion", "for (const f of journal.discardReads.privateFiles(operationId))", "for (const f of [])"],
  ["r", "a second finalisation attempted", 'if (now === "done")\n                return; // another settlement finished first: its row is the one', ""],
  ["r", "no done row", '            row(d.operation.workspaceId, operationId, "done");', ""],
  ["s", "settlement before the sweep", "        if (deps.store.sweepState() !== \"done\")\n            throw unavailable();\n        await each((u) => u.release === \"pending\", (id) => deps.release.completePending(id));\n        await each((u) => u.state === \"open\", settleOpen);", "        await each((u) => u.release === \"pending\", (id) => deps.release.completePending(id));\n        await each((u) => u.state === \"open\", settleOpen);\n        if (deps.store.sweepState() !== \"done\")\n            throw unavailable();"],
  ["s", "open operations settled before pending releases", "        await each((u) => u.release === \"pending\", (id) => deps.release.completePending(id));\n        await each((u) => u.state === \"open\", settleOpen);", "        await each((u) => u.state === \"open\", settleOpen);\n        await each((u) => u.release === \"pending\", (id) => deps.release.completePending(id));", "equivalent: an open operation and a pending release never share a workspace (one unresolved operation each), and neither step reads the other's rows"],
  ["s", "no pending release completed", "        await each((u) => u.release === \"pending\", (id) => deps.release.completePending(id));\n", ""],
  ["s", "a failed observation read as after", "        catch {\n            return \"neither\";\n        }", "        catch {\n            return \"after\";\n        }"],
  ["s", "ready without the settlement", "const ready = () => settled && deps.store.sweepState() === \"done\" && deps.store.live();", "const ready = () => deps.store.sweepState() === \"done\" && deps.store.live();"],
  ["s", "ready without the store live", "const ready = () => settled && deps.store.sweepState() === \"done\" && deps.store.live();", "const ready = () => settled && deps.store.sweepState() === \"done\";"],
  ["s", "the workspace's newest operation taken for its unresolved one", "journal.discardReads.unresolvedIn(workspaceId)", "journal.discardReads.list(workspaceId, { limit: 1 }).items.find((u) => u.state === \"open\" || u.release === \"pending\")"],
  ["s", "a running call settled", "if (running(latest.operationId))", "if (false)"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
