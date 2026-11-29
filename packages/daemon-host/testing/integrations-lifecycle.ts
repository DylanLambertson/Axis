// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// TEST ONLY: a lifecycle record that counts the read tickets still held, so a test can prove every read released its ticket.
// The production composition never passes a lifecycle to the integrations service (pinned in lifecycle.test.ts).
import { IntegrationLifecycle, type ReadTicket } from "../src/integrations/lifecycle.js";

export class CountingLifecycle extends IntegrationLifecycle {
  readonly #held = new Map<string, number>();

  override admitRead(id: string): ReadTicket | undefined {
    const ticket = super.admitRead(id);
    if (ticket === undefined) return undefined;
    this.#held.set(id, (this.#held.get(id) ?? 0) + 1);
    let released = false;
    return Object.freeze({
      signal: ticket.signal,
      valid: () => ticket.valid(),
      release: () => {
        ticket.release();
        if (released) return;
        released = true;
        this.#held.set(id, (this.#held.get(id) ?? 1) - 1);
      },
    });
  }

  /** How many read tickets of `id` are held now. */
  admitted(id: string): number {
    return this.#held.get(id) ?? 0;
  }
}
