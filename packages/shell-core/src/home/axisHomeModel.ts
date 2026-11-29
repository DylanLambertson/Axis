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
	/** Approvals waiting across every project, or `unavailable` when the pending list could not be read. */
	readonly pendingApprovals: AxisSection<string>;
	/** Composer runs could not be read: their rows are missing from every workspace, and the home says so once. */
	readonly composerRunsUnavailable: boolean;
	/** The sentence for a part that could not be read. */
	readonly unavailableText: string;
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
	return { runId: run.runId, kind: 'cli', kindText: localize('axis.home.kind.cli', "CLI"), statusText: text(), tone };
}

function composerRun(run: IAxisComposerRun): IAxisHomeRun {
	const kindText = localize('axis.home.kind.composer', "Composer");
	if (run.awaitingApproval) {
		return { runId: run.runId, kind: 'composer', kindText, statusText: localize('axis.home.composer.approval', "Waiting for your approval"), tone: 'wait' };
	}
	const [text, tone] = COMPOSER_STATE[run.state];
	return { runId: run.runId, kind: 'composer', kindText, statusText: text(), tone };
}

function attentionItems(a: { readonly approvalsWaiting: IAxisCount; readonly failedRuns: IAxisCount; readonly quietCliRuns: IAxisCount; readonly driftFlags: IAxisCount; readonly unreadMessages: IAxisCount }): IAxisHomeAttentionItem[] {
	const items: IAxisHomeAttentionItem[] = [];
	const add = (kind: IAxisHomeAttentionItem['kind'], c: IAxisCount, one: string, many: string, tone: AxisHomeTone) => {
		if (c.n > 0) {
			items.push({ kind, text: (c.capped || c.n !== 1 ? many : one).replace('{0}', countText(c)), tone });
		}
	};
	// Each sentence is one message with the count as {0}, so a translation orders and formats it (the brand is {1}).
	const B = BRAND.productName;
	add('approvals', a.approvalsWaiting, localize('axis.home.attention.approval', "{0} approval waiting"), localize('axis.home.attention.approvals', "{0} approvals waiting"), 'wait');
	add('failed', a.failedRuns, localize('axis.home.attention.failed', "{0} failed run"), localize('axis.home.attention.faileds', "{0} failed runs"), 'bad');
	add('quiet', a.quietCliRuns, localize('axis.home.attention.quiet', "{0} quiet CLI run"), localize('axis.home.attention.quiets', "{0} quiet CLI runs"), 'wait');
	add('drift', a.driftFlags, localize('axis.home.attention.drift', "{0} workspace possibly changed outside {1}", undefined, B), localize('axis.home.attention.drifts', "{0} workspaces possibly changed outside {1}", undefined, B), 'warn');
	add('messages', a.unreadMessages, localize('axis.home.attention.message', "{0} unread message"), localize('axis.home.attention.messages', "{0} unread messages"), 'idle');
	return items;
}

function changesText(dirty: { readonly staged: number; readonly unstaged: number; readonly untracked: number } | undefined): string | undefined {
	if (dirty === undefined) {
		return undefined;
	}
	const changed = dirty.staged + dirty.unstaged;
	if (changed === 0 && dirty.untracked === 0) {
		return localize('axis.home.changes.none', "No changes");
	}
	const files = changed === 1 ? localize('axis.home.changes.one', "{0} changed file", changed) : localize('axis.home.changes.many', "{0} changed files", changed);
	const untracked = localize('axis.home.changes.untracked', "{0} untracked", dirty.untracked);
	if (changed > 0 && dirty.untracked > 0) {
		return localize('axis.home.changes.both', "{0}, {1}", files, untracked);
	}
	return changed > 0 ? files : untracked;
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
			value: waiting.length === 0 ? localize('axis.home.approvals.none', "No approvals waiting") : waiting.length === 1 ? localize('axis.home.attention.approval', "{0} approval waiting", 1) : localize('axis.home.attention.approvals', "{0} approvals waiting", waiting.length),
		},
		composerRunsUnavailable: snapshot.composerRuns.state === 'unavailable',
		unavailableText: localize('axis.home.unavailable', "This could not be read from the service."),
	};
}
