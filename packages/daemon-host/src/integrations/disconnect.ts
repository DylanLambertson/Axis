// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import type { AuditEventInput } from "@axis/audit";
import type { Integration } from "@axis/protocol";
import type { IntegrationsVault } from "../bindings/integrations.js";
import type { IntegrationLifecycle } from "./lifecycle.js";
import { connectorOf, type Connector } from "./registry.js";
import { IntegrationRefusal, type IntegrationReason } from "./wire.js";

/**
 * `axis.integrations/1.disconnect` (docs/design/integrations-disconnect.md §5), in order:
 * 1. the connector from the registry (`not_found`), BEFORE anything touches the lifecycle record, so no record exists for an id
 *    the registry does not hold; with no vault, `changed: false` and no row;
 * 2. the `requested` row, before anything changes (`audit_unavailable` and nothing changed when it cannot be written);
 * 3. from here the effect is possible (the caller's idempotency key is kept unknown on any failure, §2.1); under the
 *    integration's exclusive lock, the synchronous invalidation (§3.1);
 * 4. the removal, bounded by `boundMs` for the answer (the bound includes any wait for the lock); the lock and `disconnecting`
 *    stay until it ACTUALLY settles. A disconnect whose answer gave up while it still waited for the lock never starts its
 *    own work (no unobserved removal later);
 * 5. the reconciliation by metadata: an entry still there, or a failed read, is `internal`, never `available`;
 * 6. `disconnecting` cleared, the lock released (in the locked work's `finally`);
 * 7. the `done` row on every settled or timed-out removal, `changed` only with `ok`. When the outcome is already unknown
 *    (`internal`), `internal` is answered whether or not that row could be written: both keep the key unknown;
 * 8. the answer, described as `status` describes it.
 */
export interface DisconnectDeps {
  readonly registry: Readonly<Record<string, Connector>>;
  readonly vault: IntegrationsVault | undefined;
  readonly lifecycle: IntegrationLifecycle;
  /** Appends one audit row; false when it could not be written. */
  readonly append: (event: AuditEventInput) => boolean;
  readonly describe: (c: Connector) => Promise<Integration>;
  /** How long the answer waits for the removal. */
  readonly boundMs: number;
}

/** What the handler lends the disconnect: the request-scoped mark of its idempotency key (HandlerContext.effectPossible). */
export interface DisconnectMarks {
  effectPossible(): void;
}

/** In production the broker's own client rejects a hung removal at 10 s; the answer is bounded inside the 10 s envelope. */
export const DISCONNECT_BOUND_MS = 8_000;

type Outcome = { readonly ok: true; readonly changed: boolean } | { readonly ok: false };
const TIMED_OUT = Symbol("timed out");

const refuse = (reason: IntegrationReason): never => {
  throw new IntegrationRefusal(reason);
};

function bounded<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms) as unknown as NodeJS.Timeout; // opaque handle under Code OSS's typings (ADR 0005)
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export function createDisconnect(d: DisconnectDeps) {
  return async function disconnect(projectId: string, integrationId: string, marks: DisconnectMarks): Promise<{ readonly integration: Integration; readonly changed: boolean }> {
    const connector = connectorOf(d.registry, integrationId) ?? refuse("not_found");
    const vault = d.vault;
    if (vault === undefined) return { integration: await d.describe(connector), changed: false };
    const target = `integration:${connector.id}`;
    const row = (outcome: "success" | "failure", payload: Record<string, string | boolean>): boolean =>
      d.append({ actor: "user", action: "integration.disconnect", target, outcome, payload: { integrationId: connector.id, projectId, actorKind: "user", ...payload } });

    if (!row("success", { phase: "requested" })) return refuse("audit_unavailable");
    // The locked work below will run even if this answer gives up waiting, so the effect is possible from here.
    marks.effectPossible();
    let gaveUp = false;
    const work = d.lifecycle.exclusive(connector.id, async (): Promise<Outcome> => {
      if (gaveUp) return { ok: false }; // the answer already went out as `internal`; nothing of this call ever started
      d.lifecycle.invalidate(connector.id);
      try {
        let removed: boolean;
        try {
          removed = await vault.remove(target);
        } catch {
          return { ok: false };
        }
        try {
          if ((await vault.info(target)) !== undefined) return { ok: false }; // the vault can say false while the entry remains
        } catch {
          return { ok: false };
        }
        return { ok: true, changed: removed === true };
      } finally {
        d.lifecycle.settle(connector.id);
      }
    });
    const outcome = await bounded(work, d.boundMs);
    if (outcome === TIMED_OUT) gaveUp = true;
    if (outcome === TIMED_OUT || !outcome.ok) {
      row("failure", { phase: "done", reason: "internal" }); // the change is unknown: no `changed`
      return refuse("internal");
    }
    if (!row("success", { phase: "done", reason: "ok", changed: outcome.changed })) return refuse("audit_unavailable");
    return { integration: await d.describe(connector), changed: outcome.changed };
  };
}
