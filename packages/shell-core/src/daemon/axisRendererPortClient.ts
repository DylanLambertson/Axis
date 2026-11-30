// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The own shell's client of the daemon over the port main brokered (OS-3.2b). Its frame parsers are transport, not data
// readers: an answer's result is a fresh plain copy (wireDataCopy) handed only to the reconnecting client, whose readReply and
// the daemon layer's readers (R3) read it before anything shows it. The client: `hello`/`welcome`, then request envelopes. The
// renderer may not ship `@axis/protocol` values (renderer rule R1: they bring zod and the whole schema table), so this client
// reads every frame with its own strict, bounded readers and keeps the protocol's wire shapes, checked against the protocol's
// own client and the real daemon host by one shared table (test/daemon/axisRendererPortClient.test.ts here and
// test/packages/renderer-port-conformance.test.mjs).
//
// - A frame is walked once before it is read: at most 16 levels, 10,000 nodes, 262,144 characters a string and about 1 MiB in
//   all; no `__proto__`, `constructor` or `prototype` key; plain data only (own data properties, a plain or null prototype, no
//   shared reference). Anything else is not a frame.
// - Only a well-formed `welcome` opens the connection; `hello-rejected`, any other first frame, a close or 10 s of silence
//   refuse it and close the port.
// - An answer is `{ v: 1, id, ok: true, result }` or `{ v: 1, id, ok: false, error }` with exactly those keys. The client keeps
//   an error's CODE only, from the closed set (anything else is `E_INTERNAL`); its message is never kept, so no daemon text
//   can reach the page through an error.
// - Ids are `c<n>`, unique per connection. At most 64 calls wait at once, or the welcome's `maxInFlight` when it is lower (the
//   real daemon's is 16): more is `E_BACKPRESSURE`, a closed busy, never a hang, and nothing is sent the daemon would refuse; each waits at most the welcome's `maxTimeoutMs` plus 5 s (`E_TIMEOUT`, and a cancel is sent). An abort sends one
//   cancel and fails the call `E_CANCELLED`. A close fails every waiting call `unavailable`, once.
// - The daemon answers a call this side cancelled or timed out once more (E_CANCELLED, or its late answer): that one answer is
//   expected and dropped uncounted. Such an id is kept until its answer, or until the welcome's `maxTimeoutMs` plus 5 s has
//   passed (the daemon ends every call within its timeout); none is forgotten early, so a burst of cancels faster than the
//   daemon answers never turns a late answer into a stray. While 64 such answers are still expected, a new call is
//   `E_BACKPRESSURE` (the waiting slot itself is free at once). Any other frame for no waiting call (a second answer, an
//   unknown id) is dropped and counted; past 64 such frames since the last good answer the connection is closed rather than read
//   forever (a good answer resets the count, so strays spread over a long healthy session never add up). A pushed event frame
//   (axis.events) is not expected: this client asks for no subscription; the events slice must read them before this count. A malformed frame naming a waiting call fails that call `invalid_reply`.
// - A call to a contract the welcome did not select is `E_VERSION_UNSUPPORTED` and nothing is sent.
// - The connection's message budget (axisRateBudget.ts: 80 a second, a burst of 150, two per call) keeps it under the
//   daemon's flood guard; past it a call is `E_BACKPRESSURE` and nothing is sent.

import { toCallErrorCode, type AxisCallErrorCode } from './axisDaemonClient.js';
import { AXIS_MESSAGES_PER_CALL, AXIS_PORT_MESSAGE_BURST, AXIS_PORT_MESSAGES_PER_SECOND, AxisRateBudget } from './axisRateBudget.js';
import { wireDataCopy } from './axisWireData.js';
import type { IAxisConnectedClient } from './axisDaemonReconnect.js';

/** The four calls the client makes on a port; the bridge wraps the DOM `MessagePort` (the port object never leaves it). */
export interface IAxisRendererPort {
	send(message: unknown): void;
	onMessage(handler: (data: unknown) => void): () => void;
	onClose(handler: () => void): () => void;
	close(): void;
}

export interface IAxisRendererPortOptions {
	readonly contracts: ReadonlyArray<{ readonly id: string; readonly versions: readonly number[] }>;
	readonly timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
	readonly helloTimeoutMs?: number;
	/** The clock the message budget refills by (axisRateBudget.ts): Date.now, or a fake in tests. */
	readonly now?: () => number;
}

