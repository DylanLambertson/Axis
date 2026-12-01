// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Ported from the legacy overlay (services/daemon/common/axisDaemonReplies.ts) by OS-5.

import { AXIS_ID_PATTERN, type AxisComposerMode, type AxisRunState, type IAxisAttentionInfo, type IAxisCliRun, type IAxisComposerRun, type IAxisCount, type IAxisProjectInfo, type IAxisWorkerInfo, type IAxisWorktreeInfo } from '../workspaces/axisWorkspaceData.js';
import { cleanDisplayText } from '../workspaces/displayText.js';
import { type IAxisApprovalCard, type IAxisApprovalResolveReply } from '../approvals/axisApprovals.js';
import { AxisDaemonCallError } from './axisDaemonClient.js';

/*
 * Validators for daemon replies (docs/design/axis-shell-a2.md, "Data flow"):
 * the renderer copies of the strict schemas in packages/protocol/src/
 * {projects,worktrees,cliRuns,approvals}.ts. A reply that is not exactly the
 * contract shape is dropped whole (`invalid_reply`); a value is never echoed.
 */

export const MAX_PROJECTS = 1000;
export const MAX_WORKTREES = 1000;
export const MAX_STATUS_IDS = 100;
export const MAX_CLI_RUNS = 500;
export const MAX_PENDING_CHALLENGES = 1024;

const MAX_PATH = 4096;
const MAX_REF = 256;
const MAX_NAME = 80;
const SHA = /^[0-9a-f]{40,64}$/;
const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/;
const TIMESTAMP_MAX = 64;
const RUN_STATES = ['QUEUED', 'RUNNING', 'REVIEWING', 'BLOCKED', 'COMPLETED', 'FAILED', 'CANCELLED'];
const RUN_STATUSES = ['starting', 'running', 'quiet', 'finished', 'failed', 'killed', 'interrupted', 'stopping'];
const SNAPSHOTS = ['pending', 'ok', 'drift', 'unknown'];
const WORKSPACE_STATES = ['READY', 'FINALISED', 'REMOVING', 'CLEANED'];
/** Control, format (bidi, zero-width) and line-separator characters, NUL included. */
const UNSAFE_PATH_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
/** POSIX absolute, a drive path, or a UNC path. */
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/]|\\\\)/;
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

function invalid(): never {
	throw new AxisDaemonCallError('invalid_reply');
}

type Record_ = Readonly<Record<string, unknown>>;

/** A plain object whose own keys are all in `allowed` and include every key of `required`. */
function record(value: unknown, allowed: readonly string[], required: readonly string[]): Record_ {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return invalid();
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		return invalid();
	}
	const keys = Object.keys(value);
	if (keys.some(key => !allowed.includes(key)) || required.some(key => !keys.includes(key))) {
		return invalid();
	}
	return value as Record_;
}

function array(value: unknown, max: number): readonly unknown[] {
	return Array.isArray(value) && value.length <= max ? value : invalid();
}

function id(value: unknown): string {
	return typeof value === 'string' && AXIS_ID_PATTERN.test(value) ? value : invalid();
}

function text(value: unknown, max: number): string {
	return typeof value === 'string' && value.length <= max ? value : invalid();
}

/** A worktree path: used as a terminal cwd and a file tree root, so it must be absolute and free of control characters. */
function absolutePath(value: unknown): string {
	const path = text(value, MAX_PATH);
	return ABSOLUTE_PATH.test(path) && !UNSAFE_PATH_CHARS.test(path) ? path : invalid();
}

function bool(value: unknown): boolean {
	return typeof value === 'boolean' ? value : invalid();
}

function count(value: unknown): number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
}

function oneOf<T extends string>(value: unknown, set: readonly T[]): T {
	return typeof value === 'string' && (set as readonly string[]).includes(value) ? value as T : invalid();
}

function nullable<T>(value: unknown, read: (v: unknown) => T): T | null {
	return value === null ? null : read(value);
}

function noDuplicates(ids: readonly string[]): void {
	if (new Set(ids).size !== ids.length) {
		invalid();
	}
}

