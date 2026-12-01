// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The release handler on the discard handler rig, with the REAL challenge manager whose audit rows go to the rig's audit
// log, on the journal's own database (as the host composes it), and the gate's REAL deferred spend (DC-4f).
import { createHash } from "node:crypto";
import { ChallengeManager } from "@axis/challenge";
import type { ApprovalInput } from "@axis/daemon";
import { createChallengeAuditSink } from "../src/gate/audit-sink.js";
import { executeDeferred } from "../src/gate/approvals-deferred.js";
import { createReleaseHandler } from "../src/discard/release-handler.js";
import type { HandlerRig } from "./discard-handler-rig.js";

const CONN = "conn-1".padEnd(22, "_");
const CONTENT = createHash("sha256").update("the backup").digest("hex");

export function releaseRig(r: HandlerRig, o: { failAudit?: (e: { payload?: Record<string, unknown> }) => boolean } = {}) {
  const clock = { mono: 1_000 };
  const manager = new ChallengeManager({ audit: createChallengeAuditSink({ append: (e) => (o.failAudit?.(e as never) === true ? ((): never => { throw new Error("audit down"); })() : r.log.append(e as never)) }), monotonic: () => clock.mono, now: () => 1_700_000_000_000 });
  const handler = createReleaseHandler({ journal: r.journal, mutex: r.deps.mutex, settlement: r.settlement, running: r.running, release: r.release });
  const target = `workspace:${r.workspaceId}`;
  const argsOf = (operationId: string) => ({ id: r.workspaceId, operationId });
  /** A tier-4 challenge for releasing `operationId`, resolved and natively confirmed by the user. */
  const approve = (operationId: string, tier: 3 | 4 = 4): string => {
    const c = manager.issue({ contract: "axis.worktrees", version: 1, method: "releaseBackup", target, args: argsOf(operationId), contentDigest: CONTENT, actor: "user", connectionId: CONN, windowId: "w", tier });
    const proof = manager.takeNativeProof(c.challengeId);
    manager.resolve({ actor: "user", windowId: "w" }, { challengeId: c.challengeId, decision: "approve", digest: c.digest });
    if (proof !== null) manager.confirmNative({ windowId: "w" }, { challengeId: c.challengeId, proof, confirmed: true });
    return c.challengeId;
  };
  /** One release call as the pipeline makes it: the gate's deferred spend around the handler. */
  const call = async (operationId: string, challengeId: string, o: { actor?: string; signal?: AbortSignal; afterSpend?: () => void; beforeSpend?: () => void } = {}): Promise<unknown> => {
    const input = { tier: 4, actor: "user", connectionId: CONN, contract: "axis.worktrees", contractVersion: 1, method: "releaseBackup", args: argsOf(operationId), identity: { clientKind: "desktop" } } as unknown as ApprovalInput;
    return executeDeferred(
      { manager, beforeSpend: () => ({ issuedAt: 4 }), forget: () => undefined, issuedTiers: new Set<string>(), toGateError: (e) => e as Error },
      input,
      { challengeId },
      { target, contentDigest: CONTENT },
      async (deferred) => {
        const base = r.context(o.signal, o.actor) as unknown as Record<string, unknown>;
        const spendApproval = () => {
          o.beforeSpend?.();
          const covered = deferred.spend();
          o.afterSpend?.();
          return covered;
        };
        return handler({ ...base, spendApproval } as never, { id: r.workspaceId, operationId } as never);
      },
    );
  };
  /** Is the approval still good? (a fresh spend of it succeeds, or is refused). */
  const stillGood = (operationId: string, challengeId: string): boolean => {
    try {
      manager.prepare(challengeId, { actor: "user", connectionId: CONN }, { contract: "axis.worktrees", version: 1, method: "releaseBackup", args: argsOf(operationId), target, currentContentDigest: CONTENT }).close();
      return true;
    } catch {
      return false;
    }
  };
  const challengeRows = (): Array<{ outcome: string; phase: unknown; ref: unknown }> =>
    (r.db.prepare("SELECT outcome, payload FROM audit_events WHERE action = 'tier4.execute' ORDER BY seq").all() as Array<{ outcome: string; payload: string }>).map((x) => {
      const p = JSON.parse(x.payload) as Record<string, unknown>;
      return { outcome: x.outcome, phase: p["phase"], ref: p["ref"] };
    });
  return { manager, handler, approve, call, stillGood, challengeRows, clock };
}
