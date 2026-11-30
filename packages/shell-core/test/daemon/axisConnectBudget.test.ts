// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b: the page's own connects stay inside the connect budget main's broker and the daemon host both keep per window (a
// burst of 5, then 10 a minute: packages/daemon-host connect-broker.ts and control/connect-limiter.ts), on a simulated clock,
// whatever the jitter, and whether every attempt is refused at once, refused after the welcome bound, or opens and closes
// at once. A refusal is a closed state and a longer wait, never a tight loop.

import assert from 'node:assert';
import { suite, test } from 'node:test';
import { AXIS_WELCOME_TIMEOUT_MS, AxisReconnectingDaemonClient, type IAxisConnectedClient } from '../../src/daemon/axisDaemonReconnect.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../testing.js';

const BURST = 5;
const PER_MINUTE = 10;

/** Timers on a simulated clock: `advance` runs everything due, in time order. */
function clock() {
	let now = 0;
	let next = 1;
	const timers = new Map<number, { fn: () => void; at: number }>();
	return {
		now: () => now,
		set: (fn: () => void, ms: number) => { const id = next++; timers.set(id, { fn, at: now + ms }); return id; },
		clear: (h: unknown) => void timers.delete(h as number),
		async advance(ms: number) {
			const end = now + ms;
			for (;;) {
				const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
				if (due === undefined) {
					break;
				}
				timers.delete(due[0]);
				now = due[1].at;
				due[1].fn();
				await new Promise(r => setImmediate(r));
			}
			now = end;
		},
	};
}

/** The broker's token bucket: would each attempt at these times have been allowed? */
function overBudget(times: readonly number[]): number[] {
	let tokens = BURST;
	let at = 0;
	const refused: number[] = [];
	for (const t of times) {
		tokens = Math.min(BURST, tokens + ((t - at) * PER_MINUTE) / 60_000);
		at = t;
		if (tokens >= 1) {
			tokens -= 1;
		} else {
			refused.push(t);
		}
	}
	return refused;
}

type Mode = 'refused' | 'silent' | 'flap';

async function attemptsOver(ms: number, random: number, mode: Mode): Promise<number[]> {
	const c = clock();
	const times: number[] = [];
	const audit: IAxisConnectedClient = { call: () => Promise.resolve({ ok: true, result: { degraded: null } }), close: () => undefined };
	const client = new AxisReconnectingDaemonClient({
		connect: onClose => {
			times.push(c.now());
			if (mode === 'refused') {
				return Promise.reject(new Error('rate_limited'));
			}
			if (mode === 'silent') {
				return new Promise(() => undefined); // a dropped connect: only the welcome bound ends it
			}
			queueMicrotask(onClose); // opens, then closes at once (a daemon restarting)
			return Promise.resolve(audit);
		},
		timers: c,
		random: () => random,
	});
	await c.advance(ms);
	client.dispose();
	return times;
}

suite('the page\'s connect budget (OS-3.2b)', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	for (const mode of ['refused', 'silent', 'flap'] as const) {
		for (const random of [0, 0.5, 1]) {
			test(`${mode}, jitter ${random}: never over the broker's budget in 10 simulated minutes`, async () => {
				const times = await attemptsOver(600_000, random, mode);
				assert.ok(times.length >= 3, `it does retry (${times.length})`);
				assert.deepStrictEqual(overBudget(times), [], times.join(','));
				const firstMinute = times.filter(t => t < 60_000).length;
				assert.ok(firstMinute <= PER_MINUTE, `${firstMinute} attempts in the first minute`);
				for (let i = 1; i < times.length; i++) {
					assert.ok(times[i]! - times[i - 1]! >= 200 || mode === 'silent', `no tight loop: ${times[i - 1]} then ${times[i]}`);
				}
				if (mode === 'silent') {
					assert.ok(times.slice(1).every((t, i) => t - times[i]! >= AXIS_WELCOME_TIMEOUT_MS), 'a dropped connect waits out the welcome bound');
				}
			});
		}
	}
});
