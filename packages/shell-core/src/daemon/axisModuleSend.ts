// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The core's one path from a module to the daemon (OS-14a; shell-modules.md section 7). A module reaches a daemon pair only
// if the pair is in BOTH this closed table and the module's own manifest: anything else is refused before anything is sent.
// Each pair is one literal call, its reply read through its strict reader, so the daemon-call rule (literal pairs, readers
// required) holds here as everywhere in the daemon layer and no non-literal pass-through is added. Errors reach the module
// as the core's closed codes. The module's host (@axis/shell-sdk) has already checked the pair against the manifest and
// read the params into a frozen plain copy; this is the core's own check, whatever a manifest says.

import { CancellationTokenSource } from '../base/cancellation.js';
import { AXIS_ERROR_CODES, AxisDaemonCallError, type AxisCallErrorCode, type IAxisDaemonClient } from './axisDaemonClient.js';
import { readProjects, readWorktrees } from './axisDaemonReplies.js';
import { readFilesList, readFilesRead, readFilesStat } from './axisFilesReplies.js';

/** Every daemon pair any module may reach (v0). Adding one is a reviewed change to this table and to its tests. */
export const AXIS_MODULE_PAIRS = Object.freeze(['axis.files/1 list', 'axis.files/1 stat', 'axis.files/1 read', 'axis.projects/1 list', 'axis.worktrees/1 list'] as const);
export type AxisModulePair = (typeof AXIS_MODULE_PAIRS)[number];

/** What the host gets for one call: the read reply, or a closed code. */
export type AxisModuleSendResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code: AxisCallErrorCode };

/** A plain object's own keys are exactly some of `allowed`. */
function keysWithin(params: object, allowed: readonly string[]): boolean {
	return Object.keys(params).every(k => allowed.includes(k));
}

/**
 * The host's `send` for one module: `declared` is the module's manifest pairs (`<contract>/<version> <method>`). A pair is
 * sent only when both are primitive strings, the pair is in `AXIS_MODULE_PAIRS` and in `declared`. The module never sends
 * `reveal` (the sensitive-file reveal is a separate, audited path): a read with it is refused here.
 */
export function createModuleSend(client: IAxisDaemonClient, declared: ReadonlySet<string>) {
	return async (contract: unknown, method: unknown, params: unknown, signal: AbortSignal): Promise<AxisModuleSendResult> => {
		if (typeof contract !== 'string' || typeof method !== 'string' || typeof params !== 'object' || params === null || Array.isArray(params)) {
			return { ok: false, code: 'E_POLICY_DENIED' };
		}
		// The host hands a plain frozen copy; the core does not rely on it: a non-plain prototype (an inherited toJSON or
		// key) is refused here too.
		const proto = Object.getPrototypeOf(params);
		if (proto !== Object.prototype && proto !== null) {
			return { ok: false, code: 'E_INVALID_ARGUMENT' };
		}
		const pair = `${contract} ${method}`;
		if (!(AXIS_MODULE_PAIRS as readonly string[]).includes(pair) || !declared.has(pair)) {
			return { ok: false, code: 'E_POLICY_DENIED' };
		}
		const cancel = new CancellationTokenSource();
		const onAbort = () => cancel.cancel();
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
			signal.removeEventListener('abort', onAbort);
			cancel.dispose();
		}
	};
}

/** One literal call per pair, each read by its reader. */
async function call(client: IAxisDaemonClient, pair: AxisModulePair, params: object, token: CancellationTokenSource['token']): Promise<unknown> {
	switch (pair) {
		case 'axis.files/1 list':
			if (!keysWithin(params, ['target', 'path', 'cursor'])) {
				throw new AxisDaemonCallError('E_INVALID_ARGUMENT');
			}
			return readFilesList(await client.request('axis.files', 'list', params, token));
		case 'axis.files/1 stat':
			if (!keysWithin(params, ['target', 'path'])) {
				throw new AxisDaemonCallError('E_INVALID_ARGUMENT');
			}
			return readFilesStat(await client.request('axis.files', 'stat', params, token));
		case 'axis.files/1 read':
			if (!keysWithin(params, ['target', 'path'])) {
				throw new AxisDaemonCallError('E_INVALID_ARGUMENT');
			}
			return readFilesRead(await client.request('axis.files', 'read', params, token));
		case 'axis.projects/1 list':
			if (!keysWithin(params, [])) {
				throw new AxisDaemonCallError('E_INVALID_ARGUMENT');
			}
			return readProjects(await client.request('axis.projects', 'list', {}, token));
		case 'axis.worktrees/1 list':
			if (!keysWithin(params, ['projectId', 'includeLocal'])) {
				throw new AxisDaemonCallError('E_INVALID_ARGUMENT');
			}
			return readWorktrees(await client.request('axis.worktrees', 'list', params, token), undefined, { local: (params as { includeLocal?: unknown }).includeLocal === true });
	}
}
