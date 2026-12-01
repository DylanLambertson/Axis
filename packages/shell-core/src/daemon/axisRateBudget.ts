// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The message budgets that keep the MODULES under the daemon's flood guard (packages/daemon session.ts: 100 messages a
// second, a burst of 200; past 50 violations, which never decay, the connection is closed for the shell and every module).
// The shell's own calls are not budgeted here: they are first-party, and the home poll paces itself (axisSnapshotLoader.ts),
// at most about 77 messages a second at MAX_POLLED_PROJECTS. A module's call is charged:
// - one message when it is sent (refused with E_BACKPRESSURE, nothing sent, when the module's own budget or the budget all
//   modules share has none left);
// - one more only if it is cancelled before it settles (its cancel frame). A cancel is never refused: it may take a budget
//   into debt, so a request-and-abort loop pays for both and slows to half the rate.
// - Per module (createModuleSend): 15 a second, a burst of 30.
// - All modules together (one budget the module host shares): 20 a second, a burst of 40. With the shell's poll at its
//   most (77 a second, in groups) that keeps the connection under the daemon's 100 a second, and its bursts under 200.
// So one module's loop slows only the modules (they share 20 a second), never the shell, and never reaches the guard.
// Time is a monotonic clock (performance.now): a wall-clock step back changes nothing. A clock that still goes back (a
// fake in tests) re-anchors: no credit for the step, the normal refill after it.

export const AXIS_MODULE_MESSAGES_PER_SECOND = 15;
export const AXIS_MODULE_MESSAGE_BURST = 30;
export const AXIS_MODULES_MESSAGES_PER_SECOND = 20;
export const AXIS_MODULES_MESSAGE_BURST = 40;

const monotonic = (): number => performance.now();

export class AxisRateBudget {
	#tokens: number;
	#last: number;

	constructor(private readonly perSecond: number, private readonly burst: number, private readonly now: () => number = monotonic) {
		this.#tokens = burst;
		this.#last = now();
	}

	#refill(): void {
		const t = this.now();
		if (t > this.#last) {
			this.#tokens = Math.min(this.burst, this.#tokens + ((t - this.#last) * this.perSecond) / 1000);
		}
		this.#last = t; // a step back re-anchors: no credit for it
	}

	/** Whether `n` messages fit now (nothing is taken). */
	has(n: number): boolean {
		this.#refill();
		return this.#tokens >= n;
	}

	/** Takes `n` if they fit; false, with nothing taken, otherwise. */
	take(n: number): boolean {
		if (!this.has(n)) {
			return false;
		}
		this.#tokens -= n;
		return true;
	}

	/** Spends `n` whether or not they fit (a cancel already on its way), down to at most one burst of debt. */
	charge(n: number): void {
		this.#refill();
		this.#tokens = Math.max(-this.burst, this.#tokens - n);
	}
}

/** The budget all of a window's modules share (one per module host). */
export const createModulesBudget = (now?: () => number): AxisRateBudget => new AxisRateBudget(AXIS_MODULES_MESSAGES_PER_SECOND, AXIS_MODULES_MESSAGE_BURST, now);
