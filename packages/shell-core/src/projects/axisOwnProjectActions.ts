// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The own shell's project actions, renderer side (OS-9; docs/design/own-shell-project-actions.md §2). The renderer only ASKS:
// it sends main `{ nonce, action }`, or `{ nonce, action: "open", projectId }` with an id from the daemon's projects list, and
// never a path. Main draws its own picker and dialogs and decides. What comes back is a closed outcome read strictly; what the
// user sees is a sentence from the closed table below, never text from main or the daemon. The transport is the renderer's one
// bridge module (apps/desktop/renderer/data/bridge.ts); this file is pure.

import { BRAND } from '@axis/ui';
import { localize } from '../base/nls.js';
import { AXIS_ID_PATTERN } from '../workspaces/axisWorkspaceData.js';

/** What the renderer may ask main for (main's `OWN_PROJECT_ACTIONS`). */
export const AXIS_OWN_PROJECT_ACTIONS = ['add', 'trust', 'untrust', 'status', 'open'] as const;
export type AxisOwnProjectAction = (typeof AXIS_OWN_PROJECT_ACTIONS)[number];

/** Main's closed outcomes (`OWN_PROJECT_OUTCOMES` in packages/daemon-host/src/main/own-project-actions.ts, pinned by test). */
export const AXIS_OWN_PROJECT_OUTCOMES = ['added', 'added_read_only', 'trusted', 'untrusted', 'cancelled', 'expired', 'no_folder', 'not_a_repository', 'refused', 'busy', 'unavailable', 'status_trusted', 'status_read_only', 'status_not_registered', 'opened', 'not_found', 'nested_project', 'excluded_root'] as const;
export type AxisOwnProjectOutcome = (typeof AXIS_OWN_PROJECT_OUTCOMES)[number];

/** The outcomes that carry the bound project's id. */
const WITH_PROJECT: readonly AxisOwnProjectOutcome[] = ['status_trusted', 'status_read_only'];

/**
 * How long the renderer waits for main's answer, per action, set above main's worst case as the design and native queue
 * state it (own-shell-project-actions.md §4, daemon-host/src/main/native-queue.ts): `add` can wait up to 60 s for the
 * native queue, holds the folder picker up to 10 minutes, then inspects (15 s), waits for and shows its dialog (60 s each)
 * and registers (15 s), about 750 s in all, so 14 minutes; `trust` describes, inspects, asks and grants (15 + 15 + 60 + 15 s
 * plus a queue wait), so 150 s is above it only without a queue wait and the honest answer past it is `no_answer`; the
 * others make one host request (15 s). Past a bound the renderer says it has no answer yet (`no_answer`), never that nothing
 * changed, and the caller reads the projects again.
 */
export const AXIS_OWN_PROJECT_TIMEOUT_MS: Readonly<Record<AxisOwnProjectAction, number>> = Object.freeze({
	add: 14 * 60_000,
	trust: 150_000,
	untrust: 60_000,
	open: 60_000,
	status: 60_000,
});
/** The request nonce: 16 random bytes, base64url (22 characters; main's `REQUEST_NONCE` accepts it). */
export const AXIS_OWN_PROJECT_NONCE = /^[A-Za-z0-9_-]{22}$/;

export type AxisOwnProjectRequest =
	| { readonly nonce: string; readonly action: Exclude<AxisOwnProjectAction, 'open'> }
	| { readonly nonce: string; readonly action: 'open'; readonly projectId: string };

/** What the renderer itself may answer: main's outcomes, and `no_answer` when main did not answer in time. */
export type AxisOwnProjectResult = AxisOwnProjectOutcome | 'no_answer';

export interface IAxisOwnProjectAnswer {
	readonly outcome: AxisOwnProjectResult;
	/** Only on `status_trusted` and `status_read_only`. */
	readonly projectId?: string;
}

/** The one bridge to main: send a request, hear every answer (the bridge already checked source, origin and channel). */
export interface IAxisProjectBridge {
	send(request: AxisOwnProjectRequest): void;
	onAnswer(listener: (data: unknown) => void): () => void;
}

