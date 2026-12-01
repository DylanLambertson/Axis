// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Ported from the legacy overlay (services/workspaces/common/axisWorkspaceData.ts) by OS-5.

/*
 * Renderer copies of the daemon contract shapes (packages/protocol/src/{projects,worktrees,cliRuns}.ts: `axis.projects/1`
 * ProjectInfo, `axis.worktrees/1` WorktreeInfo, `axis.cli-runs/1` CliRun), field for field, as the legacy overlay kept
 * them. Replacing them with the `@axis/protocol` types is a later step; the shapes are what the daemon's replies carry.
 */

/** `axis.projects/1` ProjectInfo. */
export interface IAxisProjectInfo {
	readonly id: string;
	readonly name: string;
	readonly trusted: boolean;
}

export type AxisWorkspaceState = 'READY' | 'FINALISED' | 'REMOVING' | 'CLEANED';

/**
 * The closed text a client shows for a workspace's state. `REMOVING` is a removal that stopped: the user runs it again
 * (a fresh confirmation and a NEW idempotency key) to continue it.
 */
export const WORKSPACE_STATE_TEXT: Readonly<Record<AxisWorkspaceState, string>> = Object.freeze({
	READY: 'Ready',
	FINALISED: 'Finalised',
	REMOVING: 'Removal in progress. Run it again to continue.',
	CLEANED: 'Removed',
});

/** `axis.worktrees/1` WorktreeInfo. */
export interface IAxisWorktreeInfo {
	/** Journal id; absent for worktrees Axis did not create. */
	readonly id?: string;
	/** `local`: the repository's own checkout (DC-7), only in a list that asked for it; it has no id and no counts. */
	readonly origin: 'axis' | 'external' | 'local';
	readonly projectId: string;
	readonly state?: AxisWorkspaceState;
	readonly branch: string | null;
	readonly baseRef?: string;
	/** Recorded at creation and never rewritten. */
	readonly baseSha?: string;
	readonly head: string | null;
	/** Absolute path, for display and opening only. Never sent back to the daemon. */
	readonly path: string;
	readonly locked: boolean;
	readonly present: boolean;
	readonly dirty?: { readonly staged: number; readonly unstaged: number; readonly untracked: number };
	readonly ahead?: number;
	readonly behind?: number;
}

export type AxisRunState = 'QUEUED' | 'RUNNING' | 'REVIEWING' | 'BLOCKED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
export type AxisRunStatus = 'starting' | 'running' | 'quiet' | 'finished' | 'failed' | 'killed' | 'interrupted' | 'stopping';
export type AxisSnapshotAfter = 'pending' | 'ok' | 'drift' | 'unknown';

/** `axis.cli-runs/1` CliRun. */
export interface IAxisCliRun {
	readonly runId: string;
	readonly workspaceId: string;
	readonly agentId: string | null;
	readonly state: AxisRunState;
	readonly status: AxisRunStatus;
	readonly reason: string | null;
	readonly exitCode: number | null;
	readonly createdAt: string;
	readonly startedAt: string | null;
	readonly endedAt: string | null;
	readonly live: boolean;
	readonly lastOutputAt: number | null;
	readonly outputChars: number;
	readonly droppedChars: number;
	readonly snapshotAfter: AxisSnapshotAfter;
}

/** Where run data came from, shown to the user so sample data is never mistaken for real state. */
export type AxisDataProvenance = 'daemon' | 'sample';

/** Journal-id pattern of the contracts: `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`. */
export const AXIS_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** A worker of a project (`axis.agents/1.list`), display data only: its launch is kept as its kind. */
export interface IAxisWorkerInfo {
	readonly id: string;
	readonly projectId: string;
	/** Cleaned for display. */
	readonly name: string;
	readonly kind: 'composer' | 'cli';
	readonly homeWorkspaceId: string;
	readonly groupId: string | null;
	readonly archived: boolean;
}

export type AxisComposerMode = 'ask' | 'edit' | 'agent';

/** A composer run (`axis.runs/1.list`), display data only. */
export interface IAxisComposerRun {
	readonly runId: string;
	readonly workspaceId: string;
	readonly mode: AxisComposerMode | null;
	readonly state: AxisRunState;
	readonly reason: string | null;
	readonly createdAt: string;
	readonly startedAt: string | null;
	readonly endedAt: string | null;
	readonly live: boolean;
	readonly awaitingApproval: boolean;
}

/** A saturating count: `capped` means "at least `n`", shown as "999+". */
export interface IAxisCount {
	readonly n: number;
	readonly capped: boolean;
}

/** What needs the user in one project (`axis.attention/1.summary`). */
export interface IAxisAttentionInfo {
	readonly projectId: string;
	readonly approvalsWaiting: IAxisCount;
	readonly failedRuns: IAxisCount;
	readonly quietCliRuns: IAxisCount;
	readonly driftFlags: IAxisCount;
	readonly unreadMessages: IAxisCount;
}
