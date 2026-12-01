// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Ported from the legacy overlay (services/daemon/common/axisDaemonReconnect.ts) by OS-5.

// The renderer's daemon client core (ticket PV-E0, replacing X1b's unavailable registration). Pure: the connect step is injected
// (electron-browser/axisRendererDaemonClient.ts passes `connectAxisDaemon`, the only way to a port: main's attested
// `vscode:axisConnect`). It keeps one connection, reconnects with a bounded backoff after the port closes (a daemon restart, a new
// generation) or a connect fails, and shows the closed status set. The renderer holds no key, identity, attestation or path and
// stores nothing; every call is still decided by the daemon's own policy.

import { CancellationToken } from '../base/cancellation.js';
import { Emitter, Event } from '../base/event.js';
import { Disposable } from '../base/lifecycle.js';
import { AxisDaemonCallError, type AxisDaemonFailureReason, type AxisDaemonStatus, type AxisReadContract, type IAxisDaemonClient, isUsable, sameStatus } from './axisDaemonClient.js';
import { codeOf, readReply, whenSettled } from './axisWireData.js';

/** How long one connect may take before it counts as failed (main's broker, then `hello`/`welcome`). */
export const AXIS_WELCOME_TIMEOUT_MS = 10_000;
/**
 * The status turns `down` (the "not connected" notice) only after this many failed connects in a row AND at least
 * `AXIS_DOWN_AFTER_MS` since the first of them, so a normal supervisor restart (a few seconds) shows "Connecting". It keeps retrying.
 */
export const AXIS_DOWN_AFTER_FAILURES = 5;
export const AXIS_DOWN_AFTER_MS = 15_000;
/**
 * How long a connection must stay up before the failure count resets. A daemon that welcomes and then closes at once counts as a
 * failed connect (it backs off and can turn `down`) instead of being reconnected at once in a loop.
 */
export const AXIS_STABLE_AFTER_MS = 10_000;
export const AXIS_RECONNECT_BASE_MS = 250;
export const AXIS_RECONNECT_CAP_MS = 30_000;
export const AXIS_RECONNECT_JITTER = 0.2;
/**
 * The contracts the shell asks for, version 1 each: what it already reads and writes, plus `axis.audit`, read by this client only
 * for `status` once per connection (PV-E0 F2: is the host degraded). Nothing more. The home's reads (OS-8) need
 * `axis.agents`, `axis.runs` and `axis.attention`. Agreeing a contract at connect agrees all its methods (`axis.agents`
 * and `axis.runs` have tier-2 writes); the renderer's per-method guard is the daemon-call allow-list
 * (scripts/lint/daemon-call-rule.mjs), as for `axis.worktrees` and `axis.approvals`, and the daemon still gates every
 * write by its policy and tier.
 */
export const AXIS_SHELL_CONTRACTS: ReadonlyArray<{ readonly id: AxisReadContract | 'axis.audit'; readonly versions: readonly number[] }> = Object.freeze(
	(['axis.projects', 'axis.worktrees', 'axis.cli-runs', 'axis.approvals', 'axis.agents', 'axis.runs', 'axis.attention', 'axis.audit', 'axis.files'] as const).map(id => Object.freeze({ id, versions: Object.freeze([1]) })),
);

/**
 * Main's `stopped_<reason>` refusals (`CONNECT_REFUSALS` of @axis/daemon-host's connect broker; equal by test), and the window's
 * own `stopped_cannot_connect` (the preload never acknowledged the private port handoff; the bridge never passes it on from main).
 */
const STOPPED: ReadonlySet<string> = new Set<AxisDaemonFailureReason>(['lock_held', 'bad_config', 'degraded', 'crash_loop', 'pty_unavailable', 'cannot_connect']);

/**
 * Main's refusal of a connect, read through a closed map (PV-E0 F2): `stopped_<reason>` names a supervisor that stopped for good.
 * Anything else, including any other text, is a plain failed connect: never shown, never parsed further.
 */
export function stoppedReason(error: unknown): AxisDaemonFailureReason | undefined {
	const message = error instanceof Error ? error.message : undefined;
	const reason = typeof message === 'string' && message.startsWith('stopped_') ? message.slice('stopped_'.length) : undefined;
	return reason !== undefined && STOPPED.has(reason) ? reason as AxisDaemonFailureReason : undefined;
}

/** `axis.audit/1.status`'s answer says the host is degraded: only a present, non-null `degraded` object does. */
export function auditSaysDegraded(result: unknown): boolean {
	if (typeof result !== 'object' || result === null) {
		return false;
	}
	const degraded = (result as { degraded?: unknown }).degraded;
	return typeof degraded === 'object' && degraded !== null;
}

/** The delay before reconnect attempt `failures` (1-based): 250 ms doubling to the 30 s cap, ±20 % jitter. */
export function reconnectDelay(failures: number, random: () => number): number {
	const base = Math.min(AXIS_RECONNECT_CAP_MS, AXIS_RECONNECT_BASE_MS * 2 ** Math.max(0, failures - 1));
	const jitter = 1 + (Math.min(1, Math.max(0, random())) * 2 - 1) * AXIS_RECONNECT_JITTER;
	return Math.round(Math.min(AXIS_RECONNECT_CAP_MS, base * jitter));
}