/** The protocol's frame bounds (packages/protocol/src/limits.ts; equal by test). */
export const AXIS_FRAME_MAX_DEPTH = 16;
export const AXIS_FRAME_MAX_NODES = 10_000;
export const AXIS_FRAME_MAX_STRING = 262_144;
export const AXIS_FRAME_MAX_BYTES = 1_048_576;
/** Calls waiting at once, the answer margin past the welcome's timeout, and the dropped frames tolerated before closing. */
export const AXIS_PORT_MAX_PENDING = 64;
export const AXIS_PORT_ANSWER_MARGIN_MS = 5_000;
export const AXIS_PORT_MAX_DROPPED = 64;
const MAX_TIMEOUT_MS = 30_000;
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const CONTRACT_ID = /^axis\.[a-z][a-z0-9-]{0,31}$/;
const METHOD = /^[a-zA-Z][a-zA-Z0-9]{0,63}$/;
const ERROR_KEYS = new Set(['code', 'message', 'retryable', 'correlationId', 'details']);

/** A failure on this side: a closed code only. */
export class AxisPortError extends Error {
	constructor(readonly code: AxisCallErrorCode) {
		super(code);
		this.name = 'AxisPortError';
	}
}

type Plain = Readonly<Record<string, unknown>>;

/** Whether `value` is a frame: plain data within the bounds, with no forbidden key and no shared reference. */
export function isFrame(value: unknown): boolean {
	let nodes = 0;
	let bytes = 0;
	const seen = new Set<object>();
	const walk = (v: unknown, depth: number): boolean => {
		if (++nodes > AXIS_FRAME_MAX_NODES) {
			return false;
		}
		if (v === null || typeof v === 'boolean') {
			bytes += 4;
			return true;
		}
		if (typeof v === 'number') {
			bytes += 8;
			return Number.isFinite(v);
		}
		if (typeof v === 'string') {
			bytes += v.length * 3;
			return v.length <= AXIS_FRAME_MAX_STRING && bytes <= AXIS_FRAME_MAX_BYTES;
		}
		if (typeof v !== 'object' || depth > AXIS_FRAME_MAX_DEPTH || seen.has(v)) {
			return false;
		}
		seen.add(v);
		const proto = Object.getPrototypeOf(v);
		const array = Array.isArray(v);
		if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
			return false;
		}
		for (const key of Reflect.ownKeys(v)) {
			if (typeof key !== 'string' || FORBIDDEN.has(key)) {
				if (!(array && key === 'length')) {
					return false;
				}
				continue;
			}
			if (array && key === 'length') {
				continue;
			}
			const d = Object.getOwnPropertyDescriptor(v, key);
			if (d === undefined || !('value' in d)) {
				return false;
			}
			bytes += key.length * 3;
			if (!walk(d.value, depth + 1)) {
				return false;
			}
		}
		return bytes <= AXIS_FRAME_MAX_BYTES;
	};
	try {
		return walk(value, 1);
	} catch {
		return false; // a Proxy's trap that throws: not a frame
	}
}

const exactly = (v: unknown, keys: readonly string[], optional: readonly string[] = []): v is Plain =>
	typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).every(k => keys.includes(k) || optional.includes(k)) && keys.every(k => Object.hasOwn(v, k));
const int = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export interface IAxisWelcome {
	readonly contracts: ReadonlyMap<string, number>;
	readonly maxTimeoutMs: number;
	readonly maxInFlight: number;
}

/** A `welcome` frame, or undefined. */
export function parseWelcomeFrame(frame: unknown): IAxisWelcome | undefined {
	if (!isFrame(frame) || !exactly(frame, ['type', 'protocolVersion', 'contracts', 'limits']) || frame.type !== 'welcome' || frame.protocolVersion !== 1) {
		return undefined;
	}
	const { contracts, limits } = frame;
	if (!Array.isArray(contracts) || contracts.length > 64 || !exactly(limits, ['maxMessageBytes', 'maxInFlight', 'maxTimeoutMs'])) {
		return undefined;
	}
	if (!int(limits.maxMessageBytes, 1, Number.MAX_SAFE_INTEGER) || !int(limits.maxInFlight, 1, Number.MAX_SAFE_INTEGER) || !int(limits.maxTimeoutMs, 1, MAX_TIMEOUT_MS)) {
		return undefined;
	}
	const selected = new Map<string, number>();
	for (const c of contracts) {
		if (!exactly(c, ['id', 'version']) || typeof c.id !== 'string' || !CONTRACT_ID.test(c.id) || !int(c.version, 1, 1000) || selected.has(c.id)) {
			return undefined;
		}
		selected.set(c.id, c.version);
	}
	return { contracts: selected, maxTimeoutMs: limits.maxTimeoutMs, maxInFlight: limits.maxInFlight };
}

