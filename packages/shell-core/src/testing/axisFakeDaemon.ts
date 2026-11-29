// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The fake daemon client (OS-5b), test and development only (`@axis/shell-core/testing`): an `IAxisDaemonClient` that answers
// from a recorded scenario (axisFakeScenarios.ts), so the home and the screens after it (OS-8 to OS-13) are built and
// reviewed before the real connection is wired, then switched to it. Every reply is a fresh copy (a caller cannot change the
// scenario), every call is recorded, and the status, a failure per call, latency and cancellation can be set, so a test
// drives each screen state. Its replies still go through the shell's readers like real ones.

import { CancellationToken } from '../base/cancellation.js';
import { Emitter } from '../base/event.js';
import { AxisDaemonCallError, type AxisCallErrorCode, type AxisDaemonStatus, type AxisReadContract, type IAxisDaemonClient } from '../daemon/axisDaemonClient.js';
import { AXIS_SHELL_CONTRACTS } from '../daemon/axisDaemonReconnect.js';
import type { AxisFakeScenario } from './axisFakeScenarios.js';

export interface IAxisFakeCall {
	/** `<contract>/<major> <method>`, the scenario's key. */
	readonly key: string;
	readonly params: unknown;
}

export interface IAxisFakeOptions {
	readonly status?: AxisDaemonStatus;
	/** Every reply waits this long (a timer); a cancelled token ends the wait with `E_CANCELLED`. Default 0: answered at once. */
	readonly latencyMs?: number;
	/**
	 * The contracts agreed at connect, as the daemon holds them: a request for any other is refused `E_VERSION_UNSUPPORTED`,
	 * as the daemon's session does. Default: the shell's own list (`AXIS_SHELL_CONTRACTS`), so a read the shell forgot to ask
	 * for at connect fails here too.
	 */
	readonly contracts?: readonly string[];
}

/** The contract's major version the scenarios are recorded for. */
const MAJOR = 1;

export class AxisFakeDaemonClient implements IAxisDaemonClient {
	/** Every request, in order. */
	readonly calls: IAxisFakeCall[] = [];
	private readonly statusEmitter = new Emitter<AxisDaemonStatus>();
	readonly onDidChangeStatus = this.statusEmitter.event;
	private current: AxisDaemonStatus;
	private readonly failures = new Map<string, AxisCallErrorCode>();
	private readonly latencyMs: number;
	private readonly agreed: ReadonlySet<string>;

	constructor(private readonly scenario: AxisFakeScenario, options: IAxisFakeOptions = {}) {
		this.current = options.status ?? { kind: 'ready' };
		this.latencyMs = options.latencyMs ?? 0;
		this.agreed = new Set(options.contracts ?? AXIS_SHELL_CONTRACTS.map(c => c.id));
	}

	get status(): AxisDaemonStatus {
		return this.current;
	}

	/** Moves the connection to `status` and tells listeners, as the reconnect core does. */
	setStatus(status: AxisDaemonStatus): void {
		this.current = status;
		this.statusEmitter.fire(status);
	}

	/** Makes the call `key` fail with `code` until cleared with `undefined`. */
	setFailure(key: string, code: AxisCallErrorCode | undefined): void {
		if (code === undefined) {
			this.failures.delete(key);
		} else {
			this.failures.set(key, code);
		}
	}

	request(contract: AxisReadContract, method: string, params: object, token: CancellationToken = CancellationToken.None): Promise<unknown> {
		const key = `${contract}/${MAJOR} ${method}`;
		this.calls.push({ key, params: structuredClone(params) });
		const answer = (): unknown => {
			if (this.current.kind !== 'ready' && this.current.kind !== 'degraded') {
				throw new AxisDaemonCallError('unavailable');
			}
			if (!this.agreed.has(contract)) {
				throw new AxisDaemonCallError('E_VERSION_UNSUPPORTED');
			}
			const failure = this.failures.get(key);
			if (failure !== undefined) {
				throw new AxisDaemonCallError(failure);
			}
			if (!Object.hasOwn(this.scenario, key)) {
				throw new AxisDaemonCallError('E_METHOD_NOT_FOUND');
			}
			const reply = this.scenario[key];
			return structuredClone(typeof reply === 'function' ? (reply as (p: Readonly<Record<string, unknown>>) => unknown)(structuredClone(params) as Record<string, unknown>) : reply);
		};
		if (token.isCancellationRequested) {
			return Promise.reject(new AxisDaemonCallError('E_CANCELLED'));
		}
		if (this.latencyMs <= 0) {
			return new Promise(resolve => resolve(answer()));
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				listener.dispose();
				try {
					resolve(answer());
				} catch (e) {
					reject(e);
				}
			}, this.latencyMs);
			const listener = token.onCancellationRequested(() => {
				clearTimeout(timer);
				listener.dispose();
				reject(new AxisDaemonCallError('E_CANCELLED'));
			});
		});
	}

	dispose(): void {
		this.statusEmitter.dispose();
	}
}