/** `axis.projects/1.list` reply. */
export function readProjects(reply: unknown): IAxisProjectInfo[] {
	const projects = array(record(reply, ['projects'], ['projects']).projects, MAX_PROJECTS).map(item => {
		const p = record(item, ['id', 'name', 'trusted'], ['id', 'name', 'trusted']);
		return { id: id(p.id), name: cleanDisplayText(text(p.name, MAX_NAME), MAX_NAME), trusted: bool(p.trusted) };
	});
	noDuplicates(projects.map(p => p.id));
	return projects;
}

function readWorktree(item: unknown): IAxisWorktreeInfo {
	const w = record(item,
		['id', 'origin', 'projectId', 'state', 'branch', 'baseRef', 'baseSha', 'head', 'path', 'locked', 'present', 'dirty', 'ahead', 'behind'],
		['origin', 'projectId', 'branch', 'head', 'path', 'locked', 'present']);
	const origin = oneOf(w.origin, ['axis', 'external', 'local'] as const);
	// The local checkout (DC-7) carries no workspace fields and is never locked.
	if (origin === 'local' && (['id', 'state', 'baseRef', 'baseSha', 'dirty', 'ahead', 'behind'].some(k => w[k] !== undefined) || w.locked !== false)) {
		invalid();
	}
	const dirty = w.dirty === undefined ? undefined : record(w.dirty, ['staged', 'unstaged', 'untracked'], ['staged', 'unstaged', 'untracked']);
	return {
		...(w.id !== undefined && { id: id(w.id) }),
		origin,
		projectId: id(w.projectId),
		...(w.state !== undefined && { state: oneOf(w.state, WORKSPACE_STATES as ('READY' | 'FINALISED' | 'REMOVING' | 'CLEANED')[]) }),
		branch: nullable(w.branch, v => cleanDisplayText(text(v, MAX_REF), MAX_REF)),
		...(w.baseRef !== undefined && { baseRef: cleanDisplayText(text(w.baseRef, MAX_REF), MAX_REF) }),
		...(w.baseSha !== undefined && { baseSha: typeof w.baseSha === 'string' && SHA.test(w.baseSha) ? w.baseSha : invalid() }),
		head: nullable(w.head, v => typeof v === 'string' && SHA.test(v) ? v : invalid()),
		path: absolutePath(w.path),
		locked: bool(w.locked),
		present: bool(w.present),
		...(dirty && { dirty: { staged: count(dirty.staged), unstaged: count(dirty.unstaged), untracked: count(dirty.untracked) } }),
		...(w.ahead !== undefined && { ahead: count(w.ahead) }),
		...(w.behind !== undefined && { behind: count(w.behind) }),
	};
}

/**
 * `axis.worktrees/1.list` reply (at most `max` worktrees, 1000 by default) and `status` reply (`max` = 100). A "local" row
 * (DC-7) is read only with `local` (a list that asked for it) and only first; anywhere else the whole reply is refused.
 */
export function readWorktrees(reply: unknown, max: number = MAX_WORKTREES, options: { readonly local?: boolean } = {}): IAxisWorktreeInfo[] {
	const worktrees = array(record(reply, ['worktrees'], ['worktrees']).worktrees, max).map(readWorktree);
	if (worktrees.some((w, i) => w.origin === 'local' && (options.local !== true || i !== 0))) {
		invalid();
	}
	// One workspace key per row: the journal id, else the path (ids and paths of id-less rows are told apart by prefix).
	noDuplicates(worktrees.map(w => w.id !== undefined ? `id:${w.id}` : `path:${w.path}`));
	return worktrees;
}

