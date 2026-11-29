// Copyright (c) 2026 Dylan Lambertson. All rights reserved.

/**
 * The per-integration lifecycle record (docs/design/integrations-disconnect.md §3): the one authority a read consults to know
 * that the credential it revealed is still the one to send. In memory, fresh in each process.
 *
 * - `admitRead` is fence 1: a read that starts while a disconnect is pending gets no ticket. A ticket holds the generation at
 *   admission and the read's OWN lifecycle controller, never linked to the caller's signal, so an invalidation and a caller's
 *   cancellation stay two causes (§3.2).
 * - `invalidate` is disconnect's synchronous step (§3.1): set `disconnecting`, raise the generation, abort every admitted read
 *   of that id. No `await` inside it. The generation is never lowered.
 * - `settle` clears `disconnecting` once the removal has settled, whatever its outcome.
 * - `exclusive` runs lifecycle changes of one integration one at a time (disconnect now; connect and refresh commits with
 *   PV-N2a, §3.4). It is held until the work settles, also when the caller stopped waiting.
 *
 * Records of other integrations are never touched.
 */
export interface ReadTicket {
  /** The read's own controller: aborted by `invalidate`, by nothing else. */
  readonly signal: AbortSignal;
  /** True while no disconnect began since admission and none is pending. */
  valid(): boolean;
  /** Removes the ticket from its record; idempotent. Called on every exit of the read. */
  release(): void;
}

interface LifeRecord {
  generation: number;
  disconnecting: boolean;
  readonly controllers: Set<AbortController>;
  /** The tail of this integration's exclusive chain. */
  tail: Promise<void>;
}

export class IntegrationLifecycle {
  readonly #records = new Map<string, LifeRecord>();

  #record(id: string): LifeRecord {
    let r = this.#records.get(id);
    if (r === undefined) {
      r = { generation: 0, disconnecting: false, controllers: new Set(), tail: Promise.resolve() };
      this.#records.set(id, r);
    }
    return r;
  }

  /** Fence 1. `undefined` while a disconnect of `id` is pending. */
  admitRead(id: string): ReadTicket | undefined {
    const r = this.#record(id);
    if (r.disconnecting) return undefined;
    const generation = r.generation;
    const controller = new AbortController();
    r.controllers.add(controller);
    return Object.freeze({
      signal: controller.signal,
      valid: () => !r.disconnecting && r.generation === generation && !controller.signal.aborted,
      release: () => void r.controllers.delete(controller),
    });
  }

  /** Disconnect's synchronous step (§3.1). */
  invalidate(id: string): void {
    const r = this.#record(id);
    r.disconnecting = true;
    r.generation += 1;
    const admitted = [...r.controllers];
    r.controllers.clear();
    for (const c of admitted) c.abort();
  }

  /** The removal of `id` settled: new reads may be admitted again. */
  settle(id: string): void {
    this.#record(id).disconnecting = false;
  }

  /**
   * Runs `work` after every earlier exclusive work of `id` settled; the next one waits for this one to settle, whatever the
   * caller does meanwhile. `id` must be a registry id: callers resolve the connector first, so no record exists for any other.
   */
  exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    const r = this.#record(id);
    const run = r.tail.then(work);
    r.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
