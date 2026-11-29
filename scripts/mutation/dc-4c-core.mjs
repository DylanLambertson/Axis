// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the discard core (DC-4c-3a: packages/daemon-host/src/discard/): the publication order, the audit in
// the intent's transaction, the quotas, a restore's rows from its source, and the digest-checked read.
//
//   npm run build && node scripts/mutation/dc-4c-core.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
// Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const F = { c: `${D}/src/discard/core.js`, e: `${D}/src/discard/errors.js` };
const ALL = ["discard-core", "discard-core-restore", "discard-core-crash", "discard-core-errors"].map((n) => `${D}/test/${n}.test.js`);
const T = { c: ALL, e: ALL };
const PUTS = "for (const f of files) {\n                    await deps.store.put(operationId, f.fileId, f.before);\n                    put.push(f.fileId);\n                }\n";
const BEGIN_END = "                    auditRow(operationId, \"start\", req.secretFindingCount);\n                });\n";
const M = [
  ["c", "the journal written before the blobs", `${PUTS}                transact(() => {`, "transact(() => {"],
  ["c", "the start audit outside the intent's transaction", BEGIN_END, "                });\n                    auditRow(operationId, \"start\", req.secretFindingCount);\n"],
  ["c", "a spoofed typed array taken", 'if (brandOf.call(v) !== "Uint8Array")\n            return undefined;', ""],
  ["c", "a subclass's own length trusted", "const n = byteLengthOf.call(v);", "const n = v.byteLength;"],
  ["c", "an after digest of any form", ' || !DIGEST.test(afterDigest))', ")"],
  ["c", "a null file read", 'if (f === null || typeof f !== "object")\n                throw discardError("not_allowed");', ""],
  ["c", "a failing read judged before the release is re-read", "if (storeFailed)\n                    throw unavailable();", ""],
  ["c", "a refused intent's blobs left", "for (const f of put)", "for (const f of [])"],
  ["c", "the workspace state not checked again in the transaction", "ready(req.workspaceId); // again: the awaits above let the workspace move on", ""],
  ["c", "the journal quota not checked again in the transaction", "journalQuota(req.workspaceId, bytes);", ""],
  ["c", "a store that cannot read reported as a lost backup", "throw unavailable();", "return undefined;"],
  ["c", "a release done mid-read reported as pending", 'if (now === "done")\n                    throw discardError("backup_released");', ""],
  ["c", "orphan blobs not counted", "orphans += bytes;", "orphans += 0;"],
  ["c", "no workspace quota", "kept.operations + 1 > WORKSPACE_OPERATIONS || kept.bytes + orphans + adding > WORKSPACE_BYTES", "false"],
  ["c", "a workspace in any state", 'w === undefined || w.state !== "READY"', "w === undefined"],
  ["c", "restore_uncertain restored without acceptUncertain", '(row.state === "uncertain" || row.state === "restore_uncertain")', '(row.state === "uncertain")'],
  ["c", "a restore's digests taken the wrong way round", "beforeDigest: row.afterDigest, afterDigest: row.beforeDigest", "beforeDigest: row.beforeDigest, afterDigest: row.afterDigest"],
  ["c", "a backup read without its digest check", 'bytes === undefined || contentDigest(bytes) !== row.beforeDigest', "bytes === undefined"],
  ["c", "a pending release not re-read after the store", 'if (now !== "none")\n                    throw discardError("release_pending");', ""],
  ["e", "a schema refusal as a bare internal error", 'if (e.code === "E_INTERNAL" && e.detail["sqlite"] === SQLITE_CONSTRAINT)\n            return discardError("journal_refused");', ""],
  ["e", "a raw schema refusal as a bare internal error", '(raw.errcode & 0xff) === SQLITE_CONSTRAINT)', "false)"],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
