// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The home's view model (OS-8 home v0): what the home shows, computed from one snapshot, with every sentence and count
// text made here so the components only lay it out. Daemon data reaches it only through the shell's readers (names and
// branches already cleaned for display, everything else closed); nothing here passes daemon text on unread. A part whose
// read failed is `unavailable` and says so: the home never shows a partial snapshot as complete.

import { BRAND } from '@axis/ui';
import { localize } from '../base/nls.js';
import { ATTENTION_CAP } from '../daemon/axisDaemonReplies.js';
import { type AxisSection, type IAxisSnapshot } from '../workspaces/axisSnapshotLoader.js';
import { type AxisRunState, type AxisRunStatus, type IAxisCliRun, type IAxisComposerRun, type IAxisCount } from '../workspaces/axisWorkspaceData.js';

/** How a status reads at a glance; the frame's glyphs map one to one (`axis-g--<tone>`). */
export type AxisHomeTone = 'run' | 'wait' | 'warn' | 'bad' | 'ok' | 'quiet' | 'idle';

export interface IAxisHomeRun {
	/** `<kind>:<runId>`: run ids are unique within a kind, not across CLI and composer runs. */
	readonly key: string;
	readonly runId: string;
	readonly kind: 'cli' | 'composer';
	readonly kindText: string;
	readonly statusText: string;
	readonly tone: AxisHomeTone;
}

export interface IAxisHomeWorkspace {
	readonly key: string;
	readonly label: string;
	readonly isLocalCheckout: boolean;
	readonly branchText: string;
	/** Uncommitted changes, or undefined when the daemon did not count them. */
	readonly changesText: string | undefined;
	/** Commits ahead of and behind the base, or undefined when not counted. */
	readonly syncText: string | undefined;
	readonly runs: readonly IAxisHomeRun[];
}

export interface IAxisHomeWorker {
	readonly id: string;
	readonly name: string;
	readonly kindText: string;
	readonly archived: boolean;
}

export interface IAxisHomeAttentionItem {
	readonly kind: 'approvals' | 'failed' | 'quiet' | 'drift' | 'messages';
	readonly text: string;
	readonly tone: AxisHomeTone;
}

export interface IAxisHomeProject {
	readonly id: string;
	readonly name: string;
	readonly trusted: boolean;
	readonly trustText: string;
	readonly workspaces: readonly IAxisHomeWorkspace[];
	/** Every count of the project that is not zero; `unavailable` when its summary could not be read. */
	readonly attention: AxisSection<readonly IAxisHomeAttentionItem[]>;
	readonly workers: AxisSection<readonly IAxisHomeWorker[]>;
}

export interface IAxisHomeView {
	readonly projects: readonly IAxisHomeProject[];
	/** The last read failed: the rows (CLI run states, change counts) are the last good ones, not current. */
	readonly stale: boolean;
	/** More projects exist than the home reads (the poll's limit); the home must say so. */
	readonly truncatedProjects: boolean;
	/** The sentences for those two. */
	readonly staleText: string;
	readonly truncatedText: string;
	/** Approvals waiting across every project, or `unavailable` when the pending list could not be read. */
	readonly pendingApprovals: AxisSection<string>;
	/** Composer runs could not be read: their rows are missing from every workspace, and the home says so once. */
	readonly composerRunsUnavailable: boolean;
	/** The sentence for each part that could not be read, naming the part. */
	readonly unavailableText: IAxisHomeUnavailableText;
}

export interface IAxisHomeUnavailableText {
	readonly approvals: string;
	readonly composerRuns: string;
	readonly attention: string;
	readonly workers: string;
}

/** A count as shown: "999+" when capped (at least the cap), the number otherwise. */
export function countText(count: IAxisCount): string {
	return count.capped ? `${ATTENTION_CAP}+` : String(count.n);
}

const CLI_STATUS: Readonly<Record<AxisRunStatus, readonly [() => string, AxisHomeTone]>> = {
	starting: [() => localize('axis.home.cli.starting', "Starting"), 'run'],
	running: [() => localize('axis.home.cli.running', "Running"), 'run'],
	quiet: [() => localize('axis.home.cli.quiet', "Quiet: may be waiting for input"), 'wait'],
	stopping: [() => localize('axis.home.cli.stopping', "Stopping"), 'run'],
	finished: [() => localize('axis.home.cli.finished', "Finished"), 'ok'],
	failed: [() => localize('axis.home.cli.failed', "Failed"), 'bad'],
	killed: [() => localize('axis.home.cli.killed', "Stopped"), 'idle'],
	interrupted: [() => localize('axis.home.cli.interrupted', "Interrupted"), 'bad'],
};

