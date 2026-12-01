// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The core's one path from a module to the daemon (OS-14a; shell-modules.md section 7). A module reaches a daemon pair only
// if the pair is in BOTH this closed table and the module's own manifest: anything else is refused before anything is sent.
// Each pair is one literal call, its reply read through its strict reader, so the daemon-call rule (literal pairs, readers
// required) holds here as everywhere in the daemon layer and no non-literal pass-through is added. The params sent are
// built here from checked values (each own data property read once into a fresh object), never the caller's object, so a
// Proxy or a getter cannot change what was checked. Errors reach the module as the core's closed codes. The module's host
// (@axis/shell-sdk) has already checked the pair against the manifest and copied the params; this is the core's own check,
// whatever is in front of it. The target a module names is NOT tied to the workspace its route shows: the daemon decides
// what each target may read (shell-modules.md section 7, RR-112).

import { CancellationTokenSource } from '../base/cancellation.js';
import { AXIS_ERROR_CODES, AxisDaemonCallError, type AxisCallErrorCode, type IAxisDaemonClient } from './axisDaemonClient.js';
import { readProjects, readWorktrees } from './axisDaemonReplies.js';
import { AXIS_MODULE_MESSAGE_BURST, AXIS_MODULE_MESSAGES_PER_SECOND, AxisRateBudget, createModulesBudget } from './axisRateBudget.js';
import { AXIS_FILES_CURSOR, readFilesList, readFilesRead, readFilesStat } from './axisFilesReplies.js';
import { AXIS_ID_PATTERN } from '../workspaces/axisWorkspaceData.js';

/** Every daemon pair any module may reach (v0): reads only (pinned against the protocol's side effects by test). */
export const AXIS_MODULE_PAIRS = Object.freeze(['axis.files/1 list', 'axis.files/1 stat', 'axis.files/1 read', 'axis.projects/1 list', 'axis.worktrees/1 list'] as const);
export type AxisModulePair = (typeof AXIS_MODULE_PAIRS)[number];

/** Calls one module may have in flight: modules share the shell's daemon connection, whose own limit is per connection. */
export const AXIS_MODULE_IN_FLIGHT = 4;

/** What the host gets for one call: the read reply, or a closed code. */
export type AxisModuleSendResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code: AxisCallErrorCode };

/** The files contract's path bounds (packages/protocol/src/files.ts). */
const MAX_PATH_BYTES = 4096;
const MAX_SEGMENTS = 256;
const MAX_SEGMENT_BYTES = 255;
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const utf8 = (s: string): number => new TextEncoder().encode(s).length;

function refuse(): never {
	throw new AxisDaemonCallError('E_INVALID_ARGUMENT');
}

/** The params as a fresh record: a plain object's own data properties, each read once, keys only from `allowed`. */
function ownData(params: object, allowed: readonly string[]): Record<string, unknown> {
	const proto = Object.getPrototypeOf(params);
	if (proto !== Object.prototype && proto !== null) {
		refuse();
	}
	const out: Record<string, unknown> = Object.create(null);
	for (const key of Reflect.ownKeys(params)) {
		if (typeof key !== 'string' || !allowed.includes(key)) {
			refuse();
		}
		const d = Object.getOwnPropertyDescriptor(params, key);
		if (d === undefined || !('value' in d)) {
			refuse();
		}
		out[key] = d.value;
	}
	return out;
}

const id = (v: unknown): string => (typeof v === 'string' && AXIS_ID_PATTERN.test(v) ? v : refuse());

/** `{ workspaceId }` or `{ projectId }`, rebuilt. */
function target(v: unknown): { readonly workspaceId: string } | { readonly projectId: string } {
	if (typeof v !== 'object' || v === null || Array.isArray(v)) {
		refuse();
	}
	const t = ownData(v, ['workspaceId', 'projectId']);
	const keys = Object.keys(t);
	if (keys.length !== 1) {
		refuse();
	}
	return keys[0] === 'workspaceId' ? { workspaceId: id(t.workspaceId) } : { projectId: id(t.projectId) };
}

/** A worktree-relative path (section 8 and the files contract): `""` only where `root` is allowed. */
function path(v: unknown, root: boolean): string {
	if (typeof v !== 'string') {
		refuse();
	}
	if (v === '') {
		return root ? v : refuse();
	}
	if (utf8(v) > MAX_PATH_BYTES || UNSAFE.test(v) || v.startsWith('/') || v.includes('\\') || /^[A-Za-z]:/.test(v)) {
		refuse();
	}
	const segments = v.split('/');
	if (segments.length > MAX_SEGMENTS || segments.some(s => s === '' || s === '.' || s === '..' || utf8(s) > MAX_SEGMENT_BYTES)) {
		refuse();
	}
	return v;
}

