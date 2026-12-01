// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Ported from the legacy overlay (services/workspaces/common/axisSnapshotLoader.ts) by OS-5, redesigned to read the
// daemon only: the own shell's renderer reads no files, so the legacy disk reader (discovery) and its fallback are gone.

import { AxisDaemonCallError, isUsable, type AxisCallErrorCode, type AxisDaemonStatus } from '../daemon/axisDaemonClient.js';
import { type AxisDaemonApi } from '../daemon/axisDaemonApi.js';
import { type IAxisApprovalCard } from '../approvals/axisApprovals.js';
import { MAX_POLLED_PROJECTS } from './axisDaemonNotice.js';

/** The poll's projects go in groups of this many, with this pause between groups (axisRateBudget.ts: the shell is not budgeted). */
export const POLL_GROUP = 10;
export const POLL_PAUSE_MS = 150;
import { type IAxisAttentionInfo, type IAxisCliRun, type IAxisComposerRun, type IAxisProjectInfo, type IAxisWorkerInfo, type IAxisWorktreeInfo } from './axisWorkspaceData.js';
import { attentionOf, orderEntries, type IAxisWorkspaceEntry } from './axisWorkspaceModel.js';
import { displayName, lastPathSegment } from './displayText.js';

/**
 * Where the rows of a snapshot come from: `daemon` (a read, possibly the last good one marked stale) or `none` (the
 * daemon is not usable, or no read has worked yet: the view shows its loading, disconnected or empty state).
 */
export type AxisDataOrigin = 'daemon' | 'none';

/**
 * A part of the snapshot read on its own (home v0, OS-8): `ok` with its value, or `unavailable` when its read failed, so
 * a failure in one part never empties the others and a partial snapshot is never shown as complete.
 */
export type AxisSection<T> = { readonly state: 'ok'; readonly value: T } | { readonly state: 'unavailable' };

/** A section per project, in the snapshot's project order. */
export interface IAxisProjectSection<T> {
	readonly projectId: string;
	readonly section: AxisSection<T>;
}

/** Everything the dashboard shows, read at one time. */
export interface IAxisSnapshot {
	readonly origin: AxisDataOrigin;
	readonly projects: readonly IAxisProjectInfo[];
	readonly entries: readonly IAxisWorkspaceEntry[];
	/** Open approval challenges, display data only; `undefined` when unknown. */
	readonly approvals: readonly IAxisApprovalCard[] | undefined;
	/** The daemon is usable and answered, but has no registered project: the "add a project" empty state. */
	readonly notRegistered: boolean;
	readonly truncatedProjects: boolean;
	/** Set when the last daemon read failed; the rows are the last good ones, or none. */
	readonly staleError: AxisCallErrorCode | undefined;
	/** Each project's workers. */
	readonly workers: readonly IAxisProjectSection<readonly IAxisWorkerInfo[]>[];
	/** What needs the user, per project. */
	readonly attention: readonly IAxisProjectSection<IAxisAttentionInfo>[];
	/** Composer runs of every project (the daemon lists them together). */
	readonly composerRuns: AxisSection<readonly IAxisComposerRun[]>;
}