function readRun(item: unknown): IAxisCliRun {
	const r = record(item,
		['runId', 'workspaceId', 'agentId', 'state', 'status', 'reason', 'exitCode', 'createdAt', 'startedAt', 'endedAt', 'live', 'lastOutputAt', 'outputChars', 'droppedChars', 'snapshotAfter'],
		['runId', 'workspaceId', 'agentId', 'state', 'status', 'reason', 'exitCode', 'createdAt', 'startedAt', 'endedAt', 'live', 'lastOutputAt', 'outputChars', 'droppedChars', 'snapshotAfter']);
	const state = oneOf(r.state, RUN_STATES as IAxisCliRun['state'][]);
	const startedAt = nullable(r.startedAt, v => text(v, TIMESTAMP_MAX));
	const endedAt = nullable(r.endedAt, v => text(v, TIMESTAMP_MAX));
	if ((endedAt !== null) !== TERMINAL.has(state) || (startedAt === null && state !== 'QUEUED' && state !== 'CANCELLED')) {
		invalid();
	}
	return {
		runId: id(r.runId),
		workspaceId: id(r.workspaceId),
		agentId: nullable(r.agentId, v => typeof v === 'string' && AGENT_ID.test(v) ? v : invalid()),
		state,
		status: oneOf(r.status, RUN_STATUSES as IAxisCliRun['status'][]),
		reason: nullable(r.reason, v => typeof v === 'string' && REASON.test(v) ? v : invalid()),
		exitCode: nullable(r.exitCode, v => typeof v === 'number' && Number.isInteger(v) && v >= -255 && v <= 255 ? v : invalid()),
		createdAt: text(r.createdAt, TIMESTAMP_MAX),
		startedAt,
		endedAt,
		live: bool(r.live),
		lastOutputAt: nullable(r.lastOutputAt, count),
		outputChars: count(r.outputChars),
		droppedChars: count(r.droppedChars),
		snapshotAfter: oneOf(r.snapshotAfter, SNAPSHOTS as IAxisCliRun['snapshotAfter'][]),
	};
}

/** `axis.cli-runs/1.list` reply. */
export function readCliRuns(reply: unknown): IAxisCliRun[] {
	const runs = array(record(reply, ['runs'], ['runs']).runs, MAX_CLI_RUNS).map(readRun);
	noDuplicates(runs.map(run => run.runId));
	return runs;
}

const CHALLENGE_ID = /^[A-Za-z0-9_-]{22,64}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const CONTRACT_NAME = /^[a-z][a-z0-9.-]{0,63}$/;
const METHOD_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
/** The longest `targetSummary` a listing carries (`MAX_LISTED_SUMMARY` in `@axis/protocol`). */
export const MAX_LISTED_SUMMARY = 192;
/** The largest epoch value a `Date` can show. */
const MAX_DATE_MS = 8.64e15;

function match(value: unknown, pattern: RegExp): string {
	return typeof value === 'string' && pattern.test(value) ? value : invalid();
}

/** `axis.approvals/1.pending` reply: the exact listed-challenge shape, the summary cleaned for display. */
export function readPendingChallenges(reply: unknown): IAxisApprovalCard[] {
	const keys = ['challengeId', 'digest', 'contract', 'method', 'tier', 'targetSummary', 'nativeConfirmationRequired', 'expiresAt'];
	const cards = array(record(reply, ['challenges'], ['challenges']).challenges, MAX_PENDING_CHALLENGES).map(item => {
		const c = record(item, keys, keys);
		const tier = count(c.tier);
		if (tier > 5 || typeof c.expiresAt !== 'number' || !Number.isSafeInteger(c.expiresAt) || c.expiresAt <= 0 || c.expiresAt > MAX_DATE_MS) {
			return invalid();
		}
		return {
			challengeId: match(c.challengeId, CHALLENGE_ID),
			digest: match(c.digest, DIGEST),
			contract: match(c.contract, CONTRACT_NAME),
			method: match(c.method, METHOD_NAME),
			tier,
			targetSummary: cleanDisplayText(text(c.targetSummary, MAX_LISTED_SUMMARY), MAX_LISTED_SUMMARY),
			nativeConfirmationRequired: bool(c.nativeConfirmationRequired),
			expiresAt: c.expiresAt,
		};
	});
	noDuplicates(cards.map(c => c.challengeId));
	return cards;
}