/** An answer frame: its id and outcome (an error as its closed code only), or undefined. */
export function parseAnswerFrame(frame: unknown): { readonly id: string; readonly ok: true; readonly result: unknown } | { readonly id: string; readonly ok: false; readonly code: AxisCallErrorCode } | undefined {
	if (!isFrame(frame) || typeof frame !== 'object' || frame === null) {
		return undefined;
	}
	const f = frame as Plain;
	if (f.ok === true && exactly(f, ['v', 'id', 'ok', 'result']) && f.v === 1 && typeof f.id === 'string' && f.id.length >= 1 && f.id.length <= 64) {
		return { id: f.id, ok: true, result: wireDataCopy(f.result) };
	}
	if (f.ok === false && exactly(f, ['v', 'id', 'ok', 'error']) && f.v === 1 && typeof f.id === 'string' && f.id.length >= 1 && f.id.length <= 64) {
		const e = f.error;
		if (typeof e !== 'object' || e === null || Array.isArray(e) || !Object.keys(e).every(k => ERROR_KEYS.has(k))) {
			return undefined;
		}
		// The daemon's codes start E_ (the client-side `unavailable` and `invalid_reply` are never taken from it).
		const code = (e as Plain).code;
		return { id: f.id, ok: false, code: toCallErrorCode(typeof code === 'string' && code.startsWith('E_') ? code : undefined) };
	}
	return undefined;
}

const realTimers = { set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms), clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) };

interface Waiting {
	readonly settle: (outcome: { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: { readonly code: AxisCallErrorCode } } | AxisPortError) => void;
}

export class AxisRendererPortClient implements IAxisConnectedClient {
	readonly #port: IAxisRendererPort;
	readonly #welcome: IAxisWelcome;
	readonly #timers: NonNullable<IAxisRendererPortOptions['timers']>;
	readonly #waiting = new Map<string, Waiting>();
	/** Ids this side cancelled or timed out, whose one late answer is expected, each with the timer that forgets it. */
	readonly #abandoned = new Map<string, unknown>();
	readonly #offs: Array<() => void> = [];
	#n = 0;
	#dropped = 0;
	#closed = false;

	readonly #budget: AxisRateBudget;

	private constructor(port: IAxisRendererPort, welcome: IAxisWelcome, timers: NonNullable<IAxisRendererPortOptions['timers']>, now: () => number) {
		this.#port = port;
		this.#welcome = welcome;
		this.#timers = timers;
		this.#budget = new AxisRateBudget(AXIS_PORT_MESSAGES_PER_SECOND, AXIS_PORT_MESSAGE_BURST, now);
		this.#offs.push(port.onMessage(m => this.#receive(m)));
		this.#offs.push(port.onClose(() => this.#shut()));
	}

	/** Sends `hello` and waits for `welcome`; rejects (`E_UNAUTHENTICATED`, `E_TIMEOUT` or `unavailable`) and closes the port otherwise. */
	static open(port: IAxisRendererPort, options: IAxisRendererPortOptions): Promise<AxisRendererPortClient> {
		const timers = options.timers ?? realTimers;
		return new Promise((resolve, reject) => {
			const offs: Array<() => void> = [];
			let done = false;
			const finish = (outcome: IAxisWelcome | AxisPortError) => {
				if (done) {
					return;
				}
				done = true;
				timers.clear(timer);
				for (const off of offs.splice(0)) {
					off();
				}
				if (outcome instanceof AxisPortError) {
					try {
						port.close();
					} catch {
						// already closed
					}
					reject(outcome);
				} else {
					resolve(new AxisRendererPortClient(port, outcome, timers, options.now ?? Date.now));
				}
			};
			const timer = timers.set(() => finish(new AxisPortError('E_TIMEOUT')), options.helloTimeoutMs ?? 10_000);
			offs.push(port.onMessage(m => {
				const welcome = parseWelcomeFrame(m);
				finish(welcome ?? new AxisPortError('E_UNAUTHENTICATED'));
			}));
			offs.push(port.onClose(() => finish(new AxisPortError('E_UNAUTHENTICATED'))));
			try {
				port.send({ type: 'hello', protocolVersions: [1], contracts: options.contracts.map(c => ({ id: c.id, versions: [...c.versions] })) });
			} catch {
				finish(new AxisPortError('unavailable'));
			}
		});
	}

	get closed(): boolean {
		return this.#closed;
	}

	/** The contract versions the welcome selected. */
	get contracts(): ReadonlyMap<string, number> {
		return this.#welcome.contracts;
	}