/**
 * The host's `send` for one module: `declared` is the module's manifest pairs (`<contract>/<version> <method>`). A pair is
 * sent only when both are primitive strings, the pair is in `AXIS_MODULE_PAIRS` and in `declared`, the params pass the
 * pair's rules, the module has fewer than `AXIS_MODULE_IN_FLIGHT` calls in flight, and both its own message budget and the one
 * all modules share (`options.shared`; axisRateBudget.ts) have room for the request (else `E_BACKPRESSURE`, nothing sent). A
 * call cancelled before it settles is charged its cancel too, into debt if need be. The module
 * never sends `reveal` (the sensitive-file reveal is a separate, audited path).
 */
export function createModuleSend(client: IAxisDaemonClient, declared: ReadonlySet<string>, options: { readonly now?: () => number; readonly shared?: AxisRateBudget } = {}) {
	let inFlight = 0;
	const budget = new AxisRateBudget(AXIS_MODULE_MESSAGES_PER_SECOND, AXIS_MODULE_MESSAGE_BURST, options.now);
	const shared = options.shared ?? createModulesBudget(options.now);
	return async (contract: unknown, method: unknown, params: unknown, signal: AbortSignal): Promise<AxisModuleSendResult> => {
		if (typeof contract !== 'string' || typeof method !== 'string' || typeof params !== 'object' || params === null || Array.isArray(params)) {
			return { ok: false, code: 'E_POLICY_DENIED' };
		}
		const pair = `${contract} ${method}`;
		if (!(AXIS_MODULE_PAIRS as readonly string[]).includes(pair) || !declared.has(pair)) {
			return { ok: false, code: 'E_POLICY_DENIED' };
		}
		if (inFlight >= AXIS_MODULE_IN_FLIGHT || !budget.has(1) || !shared.has(1)) {
			return { ok: false, code: 'E_BACKPRESSURE' };
		}
		budget.take(1);
		shared.take(1);
		inFlight++;
		// The slot is released once: on an abort right after the cancel ran (the port client has queued the cancel frame
		// and rejected the call by then), so a new call in the same tick has it; otherwise when the call settles.
		let held = true;
		const release = () => {
			if (held) {
				held = false;
				inFlight--;
			}
		};
		const cancel = new CancellationTokenSource();
		// The listener goes in the same `finally` that settles the call, so an abort here is always of a call still waiting:
		// its cancel frame goes out now, charged to both budgets (never refused).
		const onAbort = () => {
			budget.charge(1);
			shared.charge(1);
			cancel.cancel();
			release();
		};
		if (signal.aborted) {
			cancel.cancel();
		} else {
			signal.addEventListener('abort', onAbort, { once: true });
		}
		try {
			return { ok: true, value: await call(client, pair as AxisModulePair, params, cancel.token) };
		} catch (error) {
			const code = error instanceof AxisDaemonCallError && (AXIS_ERROR_CODES as readonly string[]).includes(error.code) ? error.code : 'E_INTERNAL';
			return { ok: false, code };
		} finally {
			release();
			signal.removeEventListener('abort', onAbort);
			cancel.dispose();
		}
	};
}

/** One literal call per pair, each with params built from checked values and its reply read by its reader. */
async function call(client: IAxisDaemonClient, pair: AxisModulePair, params: object, token: CancellationTokenSource['token']): Promise<unknown> {
	switch (pair) {
		case 'axis.files/1 list': {
			const p = ownData(params, ['target', 'path', 'cursor']);
			const cursor = p.cursor === undefined ? undefined : typeof p.cursor === 'string' && AXIS_FILES_CURSOR.test(p.cursor) ? p.cursor : refuse();
			const sent = { target: target(p.target), path: path(p.path, true), ...(cursor === undefined ? {} : { cursor }) };
			return readFilesList(await client.request('axis.files', 'list', sent, token));
		}
		case 'axis.files/1 stat': {
			const p = ownData(params, ['target', 'path']);
			return readFilesStat(await client.request('axis.files', 'stat', { target: target(p.target), path: path(p.path, false) }, token));
		}
		case 'axis.files/1 read': {
			const p = ownData(params, ['target', 'path']);
			return readFilesRead(await client.request('axis.files', 'read', { target: target(p.target), path: path(p.path, false) }, token));
		}
		case 'axis.projects/1 list': {
			ownData(params, []);
			return readProjects(await client.request('axis.projects', 'list', {}, token));
		}
		case 'axis.worktrees/1 list': {
			const p = ownData(params, ['projectId', 'includeLocal']);
			const includeLocal = p.includeLocal === undefined ? undefined : typeof p.includeLocal === 'boolean' ? p.includeLocal : refuse();
			const sent = { projectId: id(p.projectId), ...(includeLocal === undefined ? {} : { includeLocal }) };
			return readWorktrees(await client.request('axis.worktrees', 'list', sent, token), undefined, { local: includeLocal === true });
		}
	}
}