/** One request, exactly: a closed action, a fresh nonce, and a project id for `open` only (checked by the caller's list). */
export function ownProjectRequest(nonce: string, action: AxisOwnProjectAction, projectId?: string): AxisOwnProjectRequest {
	if (!AXIS_OWN_PROJECT_NONCE.test(nonce) || !(AXIS_OWN_PROJECT_ACTIONS as readonly string[]).includes(action)) {
		throw new Error('invalid project request');
	}
	if (action === 'open') {
		if (typeof projectId !== 'string' || !AXIS_ID_PATTERN.test(projectId)) {
			throw new Error('invalid project request');
		}
		return Object.freeze({ nonce, action, projectId });
	}
	if (projectId !== undefined) {
		throw new Error('invalid project request');
	}
	return Object.freeze({ nonce, action });
}

/** An own data property's value, or undefined for an accessor (never run). */
function own(value: object, key: string): unknown {
	const d = Object.getOwnPropertyDescriptor(value, key);
	return d !== undefined && 'value' in d ? d.value : undefined;
}

/**
 * Main's answer read strictly: a plain object with exactly `nonce` and `outcome` (and `projectId` on the two status outcomes
 * that carry it), own data properties, a closed outcome; or exactly `{ nonce, error: "not_available" }`, main's answer when
 * its project actions never started, read as `unavailable` at once. Anything else is undefined: it settles nothing. A thrown
 * trap is caught and never read.
 */
export function readOwnProjectAnswer(value: unknown): { readonly nonce: string; readonly answer: IAxisOwnProjectAnswer } | undefined {
	try {
		if (typeof value !== 'object' || value === null || Array.isArray(value)) {
			return undefined;
		}
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) {
			return undefined;
		}
		const keys = Reflect.ownKeys(value);
		if (keys.length === 2 && keys.includes('nonce') && keys.includes('error')) {
			const nonce = own(value, 'nonce');
			return typeof nonce === 'string' && AXIS_OWN_PROJECT_NONCE.test(nonce) && own(value, 'error') === 'not_available' ? Object.freeze({ nonce, answer: Object.freeze({ outcome: 'unavailable' as const }) }) : undefined;
		}
		if (keys.length > 3 || keys.some(k => typeof k !== 'string' || !['nonce', 'outcome', 'projectId'].includes(k))) {
			return undefined;
		}
		const nonce = own(value, 'nonce');
		const outcome = own(value, 'outcome');
		if (typeof nonce !== 'string' || !AXIS_OWN_PROJECT_NONCE.test(nonce) || typeof outcome !== 'string' || !(AXIS_OWN_PROJECT_OUTCOMES as readonly string[]).includes(outcome)) {
			return undefined;
		}
		const o = outcome as AxisOwnProjectOutcome;
		if (keys.includes('projectId')) {
			const projectId = own(value, 'projectId');
			if (!WITH_PROJECT.includes(o) || typeof projectId !== 'string' || !AXIS_ID_PATTERN.test(projectId)) {
				return undefined;
			}
			return Object.freeze({ nonce, answer: Object.freeze({ outcome: o, projectId }) });
		}
		return Object.freeze({ nonce, answer: Object.freeze({ outcome: o }) });
	} catch {
		return undefined;
	}
}

/** The sentence the polite status region announces for an outcome: from this closed table only. */
export function ownProjectSentence(outcome: AxisOwnProjectResult): string {
	switch (outcome) {
		case 'no_answer': return localize('axis.ownProject.noAnswer', "No answer from {0} yet. The project list is read again; it shows what is true.", BRAND.productName);
		case 'added': return localize('axis.ownProject.added', "Added the repository. It is trusted to run.");
		case 'added_read_only': return localize('axis.ownProject.addedReadOnly', "Added the repository read only.");
		case 'trusted': return localize('axis.ownProject.trusted', "The repository is trusted to run.");
		case 'untrusted': return localize('axis.ownProject.untrusted', "The repository is read only now. Its runs were stopped.");
		case 'cancelled': return localize('axis.ownProject.cancelled', "Cancelled. Nothing changed.");
		case 'expired': return localize('axis.ownProject.expired', "The dialog timed out. Nothing changed.");
		case 'no_folder': return localize('axis.ownProject.noFolder', "No project is open in this window. Nothing changed.");
		case 'not_a_repository': return localize('axis.ownProject.notRepo', "That folder is not the top folder of a git repository. Choose the repository's top folder.");
		case 'refused': return localize('axis.ownProject.refused', "That cannot be done for this project now. Nothing changed.");
		case 'busy': return localize('axis.ownProject.busy', "Another project action is in progress, or one was just cancelled. Try again in a minute.");
		case 'unavailable': return localize('axis.ownProject.unavailable', "The {0} service is not available. Nothing changed.", BRAND.productName);
		case 'status_trusted': return localize('axis.ownProject.statusTrusted', "This project is trusted to run.");
		case 'status_read_only': return localize('axis.ownProject.statusReadOnly', "This project is read only.");
		case 'status_not_registered': return localize('axis.ownProject.statusNotRegistered', "This project is no longer registered.");
		case 'opened': return localize('axis.ownProject.opened', "This window now shows that project.");
		case 'not_found': return localize('axis.ownProject.notFound', "That project is no longer registered. Nothing changed.");
		case 'nested_project': return localize('axis.ownProject.nested', "That folder is inside or around a project already added. Nothing changed.");
		case 'excluded_root': return localize('axis.ownProject.excluded', "That folder holds {0}'s own data, so it cannot be added.", BRAND.productName);
	}
}