const COMPOSER_STATE: Readonly<Record<AxisRunState, readonly [() => string, AxisHomeTone]>> = {
	QUEUED: [() => localize('axis.home.composer.queued', "Queued"), 'idle'],
	RUNNING: [() => localize('axis.home.composer.running', "Running"), 'run'],
	REVIEWING: [() => localize('axis.home.composer.reviewing', "Ready for review"), 'wait'],
	BLOCKED: [() => localize('axis.home.composer.blocked', "Blocked"), 'bad'],
	COMPLETED: [() => localize('axis.home.composer.completed', "Finished"), 'ok'],
	FAILED: [() => localize('axis.home.composer.failed', "Failed"), 'bad'],
	CANCELLED: [() => localize('axis.home.composer.cancelled', "Stopped"), 'idle'],
};

function cliRun(run: IAxisCliRun): IAxisHomeRun {
	const [text, tone] = CLI_STATUS[run.status];
	return { key: `cli:${run.runId}`, runId: run.runId, kind: 'cli', kindText: localize('axis.home.kind.cli', "CLI"), statusText: text(), tone };
}

function composerRun(run: IAxisComposerRun): IAxisHomeRun {
	const kindText = localize('axis.home.kind.composer', "Composer");
	if (run.awaitingApproval) {
		return { key: `composer:${run.runId}`, runId: run.runId, kind: 'composer', kindText, statusText: localize('axis.home.composer.approval', "Waiting for your approval"), tone: 'wait' };
	}
	const [text, tone] = COMPOSER_STATE[run.state];
	return { key: `composer:${run.runId}`, runId: run.runId, kind: 'composer', kindText, statusText: text(), tone };
}

function attentionItems(a: { readonly approvalsWaiting: IAxisCount; readonly failedRuns: IAxisCount; readonly quietCliRuns: IAxisCount; readonly driftFlags: IAxisCount; readonly unreadMessages: IAxisCount }): IAxisHomeAttentionItem[] {
	const items: IAxisHomeAttentionItem[] = [];
	// Each sentence is one message with the count as {0}, so a translation orders and formats it (the brand is {1}).
	const add = (kind: IAxisHomeAttentionItem['kind'], c: IAxisCount, one: (n: string) => string, many: (n: string) => string, tone: AxisHomeTone) => {
		if (c.n > 0) {
			items.push({ kind, text: (c.capped || c.n !== 1 ? many : one)(countText(c)), tone });
		}
	};
	const B = BRAND.productName;
	add('approvals', a.approvalsWaiting, n => localize('axis.home.attention.approval', "{0} approval waiting", n), n => localize('axis.home.attention.approvals', "{0} approvals waiting", n), 'wait');
	add('failed', a.failedRuns, n => localize('axis.home.attention.failed', "{0} failed run", n), n => localize('axis.home.attention.faileds', "{0} failed runs", n), 'bad');
	add('quiet', a.quietCliRuns, n => localize('axis.home.attention.quiet', "{0} quiet CLI run", n), n => localize('axis.home.attention.quiets', "{0} quiet CLI runs", n), 'wait');
	add('drift', a.driftFlags, n => localize('axis.home.attention.drift', "{0} workspace possibly changed outside {1}", n, B), n => localize('axis.home.attention.drifts', "{0} workspaces possibly changed outside {1}", n, B), 'warn');
	add('messages', a.unreadMessages, n => localize('axis.home.attention.message', "{0} unread message", n), n => localize('axis.home.attention.messages', "{0} unread messages", n), 'idle');
	return items;
}

function changesText(dirty: { readonly staged: number; readonly unstaged: number; readonly untracked: number } | undefined): string | undefined {
	if (dirty === undefined) {
		return undefined;
	}
	if (dirty.staged === 0 && dirty.unstaged === 0 && dirty.untracked === 0) {
		return localize('axis.home.changes.none', "No changes");
	}
	// The daemon counts staged and unstaged changes apart (a file both staged and modified is in both), so they are shown apart.
	const parts: string[] = [];
	if (dirty.staged > 0) {
		parts.push(localize('axis.home.changes.staged', "{0} staged", dirty.staged));
	}
	if (dirty.unstaged > 0) {
		parts.push(localize('axis.home.changes.modified', "{0} modified", dirty.unstaged));
	}
	if (dirty.untracked > 0) {
		parts.push(localize('axis.home.changes.untracked', "{0} untracked", dirty.untracked));
	}
	return parts.join(localize('axis.home.changes.separator', ", "));
}