	call(contract: string, method: string, payload: unknown, options: { readonly signal?: AbortSignal } = {}): Promise<{ readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: { readonly code: AxisCallErrorCode } }> {
		if (this.#closed) {
			return Promise.reject(new AxisPortError('unavailable'));
		}
		const version = this.#welcome.contracts.get(contract);
		if (version === undefined) {
			return Promise.reject(new AxisPortError('E_VERSION_UNSUPPORTED'));
		}
		if (!METHOD.test(method) || !isFrame(payload)) {
			return Promise.reject(new AxisPortError('E_INVALID_ARGUMENT'));
		}
		if (this.#waiting.size >= Math.min(AXIS_PORT_MAX_PENDING, this.#welcome.maxInFlight) || this.#abandoned.size >= AXIS_PORT_MAX_PENDING) {
			return Promise.reject(new AxisPortError('E_BACKPRESSURE'));
		}
		const { signal } = options;
		if (signal?.aborted === true) {
			return Promise.reject(new AxisPortError('E_CANCELLED'));
		}
		// The connection's message budget, last: only a call that will be sent spends it (its request and its one cancel).
		if (!this.#budget.take(AXIS_MESSAGES_PER_CALL)) {
			return Promise.reject(new AxisPortError('E_BACKPRESSURE'));
		}
		const id = `c${++this.#n}`;
		return new Promise((resolve, reject) => {
			const cancel = () => {
				this.#abandoned.set(id, this.#timers.set(() => this.#abandoned.delete(id), this.#welcome.maxTimeoutMs + AXIS_PORT_ANSWER_MARGIN_MS));
				try {
					this.#port.send({ v: 1, cancel: id });
				} catch {
					// closed: the close fails the call anyway
				}
			};
			const onAbort = () => {
				if (this.#waiting.has(id)) {
					cancel();
					settle(new AxisPortError('E_CANCELLED'));
				}
			};
			const timer = this.#timers.set(() => {
				if (this.#waiting.has(id)) {
					cancel();
					settle(new AxisPortError('E_TIMEOUT'));
				}
			}, this.#welcome.maxTimeoutMs + AXIS_PORT_ANSWER_MARGIN_MS);
			const settle: Waiting['settle'] = outcome => {
				if (!this.#waiting.delete(id)) {
					return;
				}
				this.#timers.clear(timer);
				signal?.removeEventListener('abort', onAbort);
				if (outcome instanceof AxisPortError) {
					reject(outcome);
				} else {
					resolve(outcome);
				}
			};
			this.#waiting.set(id, { settle });
			signal?.addEventListener('abort', onAbort, { once: true });
			try {
				this.#port.send({ v: 1, id, contract, contractVersion: version, method, payload });
			} catch {
				settle(new AxisPortError('unavailable'));
			}
		});
	}

	close(): void {
		try {
			this.#port.close();
		} catch {
			// already closed
		}
		this.#shut();
	}

	#receive(frame: unknown): void {
		if (this.#closed) {
			return;
		}
		const answer = parseAnswerFrame(frame);
		if (answer === undefined) {
			// Not an answer: a waiting call it names fails; anything else is dropped and counted.
			const id = idOf(frame);
			const waiting = id === undefined ? undefined : this.#waiting.get(id);
			if (waiting !== undefined) {
				waiting.settle(new AxisPortError('invalid_reply'));
			} else {
				this.#drop();
			}
			return;
		}
		const waiting = this.#waiting.get(answer.id);
		if (waiting === undefined) {
			if (this.#abandoned.has(answer.id)) {
				this.#timers.clear(this.#abandoned.get(answer.id));
				this.#abandoned.delete(answer.id);
			} else {
				this.#drop(); // a second answer or an unknown id
			}
			return;
		}
		this.#dropped = 0; // a good answer: strays before it do not add up
		waiting.settle(answer.ok ? { ok: true, result: answer.result } : { ok: false, error: { code: answer.code } });
	}

	#drop(): void {
		if (++this.#dropped > AXIS_PORT_MAX_DROPPED) {
			this.close();
		}
	}

	#shut(): void {
		if (this.#closed) {
			return;
		}
		this.#closed = true;
		for (const off of this.#offs.splice(0)) {
			off();
		}
		for (const w of [...this.#waiting.values()]) {
			w.settle(new AxisPortError('unavailable'));
		}
		for (const timer of this.#abandoned.values()) {
			this.#timers.clear(timer);
		}
		this.#abandoned.clear();
	}
}

/** The `id` of a frame as an own data string, or undefined; nothing on it runs. */
function idOf(frame: unknown): string | undefined {
	try {
		if (typeof frame !== 'object' || frame === null) {
			return undefined;
		}
		const d = Object.getOwnPropertyDescriptor(frame, 'id');
		return d !== undefined && 'value' in d && typeof d.value === 'string' ? d.value : undefined;
	} catch {
		return undefined;
	}
}
