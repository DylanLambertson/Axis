// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the discard core (DC-4c-3a: packages/daemon-host/src/discard/): the publication order, the audit in
// each transaction, the quotas, the request read once, a restore's rows from its source, the bound backup read, and the
// closed errors.
//
//   npm run build && node scripts/mutation/dc-4c-core.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
// Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const F = { c: `${D}/src/discard/core.js`, e: `${D}/src/discard/errors.js`, p: `${root}/packages/audit/dist/src/payload-policy.js` };
const ALL = ["discard-core", "discard-core-restore", "discard-core-crash", "discard-core-errors", "discard-core-hostile"].map((n) => `${D}/test/${n}.test.js`);
const T = { c: ALL, e: ALL, p: ALL };
const PUTS = "                inFlight.add(operationId);\n                for (const f of files) {\n                    const stored = await deps.store.put(operationId, f.fileId, f.before);\n                    put.push(f.fileId);\n                    if (stored.digest !== contentDigest(f.before))\n                        throw internal(); // the store wrote other bytes than these\n                }\n";
const START = "                    auditRow(operationId, \"start\", \"user\", r.secretFindingCount);\n                });\n";
const M = [
  // The order and the transaction.
  ["c", "the journal written before the blobs", `${PUTS}                transact(() => {`, "                transact(() => {"],
  ["c", "the start audit outside the intent's transaction", START, "                });\n                    auditRow(operationId, \"start\", \"user\", r.secretFindingCount);\n"],
  ["c", "a restore's start audit outside its transaction", "                    auditRow(operationId, \"start\", \"user\");\n                });\n                return { operationId };", "                });\n                auditRow(operationId, \"start\", \"user\");\n                return { operationId };"],
  ["c", "a finish's audit failure swallowed", 'auditRow(op, to === "done" ? "done" : "partial", "user", undefined, sweep);', 'try { auditRow(op, to === "done" ? "done" : "partial", "user", undefined, sweep); } catch {}'],
  ["c", "a settlement's audit failure swallowed", 'auditRow(op, "reconciled", actor === "user" ? "user" : "daemon", undefined, sweep);', 'try { auditRow(op, "reconciled", actor === "user" ? "user" : "daemon", undefined, sweep); } catch {}'],
  ["c", "a settlement written as the user", 'auditRow(op, "reconciled", actor === "user" ? "user" : "daemon", undefined, sweep);', 'auditRow(op, "reconciled", "user", undefined, sweep);'],
  ["c", "the workspace state not checked again in the transaction", "ready(r.workspaceId); // again: the awaits above let the workspace move on", ""],
  ["c", "the journal quota not checked again in the transaction", "journalQuota(r.workspaceId, bytes);", ""],
  ["c", "the in-transaction quota ignoring the new bytes", "kept.bytes + adding > WORKSPACE_BYTES)", "kept.bytes > WORKSPACE_BYTES)"],
  // Checks before any effect.
  ["c", "a core call before the store's sweep", "                swept();\n                const r = snapshot(req, ws);", "                const r = snapshot(req, ws);"],
  ["c", "a workspace in any state", 'if (w === undefined || w.state !== "READY")', "if (w === undefined)"],
  ["c", "the READY pre-check dropped", "                ready(r.workspaceId);\n                const files", "                const files"],
  ["c", "the 16 MiB pre-check dropped", 'if (bytes > OPERATION_BYTES)\n                    throw discardError("backup_quota");', ""],
  ["c", "a null file or a hole read", 'if (f === null || typeof f !== "object")', "if (f === null)"],
  ["c", "a malformed path taken", ' || !path.isWellFormed())', ")"],
  ["c", "a spoofed typed array taken", 'if (brandOf.call(v) !== "Uint8Array")\n            return undefined;', ""],
  ["c", "a subclass's own length trusted", "const n = byteLengthOf.call(v);", "const n = v.byteLength;"],
  ["c", "an after digest of any form", " || !DIGEST.test(afterDigest))", ")"],
  ["c", "a refused intent's blobs left", "for (const f of put)", "for (const f of [])"],
  ["c", "a store that wrote other bytes accepted", "if (stored.digest !== contentDigest(f.before))\n                        throw internal(); // the store wrote other bytes than these", ""],
  // Quotas.
  ["c", "orphan blobs not counted", "orphans += bytes;", "orphans += 0;"],
  ["c", "in-flight intents counted as orphans", "if (!inFlight.has(op) && !journal.discardReads.isLive(op))", "if (!journal.discardReads.isLive(op))"],
  ["c", "a usage() failure ignored", "const usage = await deps.store.usage().catch(() => Promise.reject(unavailable()));", "const usage = await deps.store.usage().catch(() => new Map());"],
  ["c", "no workspace quota", "kept.operations + 1 > WORKSPACE_OPERATIONS || kept.bytes + orphans + adding > WORKSPACE_BYTES", "false"],
  ["c", "1,001 retained operations allowed", "kept.operations + 1 > WORKSPACE_OPERATIONS || kept.bytes + orphans", "kept.operations > WORKSPACE_OPERATIONS || kept.bytes + orphans"],
  // A restore.
  ["c", "restore_uncertain restored without acceptUncertain", '(row.state === "uncertain" || row.state === "restore_uncertain")', '(row.state === "uncertain")'],
  ["c", "acceptUncertain taken when truthy", "acceptUncertain !== true)", "!acceptUncertain)"],
  ["c", "a restore's digests taken the wrong way round", "beforeDigest: row.afterDigest, afterDigest: row.beforeDigest", "beforeDigest: row.beforeDigest, afterDigest: row.afterDigest"],
  ["c", "a restore recording the source's bytes", "afterDigest: row.beforeDigest, bytes: 0 });", "afterDigest: row.beforeDigest, bytes: row.bytes });"],
  ["c", "in-flight ids never removed", ["                inFlight.delete(operationId);\n                for (const f of put)", "            finally {\n                inFlight.delete(operationId);\n            }"], ["                for (const f of put)", "            finally {\n            }"]],
  ["c", "a usage size taken unchecked", "if (!Number.isFinite(bytes) || bytes < 0)\n                throw unavailable();", ""],
  ["c", "a caller's id passed to the journal unchecked", 'if (typeof v !== "string" || !OPERATION_ID.test(v))\n            throw discardError("not_allowed");', ""],
  ["c", "a restore naming one file twice", 'if (seen.has(fileId))\n                        throw discardError("not_allowed");', ""],
  // The read.
  ["c", "a backup read before the store's sweep", "                swept();\n                const restore = journal.discardReads.detail(id(restoreOperationId));", "                const restore = journal.discardReads.detail(id(restoreOperationId));"],
  ["c", "a read not bound to the reserving restore", "journal.discardReads.reservedBy(sourceId, id(fileId)) !== restoreOperationId", "false"],
  ["c", "a backup read without its digest check", "bytes === undefined || contentDigest(bytes) !== row.beforeDigest", "bytes === undefined"],
  ["c", "a pending release not re-read after the store", 'if (now !== "none")\n                    throw discardError("release_pending");', ""],
  ["c", "a store that cannot read reported as a lost backup", "if (storeFailed)\n                    throw unavailable();", ""],
  // The errors.
  ["e", "a wrapped schema refusal as a bare internal error", '(sqlite & 0xff) === SQLITE_CONSTRAINT)\n                return discardError("journal_refused");', '(sqlite & 0xff) === -1)\n                return discardError("journal_refused");'],
  ["e", "a raw schema refusal as a bare internal error", "(raw.errcode & 0xff) === SQLITE_CONSTRAINT)", "false)"],
  ["e", "a raw busy database as a defect", "if ((raw.errcode & 0xff) === SQLITE_BUSY)", "if (false)"],
  ["e", "closed() throwing on a hostile error", "    catch {\n        return internal();\n    }\n}", "    catch (x) {\n        throw x;\n    }\n}"],
  ["e", "a defect's message passed on", "    if (e instanceof Error && e.name === \"StoreRefusal\")", "    if (e instanceof Error && !(e instanceof AxisError) && e.name !== \"StoreRefusal\")\n        return new AxisError(\"E_INTERNAL\", e.message);\n    if (e instanceof Error && e.name === \"StoreRefusal\")"],
  // The audit allowlist.
  ["p", "a count kept whatever its value", "(counts?.includes(key) === true && !isCount(value))", "false"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