/** What one connection offers (an `AxisPortClient` in the product). */
export interface IAxisConnectedClient {
	call(contract: string, method: string, payload: unknown, options?: { readonly signal?: AbortSignal }): Promise<
		| { readonly ok: true; readonly result: unknown }
		| { readonly ok: false; readonly error: { readonly code: string } }
	>;
	close(): void;
}

export interface IAxisReconnectDeps {
	/** Open one connection; `onClose` is called once if it closes later. Rejects when main or the daemon refuses. */
	readonly connect: (onClose: () => void) => Promise<IAxisConnectedClient>;
	readonly timers: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
	readonly random: () => number;
}

export class AxisReconnectingDaemonClient extends Disposable implements IAxisDaemonClient {

	private readonly _onDidChangeStatus = this._register(new Emitter<AxisDaemonStatus>());
	readonly onDidChangeStatus: Event<AxisDaemonStatus> = this._onDidChangeStatus.event;

	private _status: AxisDaemonStatus = { kind: 'connecting' };
	private client: IAxisConnectedClient | undefined;
	private failures = 0;
	private attempting = false;
	private retry: unknown;
	/** Set while a fresh connection has not yet stayed up for `AXIS_STABLE_AFTER_MS`. */
	private stable: unknown;
	/** The welcome bound of the attempt in flight. */
	private bound: unknown;
	/** Runs from the first failure of a run of failures; `down` needs it to have fired. */
	private downWindow: unknown;
	private downWindowPassed = false;
	private disposed = false;
	/** Every call in flight: each is settled exactly once, by its answer or by the connection leaving `ready`. */
	private readonly pending = new Set<(error: AxisDaemonCallError) => void>();

	constructor(private readonly deps: IAxisReconnectDeps) {
		super();
		this.attempt();
	}

	get status(): AxisDaemonStatus {
		return this._status;
	}

	request(contract: AxisReadContract, method: string, params: object, token?: CancellationToken): Promise<unknown> {
		const client = this.client;
		if (client === undefined || !isUsable(this._status)) {
			return Promise.reject(new AxisDaemonCallError('unavailable'));
		}
		if (token?.isCancellationRequested) {
			return Promise.reject(new AxisDaemonCallError('E_CANCELLED'));
		}
		return new Promise((resolve, reject) => {
			const abort = new AbortController();
			const sub = token?.onCancellationRequested(() => abort.abort());
			let settled = false;
			const fail = (error: AxisDaemonCallError) => finish(() => reject(error));
			const finish = (f: () => void) => {
				if (settled) {
					return;
				}
				settled = true;
				this.pending.delete(fail);
				sub?.dispose();
				f();
			};
			this.pending.add(fail);
			// The answer and the error are read here, before `finish`, through own data only (axisWireData.ts): no getter or inherited
			// field is read, the result is a fresh copy of plain data, and anything else is a closed code. Nothing the connection
			// hands back can leave the call unsettled, run code when the result is adopted, or carry its message out.
			const onAnswer = (r: unknown) => {
				const reply = readReply(r);
				finish(() => reply.ok ? resolve(reply.result) : reject(new AxisDaemonCallError(reply.code)));
			};
			// A malformed reply (`bad_answer`), a timeout, a cancel, a closed port: a closed code, the connection stays as it is.
			const onError = (e: unknown) => {
				const code = codeOf(e);
				finish(() => reject(new AxisDaemonCallError(code)));
			};
			let call: unknown;
			try {
				call = client.call(contract, method, params, { signal: abort.signal });
			} catch (e) {
				onError(e); // a synchronous throw takes the same closed path, and leaves nothing pending
				return;
			}
			whenSettled(call, onAnswer, onError); // a throwing `then` on what came back is a rejection on the same path
		});
	}

	override dispose(): void {
		this.disposed = true;
		if (this.retry !== undefined) {
			this.deps.timers.clear(this.retry);
		}
		this.clearStable();
		this.clearDownWindow();
		if (this.bound !== undefined) {
			this.deps.timers.clear(this.bound);
			this.bound = undefined;
		}
		this.failPending();
		this.client?.close();
		this.client = undefined;
		super.dispose();
	}

	private setStatus(status: AxisDaemonStatus): void {
		if (sameStatus(this._status, status)) {
			return;
		}
		this._status = status;
		if (!isUsable(status)) {
			this.failPending();
		}
		this._onDidChangeStatus.fire(status);
	}

	private failPending(): void {
		for (const fail of [...this.pending]) {
			fail(new AxisDaemonCallError('unavailable'));
		}
	}

