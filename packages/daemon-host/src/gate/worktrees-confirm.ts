// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import type { ApprovalContent, ApprovalInput } from "@axis/daemon";
import { markDiscardConfirmed } from "@axis/worktrees/daemon-confirm";
import { createApprovals, type Approvals, type ApprovalsDeps } from "./approvals.js";

/**
 * The confirmation inputs of the worktree calls that discard data (design section 5.2, `docs/packages/daemon-host.md` "Calling
 * `@axis/worktrees` from the daemon"). This is the one file that may import `@axis/worktrees/daemon-confirm`: a
 * handler can never make the token that lets `finalise` or `remove` delete a dirty workspace.
 *
 * `worktreesCapability` runs inside the gate's approval action, AFTER the approval was spent, and binds the token to
 * what the user confirmed: the workspace named by `content.target`, the operation (the method) and the fingerprint
 * the content hook computed under the lock (`content.contentDigest`). The token lives 30 seconds on a monotonic
 * clock and the first `finalise` or `remove` that accepts it spends it. `remove`'s content digest also covers the
 * workspace's discard backups (DC-4f), so its token is bound to the dirty scan's own fingerprint, which the content hook
 * recorded with that digest (`PreviewNotes`); an unknown one (evicted) mints no token, and a dirty removal then refuses. A call below tier 4 gets none (its approval had no native dialog). A method that discards nothing (anything
 * but `finalise` and `remove` of `axis.worktrees/1`) gets none, and a request whose `id` disagrees with its approved
 * target is refused (the action fails; the approval is already spent).
 */
const TARGET = /^workspace:([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/;
const DIGEST = /^[0-9a-f]{64}$/;

export function worktreesCapability(input: ApprovalInput, content: ApprovalContent, fingerprint: string = content.contentDigest): unknown {
  if (input.contract !== "axis.worktrees" || input.contractVersion !== 1) return undefined;
  if (input.method !== "remove" && input.method !== "finalise") return undefined;
  // Only a challenge that had a NATIVE confirmation (tier 4 and above) may yield a token. A tier 3 challenge is approved
  // by `resolve` alone, so whoever holds the gate and the approvals port could otherwise obtain a token with no dialog.
  // `input.tier` is the tier the challenge was ISSUED at: `createApprovals` refuses an `execute` that claims another.
  if (!(input.tier >= 4)) return undefined;
  const id = TARGET.exec(content.target)?.[1];
  const args = input.args;
  const named = typeof args === "object" && args !== null && !Array.isArray(args) ? args["id"] : undefined;
  if (id === undefined || named !== id || !DIGEST.test(content.contentDigest) || !DIGEST.test(fingerprint)) {
    throw new Error("the approved target does not match the request");
  }
  return markDiscardConfirmed({ workspaceId: id, op: input.method, fingerprint });
}

const NOTES_MAX = 64;

/**
 * Remembers, per (target, content digest), the one line the content hook wrote about what would be discarded, so the
 * native dialog can show it (`createApprovals` `describe`). Bounded: the oldest note goes first. A note is looked up
 * only by the exact digest the challenge was issued with, so a stale note is never shown for different content.
 */
export class PreviewNotes {
  readonly #notes = new Map<string, { readonly text: string; readonly fingerprint?: string }>();

  record = (target: string, contentDigest: string, text: string, fingerprint?: string): void => {
    const k = `${target}|${contentDigest}`;
    this.#notes.delete(k);
    this.#notes.set(k, fingerprint === undefined ? { text } : { text, fingerprint });
    if (this.#notes.size > NOTES_MAX) this.#notes.delete(this.#notes.keys().next().value as string);
  };

  describe = (_input: ApprovalInput, content: ApprovalContent): string | undefined => this.#notes.get(`${content.target}|${content.contentDigest}`)?.text;

  /** The dirty scan's fingerprint recorded with this digest, when it differs from the digest itself (remove's). */
  fingerprint = (content: ApprovalContent): string | undefined => this.#notes.get(`${content.target}|${content.contentDigest}`)?.fingerprint;
}

export interface WorktreesApprovals extends Approvals {
  /** Pass to `createWorktreeContentHooks` as `onPreview`: it records a line of counts and returns nothing. */
  readonly onPreview: PreviewNotes["record"];
}

/**
 * `createApprovals` for the worktrees binding: the challenge manager and gate of ticket H5 with the discard capability and
 * the dialog text wired in. The capability minter is CLOSED OVER here: it is not an option, a property or a return value
 * of anything exported, so no caller (a handler, a service, the composition root) can obtain a function that mints a
 * discard token without a spent approval; the only way to a token is a `gate.execute` of a challenge that was issued at
 * tier 4 or above and approved with its native dialog. What
 * comes back is the gate, the narrow port the `axis.approvals/1` handlers use, the composer tool-call approvals (`runs`,
 * which never mint a capability), `stats`, `dispose` and `onPreview`.
 * `preflight` (the anchor stall check, ticket H4) is passed through; it must be synchronous.
 */
export function createWorktreesApprovals(deps: Omit<ApprovalsDeps, "capability" | "describe">): WorktreesApprovals {
  const notes = new PreviewNotes();
  const approvals = createApprovals({
    ...deps,
    // remove's digest covers more than the scan: its token needs the scan's own fingerprint, recorded with the digest.
    // An unknown one (evicted) leaves the token bound to the digest, which no scan matches: a dirty removal then refuses.
    capability: (input, content) => worktreesCapability(input, content, input.method === "remove" ? (notes.fingerprint(content) ?? content.contentDigest) : content.contentDigest),
    describe: notes.describe,
  });
  return Object.freeze({
    gate: approvals.gate,
    port: approvals.port,
    runs: approvals.runs,
    stats: approvals.stats,
    endPlugin: approvals.endPlugin,
    dispose: approvals.dispose,
    onPreview: notes.record,
  });
}