/** The clock the client's bound runs on. */
export interface IAxisProjectTimers {
	setTimeout(run: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

function base64url(bytes: Uint8Array): string {
	let s = '';
	for (const b of bytes) {
		s += String.fromCharCode(b);
	}
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * One action in flight per window: a second one while one waits is `busy` here and nothing is sent. Answers are matched by
 * exact nonce, so a foreign, repeated or late answer settles nothing; no answer within the bound is `unavailable`.
 */
export class AxisOwnProjectClient {
	private pending: { readonly nonce: string; readonly settle: (a: IAxisOwnProjectAnswer) => void } | undefined;
	private readonly off: () => void;
	private disposed = false;

	constructor(
		private readonly bridge: IAxisProjectBridge,
		private readonly randomBytes: (n: number) => Uint8Array,
		private readonly timers: IAxisProjectTimers = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: h => clearTimeout(h as ReturnType<typeof setTimeout>) },
		private readonly timeoutMs: Readonly<Record<AxisOwnProjectAction, number>> = AXIS_OWN_PROJECT_TIMEOUT_MS,
	) {
		this.off = bridge.onAnswer(data => this.onAnswer(data));
	}

	get busy(): boolean {
		return this.pending !== undefined;
	}

	/**
	 * Asks main. `open` takes a project id that must be one of `known` (the ids of the last snapshot's projects): any other id
	 * is `refused` here and nothing is sent.
	 */
	run(action: Exclude<AxisOwnProjectAction, 'open'>): Promise<IAxisOwnProjectAnswer>;
	run(action: 'open', projectId: string, known: ReadonlySet<string>): Promise<IAxisOwnProjectAnswer>;
	run(action: AxisOwnProjectAction, projectId?: string, known?: ReadonlySet<string>): Promise<IAxisOwnProjectAnswer> {
		if (this.disposed) {
			return Promise.resolve(Object.freeze({ outcome: 'unavailable' as const }));
		}
		if (this.pending !== undefined) {
			return Promise.resolve(Object.freeze({ outcome: 'busy' as const }));
		}
		if (action === 'open' && (typeof projectId !== 'string' || !AXIS_ID_PATTERN.test(projectId) || known === undefined || !known.has(projectId))) {
			return Promise.resolve(Object.freeze({ outcome: 'refused' as const }));
		}
		let request: AxisOwnProjectRequest;
		try {
			request = ownProjectRequest(base64url(this.randomBytes(16)), action, action === 'open' ? projectId : undefined);
		} catch {
			return Promise.resolve(Object.freeze({ outcome: 'refused' as const }));
		}
		return new Promise(resolve => {
			const timer = this.timers.setTimeout(() => settle(Object.freeze({ outcome: 'no_answer' as const })), this.timeoutMs[action]);
			const settle = (answer: IAxisOwnProjectAnswer) => {
				if (this.pending?.nonce !== request.nonce) {
					return;
				}
				this.timers.clearTimeout(timer);
				this.pending = undefined;
				resolve(answer);
			};
			this.pending = { nonce: request.nonce, settle };
			try {
				this.bridge.send(request);
			} catch {
				settle(Object.freeze({ outcome: 'unavailable' as const }));
			}
		});
	}

	dispose(): void {
		this.disposed = true;
		this.off();
		this.pending?.settle(Object.freeze({ outcome: 'unavailable' as const }));
	}

	private onAnswer(data: unknown): void {
		const read = readOwnProjectAnswer(data);
		if (read !== undefined && this.pending !== undefined && read.nonce === this.pending.nonce) {
			this.pending.settle(read.answer);
		}
	}
}