function syncText(ahead: number | undefined, behind: number | undefined): string | undefined {
	if (ahead === undefined || behind === undefined) {
		return undefined;
	}
	return localize('axis.home.sync', "{0} ahead, {1} behind", ahead, behind);
}

/** The home for one snapshot. */
export function homeViewOf(snapshot: IAxisSnapshot): IAxisHomeView {
	const composer = snapshot.composerRuns.state === 'ok' ? snapshot.composerRuns.value : [];
	const projects = snapshot.projects.map((project): IAxisHomeProject => {
		// The repository's own checkout first, then the workspaces in the snapshot's order (those that need the user first).
		const own = snapshot.entries.filter(e => e.project.id === project.id);
		const workspaces = [...own.filter(e => e.isLocalCheckout), ...own.filter(e => !e.isLocalCheckout)].map((entry): IAxisHomeWorkspace => ({
			key: entry.key,
			label: entry.isLocalCheckout ? localize('axis.home.localCheckout', "Local checkout") : entry.label,
			isLocalCheckout: entry.isLocalCheckout,
			branchText: entry.worktree.branch ?? localize('axis.home.detached', "Detached HEAD"),
			changesText: changesText(entry.worktree.dirty),
			syncText: syncText(entry.worktree.ahead, entry.worktree.behind),
			runs: [...entry.runs.map(cliRun), ...composer.filter(r => r.workspaceId === entry.key).map(composerRun)],
		}));
		const summary = snapshot.attention.find(a => a.projectId === project.id)?.section;
		const workers = snapshot.workers.find(w => w.projectId === project.id)?.section;
		return {
			id: project.id,
			name: project.name,
			trusted: project.trusted,
			trustText: project.trusted ? localize('axis.home.trusted', "Trusted to run") : localize('axis.home.untrusted', "Untrusted: read only"),
			workspaces,
			attention: summary === undefined || summary.state === 'unavailable' ? { state: 'unavailable' } : { state: 'ok', value: attentionItems(summary.value) },
			workers: workers === undefined || workers.state === 'unavailable' ? { state: 'unavailable' } : {
				state: 'ok',
				value: workers.value.map(w => ({
					id: w.id,
					name: w.name,
					kindText: w.kind === 'cli' ? localize('axis.home.kind.cli', "CLI") : localize('axis.home.kind.composer', "Composer"),
					archived: w.archived,
				})),
			},
		};
	});
	const waiting = snapshot.approvals;
	return {
		projects,
		pendingApprovals: waiting === undefined ? { state: 'unavailable' } : {
			state: 'ok',
			// Capped like the attention counts: a list longer than the cap reads "999+".
			value: waiting.length === 0 ? localize('axis.home.approvals.none', "No approvals waiting") : waiting.length === 1 ? localize('axis.home.attention.approval', "{0} approval waiting", 1) : localize('axis.home.attention.approvals', "{0} approvals waiting", countText({ n: Math.min(waiting.length, ATTENTION_CAP), capped: waiting.length > ATTENTION_CAP })),
		},
		stale: snapshot.staleError !== undefined,
		truncatedProjects: snapshot.truncatedProjects,
		staleText: localize('axis.home.stale', "The service did not answer the last read: what is shown may be out of date."),
		truncatedText: localize('axis.home.truncated', "Only the first projects are shown; more are registered."),
		composerRunsUnavailable: snapshot.composerRuns.state === 'unavailable',
		unavailableText: {
			approvals: localize('axis.home.unavailable.approvals', "Approvals waiting could not be read from the service."),
			composerRuns: localize('axis.home.unavailable.composerRuns', "Composer runs could not be read from the service: the workspaces below show their CLI runs only."),
			attention: localize('axis.home.unavailable.attention', "What needs you in this project could not be read from the service."),
			workers: localize('axis.home.unavailable.workers', "This project's workers could not be read from the service."),
		},
	};
}
