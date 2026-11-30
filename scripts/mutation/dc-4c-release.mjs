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
const ALL = ["discard-release", "discard-release-crash", "discard-release-guards", "discard-settle"].map((n) => `${D}/test/${n}.test.js`);
const T = { r: ALL, s: ALL };
const INTENT = "const state = journal.discards.releaseIntent(op);\n                    if (state === \"pending\")\n                        row(d.operation.workspaceId, op, \"start\", \"user\");\n                    let answer;";
const M = [
  // The release.
  ["r", "a release started inside an open transaction", 'if (deps.inTransaction())\n            throw discardError("not_allowed");\n        return operationId;', "return operationId;"],
  ["r", "a removal trusting an uncommitted state", 'if (deps.inTransaction())\n            throw discardError("not_allowed");\n        return journal.discardReads', "return journal.discardReads"],
  ["r", "the state not re-read before each removal", 'for (const f of journal.discardReads.privateFiles(operationId)) {\n            if (committedRelease(operationId) !== "pending")\n                throw discardError("not_allowed");', "for (const f of journal.discardReads.privateFiles(operationId)) {"],
  ["r", "a malformed id passed on", 'if (typeof operationId !== "string" || !OPERATION_ID.test(operationId))\n            throw discardError("not_allowed");', ""],
  ["r", "the approval consumed before the start row", INTENT, "const state = journal.discards.releaseIntent(op);\n                    let answer;"],
  ["r", "a truthy answer taken for approval", "if (answer !== true)", "if (!answer)"],
  ["r", "a throwing hook choosing the answer", "                    catch {\n                        throw discardError(\"not_allowed\"); // a throwing hook never chooses the caller's answer\n                    }", "                    catch (x) {\n                        throw x;\n                    }"],
  ["r", "consume read twice", "answer = consume.call(approval, op);", "answer = approval.consume(op);"],
  ["r", "a restore released", '                    if (d === undefined || d.operation.kind !== "discard")\n                        throw discardError("operation_not_found");\n                    // The journal', '                    if (d === undefined)\n                        throw discardError("operation_not_found");\n                    // The journal'],
  ["r", "no deletion after the intent", "                await complete(op, \"user\");\n                return { released: true };", "                return { released: true };"],
  ["r", "a deletion without a recorded intent (the first check)", 'if (committedRelease(operationId) !== "pending")\n            throw discardError("not_allowed");\n        for', "for"],
  ["r", "a finalisation without the deletion", "for (const f of journal.discardReads.privateFiles(operationId)) {", "for (const f of []) {"],
  ["r", "a second finalisation attempted", 'if (now === "done")\n                return; // another settlement finished first: its row is the one', ""],
  ["r", "no done row", '            row(d.operation.workspaceId, operationId, "done", actor);', ""],
  ["r", "settlement's done row written as the user", 'await complete(entry(operationId), "daemon");', 'await complete(entry(operationId), "user");'],
  ["r", "concurrent completions not joined", "if (running !== undefined)\n            return running;", ""],
  // The settlement.
  ["s", "a coerced observation taken for a digest", 'return typeof got !== "string" ? "neither" : got === after', "return got == after ? \"after\" : got == before ? \"before\" : \"neither\"; (got === after"],
  ["s", "no deadline per operation", "if (budgetMs <= 0)\n            return \"neither\";", ""],
  ["s", "a stuck release unexplained", 'deps.onDiagnostic?.("release_stuck"); // fail closed, and say why, in a closed word', ""],
  ["s", "a second start run again", "if (settled)\n                return;\n            starting ??=", "starting ="],
  ["s", "settlement before the sweep", "        if (deps.store.sweepState() !== \"done\")\n            throw unavailable();\n        await each((u) => u.release === \"pending\", (id) => deps.release.completePending(id).catch((e) => {\n            deps.onDiagnostic?.(\"release_stuck\"); // fail closed, and say why, in a closed word\n            throw e;\n        }));\n        await each((u) => u.state === \"open\", settleOpen);\n", "        await each((u) => u.release === \"pending\", (id) => deps.release.completePending(id).catch((e) => {\n            deps.onDiagnostic?.(\"release_stuck\"); // fail closed, and say why, in a closed word\n            throw e;\n        }));\n        await each((u) => u.state === \"open\", settleOpen);\n        if (deps.store.sweepState() !== \"done\")\n            throw unavailable();\n"],
  ["s", "open operations settled before pending releases", "        await each((u) => u.release === \"pending\", (id) => deps.release.completePending(id).catch((e) => {\n            deps.onDiagnostic?.(\"release_stuck\"); // fail closed, and say why, in a closed word\n            throw e;\n        }));\n        await each((u) => u.state === \"open\", settleOpen);\n", "        await each((u) => u.state === \"open\", settleOpen);\n        await each((u) => u.release === \"pending\", (id) => deps.release.completePending(id).catch((e) => {\n            deps.onDiagnostic?.(\"release_stuck\"); // fail closed, and say why, in a closed word\n            throw e;\n        }));\n", "equivalent: an open operation and a pending release never share a workspace (one unresolved operation each), and neither step reads the other's rows"],
  ["s", "no pending release completed", "        await each((u) => u.release === \"pending\", (id) => deps.release.completePending(id).catch((e) => {\n            deps.onDiagnostic?.(\"release_stuck\"); // fail closed, and say why, in a closed word\n            throw e;\n        }));\n", ""],
  ["s", "a failed observation read as after", "        catch {\n            return \"neither\";\n        }", "        catch {\n            return \"after\";\n        }"],
  ["s", "ready without the settlement", "const ready = () => settled && deps.store.sweepState() === \"done\" && deps.store.live();", "const ready = () => deps.store.sweepState() === \"done\" && deps.store.live();"],
  ["s", "ready without the store live", "const ready = () => settled && deps.store.sweepState() === \"done\" && deps.store.live();", "const ready = () => settled && deps.store.sweepState() === \"done\";"],
  ["s", "the workspace's newest operation taken for its unresolved one", "journal.discardReads.unresolvedIn(workspaceId)", "journal.discardReads.list(workspaceId, { limit: 1 }).items.find((u) => u.state === \"open\" || u.release === \"pending\")"],
  ["s", "a running call settled", "if (running(latest.operationId))", "if (false)"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