/** `axis.approvals/1.resolve` reply. */
export function readResolveReply(reply: unknown): IAxisApprovalResolveReply {
	const r = record(reply, ['challengeId', 'state', 'nativeRequired'], ['challengeId', 'state', 'nativeRequired']);
	return {
		challengeId: match(r.challengeId, CHALLENGE_ID),
		state: oneOf(r.state, ['approved', 'denied', 'expired'] as const),
		nativeRequired: bool(r.nativeRequired),
	};
}

/** The renderer copies of `@axis/protocol`'s bounds (pinned equal by test/daemon/axisHomeReplies.test.ts). */
export const MAX_WORKERS = 500;
export const MAX_WORKER_NAME = 64;
export const MAX_COMPOSER_RUNS = 200;
export const ATTENTION_CAP = 999;
const MAX_ATTENTION_AGENTS = 64;
const LAUNCH_KINDS = ['composer', 'cli'] as const;
const COMPOSER_MODES: readonly AxisComposerMode[] = ['ask', 'edit', 'agent'];
/** An ISO 8601 UTC time exactly as the daemon writes it (`toISOString()`); anything else is refused, never shown. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CLI_ENTRY = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MODEL_ID = /^[\x21-\x7e]{1,256}$/;
const CONNECTION_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,63}$/;
/** The space separators a worker name refuses (the protocol's `AGENT_NAME_SPACES`), on top of edge whitespace. */
const NAME_SPACES = /[\u{a0}\u{2000}-\u{200a}\u{202f}\u{205f}]/u;


/** A time of the protocol's `timestampSchema`: the exact pattern, and a real date (`2026-99-99...` is refused). */
export function readIsoTime(value: unknown): string {
	const t = match(value, ISO_TIME);
	return !Number.isNaN(Date.parse(t)) && new Date(t).toISOString() === t ? t : invalid();
}

/** A worker's launch: exactly the composer or the CLI shape of the protocol. Only its kind is kept. */
export function readLaunchKind(value: unknown): 'composer' | 'cli' {
	const kind = oneOf(record(value, ['kind', 'connection', 'modelId', 'mode', 'entryId'], ['kind']).kind, LAUNCH_KINDS);
	if (kind === 'composer') {
		const c = record(value, ['kind', 'connection', 'modelId', 'mode'], ['kind', 'connection', 'modelId', 'mode']);
		match(c.connection, CONNECTION_NAME);
		match(c.modelId, MODEL_ID);
		oneOf(c.mode, COMPOSER_MODES);
	} else {
		match(record(value, ['kind', 'entryId'], ['kind', 'entryId']).entryId, CLI_ENTRY);
	}
	return kind;
}

/**
 * `axis.agents/1.list` reply for `projectId`: the workers of that project only (a row of another project refuses the
 * whole reply), each launch kept as its kind, the name cleaned for display.
 */
export function readWorkers(reply: unknown, projectId: string): IAxisWorkerInfo[] {
	const keys = ['id', 'projectId', 'name', 'launch', 'homeWorkspaceId', 'groupId', 'archived', 'createdAt', 'updatedAt'];
	const workers = array(record(reply, ['agents'], ['agents']).agents, MAX_WORKERS).map(item => {
		const a = record(item, keys, keys);
		readIsoTime(a.createdAt);
		readIsoTime(a.updatedAt);
		// A name as the protocol accepts it: 1 to 64 characters, no edge whitespace, no invisible spaces; then cleaned.
		const name = text(a.name, MAX_WORKER_NAME);
		if (name.length === 0 || name !== name.trim() || NAME_SPACES.test(name)) {
			invalid();
		}
		if (id(a.projectId) !== projectId) {
			invalid();
		}
		return {
			id: id(a.id),
			projectId: id(a.projectId),
			name: cleanDisplayText(name, MAX_WORKER_NAME),
			kind: readLaunchKind(a.launch),
			homeWorkspaceId: id(a.homeWorkspaceId),
			groupId: nullable(a.groupId, id),
			archived: bool(a.archived),
		};
	});
	noDuplicates(workers.map(w => w.id));
	return workers;
}