/** Same data, ignoring object identity. Used so an unchanged poll does not redraw the dashboard. */
export function sameSnapshot(a: IAxisSnapshot | undefined, b: IAxisSnapshot): boolean {
	return !!a && JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The key of a row: the daemon's journal id, or, for a worktree Axis did not create (no id), one derived from its
 * project and path. A derived key never equals a journal id (the `:` is outside the id pattern), so no run attaches
 * to it.
 */
export function workspaceKeyOf(worktree: IAxisWorktreeInfo): string {
	if (worktree.origin === 'local') {
		return `local:${worktree.projectId}`;
	}
	return worktree.id ?? `external:${worktree.projectId}:${worktree.path}`;
}

/** A snapshot with no rows, for a daemon that is not usable or has not answered yet. */
export function emptySnapshot(staleError?: AxisCallErrorCode): IAxisSnapshot {
	return { origin: 'none', projects: [], entries: [], approvals: undefined, notRegistered: false, truncatedProjects: false, staleError, workers: [], attention: [], composerRuns: UNAVAILABLE };
}

const UNAVAILABLE = Object.freeze({ state: 'unavailable' }) as AxisSection<never>;

/**
 * A section read on its own: its value, or `unavailable` when the read fails. A cancelled read is not a failed one: it
 * rethrows, so the whole load takes the stale path and a cancelled load is never kept as a good read.
 */
async function section<T>(read: () => Promise<T>): Promise<AxisSection<T>> {
	try {
		return { state: 'ok', value: await read() };
	} catch (error) {
		if (error instanceof AxisDaemonCallError && error.code === 'E_CANCELLED') {
			throw error;
		}
		return UNAVAILABLE;
	}
}

/** The row with the status read's counts in place of its own: a count the status read does not carry is dropped. */
function withStatus(worktree: IAxisWorktreeInfo, status: IAxisWorktreeInfo): IAxisWorktreeInfo {
	const { dirty: _dirty, ahead: _ahead, behind: _behind, ...rest } = worktree;
	return {
		...rest,
		...(status.dirty === undefined ? {} : { dirty: status.dirty }),
		...(status.ahead === undefined ? {} : { ahead: status.ahead }),
		...(status.behind === undefined ? {} : { behind: status.behind }),
	};
}

function buildEntries(projects: readonly IAxisProjectInfo[], worktrees: ReadonlyMap<string, readonly IAxisWorktreeInfo[]>, runs: readonly IAxisCliRun[]): IAxisWorkspaceEntry[] {
	const entries: IAxisWorkspaceEntry[] = [];
	for (const project of projects) {
		for (const worktree of worktrees.get(project.id) ?? []) {
			const key = workspaceKeyOf(worktree);
			const workspaceRuns = runs.filter(run => run.workspaceId === key);
			entries.push({
				key,
				project,
				worktree,
				// The repository's own checkout is the daemon's `local` row (DC-7), listed first when asked for.
				isLocalCheckout: worktree.origin === 'local',
				label: displayName(lastPathSegment(worktree.path)),
				runs: workspaceRuns,
				attention: attentionOf(worktree, workspaceRuns),
			});
		}
	}
	return orderEntries(entries, projects.map(p => p.id));
}

/**
 * Turns the daemon status and its replies into one snapshot. It holds no timer and no listener: when to load is the
 * refresh driver's decision.
 */
export class AxisSnapshotLoader {

	/** The last snapshot read from the daemon, kept while the daemon stays usable. */
	private lastDaemon: IAxisSnapshot | undefined;

	/**
	 * `pace` waits between groups of POLL_GROUP projects (real timers by default), so a poll of MAX_POLLED_PROJECTS (about 3P+4
	 * calls) leaves in groups spread over its tick, never as one burst against the daemon's flood guard.
	 */
	constructor(private readonly api: AxisDaemonApi, private readonly pace: (ms: number) => Promise<void> = (ms) => new Promise(resolve => setTimeout(resolve, ms))) { }

	async load(status: AxisDaemonStatus): Promise<IAxisSnapshot> {
		if (!isUsable(status)) {
			this.lastDaemon = undefined;
			return emptySnapshot();
		}
		try {
			this.lastDaemon = await this.fromDaemon();
			return this.lastDaemon;
		} catch (error) {
			const staleError = error instanceof AxisDaemonCallError ? error.code : 'E_INTERNAL';
			// The last good rows stay on screen, marked stale; their approvals do not: a card from an old read must not be
			// answerable (OS-5 review B1), so `approvals` is unknown until a read works again.
			// Nor do the home's sections: each says unavailable until a read works again. The rows stay with their CLI run
			// states and change counts as last read; `staleError` marks them, and the home view says they are not current.
			return this.lastDaemon ? {
				...this.lastDaemon,
				approvals: undefined,
				staleError,
				workers: this.lastDaemon.workers.map(w => ({ projectId: w.projectId, section: UNAVAILABLE })),
				attention: this.lastDaemon.attention.map(a => ({ projectId: a.projectId, section: UNAVAILABLE })),
				composerRuns: UNAVAILABLE,
			} : emptySnapshot(staleError);
		}
	}

	private async fromDaemon(): Promise<IAxisSnapshot> {
		const all = await this.api.listProjects();
		const projects = all.slice(0, MAX_POLLED_PROJECTS);
		const worktrees = new Map<string, readonly IAxisWorktreeInfo[]>();
		for (const [i, project] of projects.entries()) {
			if (i > 0 && i % POLL_GROUP === 0) {
				await this.pace(POLL_PAUSE_MS);
			}
			worktrees.set(project.id, await this.api.listWorktrees(project.id, { includeLocal: true }));
		}
		const ids = [...worktrees.values()].flat().map(w => w.id).filter((id): id is string => id !== undefined);
		const status = new Map((ids.length ? await this.api.statusOf(ids) : []).map(w => [w.id, w]));
		for (const [projectId, list] of worktrees) {
			worktrees.set(projectId, list.map(w => {
				const s = w.id === undefined ? undefined : status.get(w.id);
				return s ? withStatus(w, s) : w;
			}));
		}
		const runs = projects.length ? await this.api.listCliRuns() : [];
		// Approvals unread are unknown (undefined); a cancelled read still ends the load, as in `section`.
		const approvals = await this.api.pendingApprovals().catch((error: unknown) => {
			if (error instanceof AxisDaemonCallError && error.code === 'E_CANCELLED') {
				throw error;
			}
			return undefined;
		});
		const workers: IAxisProjectSection<readonly IAxisWorkerInfo[]>[] = [];
		const attention: IAxisProjectSection<IAxisAttentionInfo>[] = [];
		for (const [i, project] of projects.entries()) {
			if (i > 0 && i % POLL_GROUP === 0) {
				await this.pace(POLL_PAUSE_MS);
			}
			// A project's two reads at once; projects one after another, so a poll never sends more than two at a time.
			const [w, a] = await Promise.all([section(() => this.api.listWorkers(project.id)), section(() => this.api.attentionOf(project.id))]);
			workers.push({ projectId: project.id, section: w });
			attention.push({ projectId: project.id, section: a });
		}
		const composerRuns = projects.length ? await section(() => this.api.listComposerRuns()) : { state: 'ok' as const, value: [] };
		return {
			origin: 'daemon',
			projects,
			entries: buildEntries(projects, worktrees, runs),
			approvals,
			notRegistered: all.length === 0,
			truncatedProjects: all.length > projects.length,
			staleError: undefined,
			workers,
			attention,
			composerRuns,
		};
	}
}
