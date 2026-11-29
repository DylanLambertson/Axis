// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard core's closed answers (DC-4c; docs/design/discard-hunks.md section 10.4): every forbidden file step tried
// through the core, from every reachable state of the pinned matrix, answers a closed reason with fixed text; a refusal
// by the schema itself is `journal_refused`; anything else is a bare E_INTERNAL or E_UNAVAILABLE, never its text.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { AxisError, withTransaction } from "@axis/audit";
import { FILE_STATES, FILE_TRANSITIONS, type FileState } from "@axis/journal";
import { closed } from "../src/discard/errors.js";
import { cleanup, coreRig, D, type CoreRig } from "./discard-core-rig.js";
import { releaseLocks } from "./backup-store-lock.js";

const skip = process.platform === "linux" ? false : "the backup store needs /proc/self/fd (Linux)";
after(() => {
  releaseLocks();
  cleanup();
});
const STEPS = ["replacing", "written", "possibly_written", "not_applied"] as const;
const answer = (fn: () => unknown): string => {
  try {
    fn();
    return "ok";
  } catch (e) {
    assert.ok(e instanceof AxisError, String(e));
    assert.match(e.message, /^The discard (was refused|could not be recorded|backup store is unavailable|request is not valid)$/, "a fixed message");
    return String(e.detail["reason"] ?? e.code);
  }
};

/** A discard file in `state`, reached through the core (and a restore for the reservation states). */
async function fileIn(r: CoreRig, state: FileState): Promise<{ op: string; file: string }> {
  const { operationId: op, fileIds } = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: `s/${state}.ts`, before: Buffer.from(state), afterDigest: D(state) }] });
  const f = fileIds[0] as string;
  const close = (): void => void r.core.finish(op);
  if (state === "pending") return { op, file: f };
  if (state === "not_applied") return r.core.mark(op, f, "not_applied"), close(), { op, file: f };
  r.core.mark(op, f, "replacing");
  if (state === "replacing") return { op, file: f };
  if (state === "uncertain") return r.core.settle(op, () => "after"), { op, file: f };
  r.core.mark(op, f, state === "possibly_written" ? "possibly_written" : "written");
  close();
  if (state === "written" || state === "possibly_written") return { op, file: f };
  const rest = r.core.beginRestore({ workspaceId: r.workspace, sourceOperationId: op, fileIds: [f] });
  if (state === "reserved") return { op, file: f };
  r.core.mark(rest.operationId, f, "replacing");
  r.core.mark(rest.operationId, f, state === "restored" ? "written" : "possibly_written");
  r.core.finish(rest.operationId);
  return { op, file: f };
}

test("every forbidden step from every state of the matrix answers a closed reason through the core", { skip }, async () => {
  for (const from of FILE_STATES) {
    for (const to of STEPS) {
      if ((FILE_TRANSITIONS[from] as readonly string[]).includes(to)) continue;
      const r = await coreRig();
      const { op, file } = await fileIn(r, from);
      const got = answer(() => r.core.mark(op, file, to));
      assert.ok(["not_allowed", "journal_refused"].includes(got), `${from} -> ${to}: ${got}`);
      await r.store.close();
      releaseLocks();
    }
  }
});

test("a refusal by the schema itself is journal_refused; a defect is a bare E_INTERNAL; neither carries its text", { skip }, async () => {
  const r = await coreRig();
  const { operationId } = await r.core.beginDiscard({ workspaceId: r.workspace, hunkCount: 1, secretFindingCount: 0, files: [{ path: "a", before: Buffer.from("x"), afterDigest: D("y") }] });
  let trigger: unknown;
  try {
    r.db.prepare("UPDATE discard_operations SET state = 'done' WHERE id = ?").run(operationId);
  } catch (e) {
    trigger = e;
  }
  let wrapped: unknown;
  try {
    withTransaction(r.db, () => r.db.prepare("UPDATE discard_operations SET state = 'done' WHERE id = ?").run(operationId));
  } catch (e) {
    wrapped = e;
  }
  assert.equal(closed(wrapped).detail["reason"], "journal_refused", "inside the transaction wrapper too");
  const refused = closed(trigger);
  assert.equal(refused.detail["reason"], "journal_refused");
  assert.equal(/discard_|trigger|SQL|done/i.test(refused.message), false, refused.message);
  for (const defect of [new Error("disk I/O at /secret"), new AxisError("E_INTERNAL", "Database error", { sqlite: 10 }), "a string", null]) {
    const c = closed(defect);
    assert.equal(c.code, "E_INTERNAL");
    assert.deepEqual({ ...c.detail }, {});
  }
  assert.equal(closed(new AxisError("E_UNAVAILABLE", "The audit log is closed for shutdown", { reason: "audit_sealed" })).code, "E_UNAVAILABLE");
});
