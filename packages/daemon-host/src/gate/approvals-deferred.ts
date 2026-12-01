// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The gate's deferred spend (DC-4f; docs/design/discard-handler.md section 7): for the one tier-4 method whose handler
// spends the approval itself, synchronously, inside its own journal transaction (`releaseBackup`), so a release the
// journal refuses costs the user nothing. Every check `execute` makes before its spend is made here, before the action.
import { ApprovalError, type ApprovalContent, type ApprovalInput, type DeferredApproval } from "@axis/daemon";
import type { ChallengeManager, ConfirmedAction } from "@axis/challenge";
import type { ChallengeReference } from "@axis/protocol";

export interface DeferredGateParts {
  readonly manager: Pick<ChallengeManager, "prepare">;
  /** `execute`'s own checks before a spend (preflight, the issued tier, a plugin's binding); a refusal costs nothing. */
  readonly beforeSpend: (input: ApprovalInput, approval: ChallengeReference) => { readonly issuedAt: number | undefined };
  readonly forget: (challengeId: string) => void;
  readonly issuedTiers: { delete(challengeId: string): unknown };
  readonly toGateError: (e: unknown) => Error;
}

export async function executeDeferred<T>(
  parts: DeferredGateParts,
  input: ApprovalInput,
  approval: ChallengeReference,
  content: ApprovalContent,
  action: (deferred: DeferredApproval) => Promise<T>,
): Promise<T> {
  // Tier 4 only: an approval below it was never confirmed natively, and must never be spent by a handler.
  if (input.tier !== 4) throw new ApprovalError("E_INVALID_ARGUMENT");
  parts.beforeSpend(input, approval); // includes: the challenge was issued at the tier this call claims, 4
  let prepared;
  try {
    prepared = parts.manager.prepare(
      approval.challengeId,
      { actor: input.actor, connectionId: input.connectionId },
      { contract: input.contract, version: input.contractVersion, method: input.method, args: input.args, requestDigest: input.digest, target: content.target, currentContentDigest: content.contentDigest },
    );
  } catch (e) {
    throw parts.toGateError(e);
  }
  const spentNow = (): void => {
    parts.forget(approval.challengeId);
    parts.issuedTiers.delete(approval.challengeId);
  };
  const handle = prepared;
  let result: T;
  try {
    result = await action(
      Object.freeze({
        spend: (): ConfirmedAction => {
          try {
            return handle.spend();
          } catch (e) {
            throw parts.toGateError(e);
          }
        },
      }),
    );
  } catch (error) {
    handle.close();
    handle.recordRefusal(); // a refused spend's row went down with the handler's transaction
    if (!handle.spent) throw error; // nothing was spent: the challenge stays confirmed for a retry
    spentNow();
    let failure: unknown;
    try {
      handle.failed(error); // records the completion as failed, and always throws the action's closed failure
    } catch (e) {
      failure = e;
    }
    throw parts.toGateError(failure);
  }
  handle.close();
  handle.recordRefusal();
  // Nothing spent: no completion row. The pipeline refuses a success whose handler never spent (its own count of a spend
  // that returned), so a handler that swallowed a refused spend is refused too.
  if (!handle.spent) return result;
  spentNow();
  try {
    handle.succeeded();
  } catch (e) {
    throw parts.toGateError(e);
  }
  return result;
}