/** `axis.runs/1.list` reply: composer runs, display data only (no provider, model or usage), times as ISO strings. */
export function readComposerRuns(reply: unknown): IAxisComposerRun[] {
	const keys = ['runId', 'workspaceId', 'mode', 'providerId', 'modelId', 'state', 'reason', 'createdAt', 'startedAt', 'endedAt', 'live', 'awaitingApproval', 'usage'];
	const runs = array(record(reply, ['runs'], ['runs']).runs, MAX_COMPOSER_RUNS).map(item => {
		const r = record(item, keys, keys);
		const state = oneOf(r.state, RUN_STATES as AxisRunState[]);
		const startedAt = nullable(r.startedAt, readIsoTime);
		const endedAt = nullable(r.endedAt, readIsoTime);
		const live = bool(r.live);
		const awaitingApproval = bool(r.awaitingApproval);
		// Read whole and checked, though the home does not show them: a reply that is not exactly the contract shape is dropped.
		nullable(r.providerId, v => match(v, PROVIDER_ID));
		nullable(r.modelId, v => match(v, MODEL_ID));
		if (r.usage !== null) {
			const u = record(r.usage, ['inputTokens', 'outputTokens', 'requests'], ['inputTokens', 'outputTokens', 'requests']);
			count(u.inputTokens);
			count(u.outputTokens);
			count(u.requests);
		}
		if ((endedAt !== null) !== TERMINAL.has(state) || (startedAt === null && state !== 'QUEUED' && state !== 'CANCELLED') || (awaitingApproval && !live)) {
			invalid();
		}
		return {
			runId: id(r.runId),
			workspaceId: id(r.workspaceId),
			mode: nullable(r.mode, v => oneOf(v, COMPOSER_MODES)),
			state,
			reason: nullable(r.reason, v => typeof v === 'string' && REASON.test(v) ? v : invalid()),
			createdAt: readIsoTime(r.createdAt),
			startedAt,
			endedAt,
			live,
			awaitingApproval,
		};
	});
	noDuplicates(runs.map(r => r.runId));
	return runs;
}

/** One saturating count of an attention summary: at most the cap, and `capped` only at the cap. */
export function readCount(value: unknown): IAxisCount {
	const c = record(value, ['n', 'capped'], ['n', 'capped']);
	const n = count(c.n);
	const capped = bool(c.capped);
	if (n > ATTENTION_CAP || (capped && n !== ATTENTION_CAP)) {
		invalid();
	}
	return { n, capped };
}

/** `axis.attention/1.summary` reply for `projectId`: a summary of another project refuses the reply. */
export function readAttention(reply: unknown, projectId: string): IAxisAttentionInfo {
	const keys = ['projectId', 'approvalsWaiting', 'failedRuns', 'quietCliRuns', 'driftFlags', 'unreadMessages'];
	const r = record(reply, keys, keys);
	if (id(r.projectId) !== projectId) {
		invalid();
	}
	const waiting = record(r.approvalsWaiting, ['total', 'byAgent', 'more'], ['total', 'byAgent', 'more']);
	// Only the total is shown; the per-agent rows are still read whole, so a contradictory summary is refused.
	const total = readCount(waiting.total);
	const byAgent = array(waiting.byAgent, MAX_ATTENTION_AGENTS).map(item => {
		const e = record(item, ['agentId', 'n'], ['agentId', 'n']);
		const n = count(e.n);
		if (n < 1 || n > ATTENTION_CAP) {
			invalid();
		}
		return { agentId: nullable(e.agentId, id), n };
	});
	const more = bool(waiting.more);
	const listed = byAgent.reduce((t, e) => t + e.n, 0);
	if (new Set(byAgent.map(e => e.agentId)).size !== byAgent.length || (more && byAgent.length !== MAX_ATTENTION_AGENTS) || !(total.capped || (more ? listed < total.n : listed === total.n))) {
		invalid();
	}
	return {
		projectId: id(r.projectId),
		approvalsWaiting: total,
		failedRuns: readCount(r.failedRuns),
		quietCliRuns: readCount(r.quietCliRuns),
		driftFlags: readCount(r.driftFlags),
		unreadMessages: readCount(r.unreadMessages),
	};
}
