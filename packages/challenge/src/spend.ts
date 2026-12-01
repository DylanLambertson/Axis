// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { actionFailure, safeName } from "./action-error.js";
import { safeEqual } from "./crypto.js";
import { ChallengeError } from "./errors.js";
import type { ChallengeAuditEvent } from "./schemas.js";
import type { ConfirmedAction, PreparedSpend, Record_ } from "./types.js";

/** What the manager lends one prepared spend: its record, and the manager's own clock, audit and ending of it. */
export interface SpendSite {
  readonly rec: Record_;
  /** `consume`'s own spend (no re-read: it runs straight after the checks, before any await), or a deferred one. */
  readonly deferred: boolean;
  /** The record is still the one stored under its id (not withdrawn, not swept). */
  readonly live: () => boolean;
  readonly mono: () => number;
  readonly last: () => number;
  readonly emit: (outcome: ChallengeAuditEvent["outcome"], payload: Readonly<Record<string, string | number | boolean | null>>) => void;
  readonly expire: () => void;
  /** What `prepare` checked: the record's generation then, the caller, the request digest and the challenge digest. */
  readonly bound: { readonly generation: number; readonly actor: string; readonly connectionId: string; readonly requestDigest: string; readonly digest: string };
}

/**
 * The single-use handle of a checked approval (see `ChallengeManager.prepare`). `spend` is synchronous: a deferred one
 * re-reads the record (the same one, its generation unchanged since prepare, so still CONFIRMED, for the same caller,
 * request and content, its token unexpired) before it spends; the completion is recorded once. It does not recompute the
 * content: the content's check between prepare and spend rests on the caller's content lock, held across both.
 */
export function preparedSpend(site: SpendSite): PreparedSpend {
  const { rec, bound } = site;
  let used = false;
  let mine = false;
  /** Why a deferred spend was refused (its own row may be rolled back with the caller's transaction). */
  let refused: string | undefined;
  let closed = false;
  let completed = false;
  const once = (): void => {
    if (completed) throw new ChallengeError("E_INTERNAL", "The completion of this approval was already recorded");
    completed = true;
  };
  return {
    spend(): ConfirmedAction {
      if (used || closed) throw new ChallengeError("E_CONFLICT", "This confirmation was already used or has ended");
      used = true;
      if (site.deferred) {
        // The generation is the state check: it was CONFIRMED at prepare, and every write of the record's state, token
        // or presence bumps it (pinned by a source test), so an unchanged generation is an unchanged CONFIRMED record.
        const same =
          site.live() && rec.generation === bound.generation &&
          rec.requester === bound.actor && rec.connectionId === bound.connectionId &&
          rec.requestDigest === bound.requestDigest && safeEqual(rec.digest, bound.digest);
        if (!same) {
          refused = "not_live";
          site.emit("denied", { phase: "execute", reason: "not_live", state: rec.state });
          throw new ChallengeError("E_CONFLICT", "This confirmation was already used or has ended", { state: rec.state });
        }
        if (site.mono() >= rec.tokenExpiresAt) {
          refused = "token_expired";
          site.expire();
          throw new ChallengeError("E_CONFLICT", "The confirmation expired; ask again");
        }
      }
      // Spend first, then audit (the audit failing still leaves the approval spent: the fail-safe side).
      rec.generation++;
      rec.state = "CONSUMED";
      rec.endedAt = site.last();
      mine = true;
      site.emit("success", { phase: "authorised", approvedBy: "user" });
      return { method: rec.method, target: rec.target, requester: rec.requester };
    },
    get spent(): boolean {
      return mine;
    },
    succeeded(): void {
      if (!mine) throw new ChallengeError("E_INTERNAL", "No completion for an approval this handle did not spend");
      once();
      try {
        site.emit("success", { phase: "completed" });
      } catch {
        throw new ChallengeError("E_INTERNAL", "The action ran but its completion could not be audited", { executed: true });
      }
    },
    failed(error: unknown): never {
      if (!mine) throw new ChallengeError("E_INTERNAL", "No completion for an approval this handle did not spend");
      once();
      // Nothing the action throws crosses this boundary except a protocol-shaped code and its safe message: the rest may carry paths or secrets.
      const errorName = safeName(error);
      try {
        site.emit("error", { phase: "completed", errorName });
      } catch {
        // The audit failure must not hide that the action ran (and failed).
      }
      throw actionFailure(error);
    },
    close(): void {
      closed = true;
    },
    recordRefusal(): void {
      if (refused === undefined || mine) return;
      const reason = refused;
      refused = undefined;
      try {
        site.emit("denied", { phase: "spend_refused", reason });
      } catch {
        // best effort: the refusal itself already happened
      }
    },
  };
}