	private attempt(): void {
		if (this.disposed || this.attempting) {
			return;
		}
		this.attempting = true;
		this.retry = undefined;
		let done = false;
		let opened: IAxisConnectedClient | undefined;
		// A close that comes before the connect has settled (the port closed between its welcome and this side adopting it, as a
		// daemon restarting does) is remembered: that connection is a failed connect, never adopted as a live one.
		let closedEarly = false;
		const onClose = () => {
			if (!done) {
				closedEarly = true;
				return;
			}
			if (this.client === opened && opened !== undefined) {
				this.client = undefined;
				if (this.stable === undefined) {
					this.setStatus({ kind: 'connecting' });
					this.schedule(0); // it stayed up: reconnect at once
				} else {
					this.clearStable();
					this.failed(); // closed right after its welcome: a failed connect
				}
			}
		};
		// One budget for the welcome AND the audit read after it (review N1): past it, a connect fails, a pending read is ready.
		let auditTimeout: (() => void) | undefined;
		const bound = this.deps.timers.set(() => auditTimeout ? auditTimeout() : finish(undefined), AXIS_WELCOME_TIMEOUT_MS);
		this.bound = bound;
		const releaseBound = () => {
			this.deps.timers.clear(bound);
			if (this.bound === bound) {
				this.bound = undefined;
			}
		};
		const finish = (client: IAxisConnectedClient | undefined, stopped?: AxisDaemonFailureReason) => {
			if (done) {
				client?.close(); // a connect that answers after its bound is not used
				return;
			}
			done = true;
			this.attempting = false;
			if (client === undefined || this.disposed) {
				releaseBound();
			}
			if (this.disposed) {
				client?.close();
				return;
			}
			if (client === undefined) {
				this.failed(stopped);
				return;
			}
			if (closedEarly) {
				releaseBound();
				client.close();
				this.failed();
				return;
			}
			opened = client;
			this.client = client;
			this.stable = this.deps.timers.set(() => {
				this.stable = undefined;
				this.failures = 0;
				this.clearDownWindow();
			}, AXIS_STABLE_AFTER_MS);
			auditTimeout = this.readAudit(client, releaseBound);
		};
		let connecting: Promise<IAxisConnectedClient>;
		try {
			connecting = this.deps.connect(onClose);
		} catch {
			connecting = Promise.reject(new Error('connect threw'));
		}
		connecting.then(client => finish(client), error => finish(undefined, stoppedReason(error)));
	}

	/**
	 * Once per connection, never polled: `axis.audit/1.status` says whether the host is degraded. Until it answers the status stays
	 * `connecting`; a read that fails or outlasts what is left of the welcome bound is `ready` (no state is invented from a missing
	 * answer). It returns what the bound calls when it runs out during the read.
	 */
	private readAudit(client: IAxisConnectedClient, releaseBound: () => void): () => void {
		const abort = new AbortController();
		let settled = false;
		const settle = (degraded: boolean) => {
			if (settled) {
				return;
			}
			settled = true;
			releaseBound();
			if (this.disposed || this.client !== client) {
				return;
			}
			this.setStatus(degraded ? { kind: 'degraded' } : { kind: 'ready' });
		};
		let reading: unknown;
		try {
			reading = client.call('axis.audit', 'status', {}, { signal: abort.signal });
		} catch {
			reading = Promise.reject(new Error('call threw'));
		}
		whenSettled(reading, r => {
			const reply = readReply(r);
			settle(reply.ok && auditSaysDegraded(reply.result));
		}, () => settle(false));
		return () => { abort.abort(); settle(false); }; // the welcome bound ran out during the read
	}

	private failed(stopped?: AxisDaemonFailureReason): void {
		this.failures++;
		if (stopped !== undefined) {
			// Main says the supervisor stopped for good: say why at once (no 15 s wait), and keep retrying at the backoff, to the cap.
			this.setStatus({ kind: 'failed', reason: stopped });
			this.schedule(reconnectDelay(this.failures, this.deps.random));
			return;
		}
		if (this.downWindow === undefined && !this.downWindowPassed) {
			this.downWindow = this.deps.timers.set(() => {
				this.downWindow = undefined;
				this.downWindowPassed = true;
				if (this.client === undefined && !this.disposed && this._status.kind !== 'failed') {
					this.setStatus(this.downStatus());
				}
			}, AXIS_DOWN_AFTER_MS);
		}
		this.setStatus(this.downStatus());
		this.schedule(reconnectDelay(this.failures, this.deps.random));
	}

	private downStatus(): AxisDaemonStatus {
		return this.failures >= AXIS_DOWN_AFTER_FAILURES && this.downWindowPassed ? { kind: 'down' } : { kind: 'connecting' };
	}

	private clearDownWindow(): void {
		if (this.downWindow !== undefined) {
			this.deps.timers.clear(this.downWindow);
			this.downWindow = undefined;
		}
		this.downWindowPassed = false;
	}

	private clearStable(): void {
		if (this.stable !== undefined) {
			this.deps.timers.clear(this.stable);
			this.stable = undefined;
		}
	}

	private schedule(ms: number): void {
		if (this.disposed || this.retry !== undefined) {
			return;
		}
		this.retry = this.deps.timers.set(() => this.attempt(), ms);
	}
}
