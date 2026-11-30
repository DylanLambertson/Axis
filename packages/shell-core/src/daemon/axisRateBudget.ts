// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The message budgets that keep a renderer under the daemon's flood guard (packages/daemon session.ts: 100 messages a second,
// a burst of 200, and past 50 violations the connection is closed for the shell and every module). A call is charged
// AXIS_MESSAGES_PER_CALL up front: its request and the one cancel it may send, so the messages on the wire never exceed the
// tokens spent and a cancel is never refused. A refused call is E_BACKPRESSURE with nothing sent.
// - Per module (createModuleSend): 20 a second, a burst of 40 (10 calls a second): one module's loop is its own Busy.
// - Per connection (the port client): 80 a second, a burst of 150, below the daemon's 100 and 200, so the shell's own calls
//   keep headroom and the guard is never reached.
// Tokens refill with the clock; a clock that goes back refills nothing.

export const AXIS_MESSAGES_PER_CALL = 2;
export const AXIS_MODULE_MESSAGES_PER_SECOND = 20;
export const AXIS_MODULE_MESSAGE_BURST = 40;
export const AXIS_PORT_MESSAGES_PER_SECOND = 80;
export const AXIS_PORT_MESSAGE_BURST = 150;

export class AxisRateBudget {
	#tokens: number;
	#last: number;

	constructor(private readonly perSecond: number, private readonly burst: number, private readonly now: () => number) {
		this.#tokens = burst;
		this.#last = now();
	}

	/** Takes `n` tokens if there are that many after the refill; false (nothing taken) otherwise. */
	take(n: number): boolean {
		const t = this.now();
		if (t > this.#last) {
			this.#tokens = Math.min(this.burst, this.#tokens + ((t - this.#last) * this.perSecond) / 1000);
			this.#last = t;
		}
		if (this.#tokens < n) {
			return false;
		}
		this.#tokens -= n;
		return true;
	}
}
