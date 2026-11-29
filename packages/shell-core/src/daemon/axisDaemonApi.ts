// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Ported from the legacy overlay (services/daemon/common/axisDaemonApi.ts) by OS-5.

import { CancellationToken } from '../base/cancellation.js';
import { type AxisApprovalDecision, type IAxisApprovalCard, type IAxisApprovalResolveReply } from '../approvals/axisApprovals.js';
import { AXIS_ID_PATTERN, type IAxisAttentionInfo, type IAxisCliRun, type IAxisComposerRun, type IAxisProjectInfo, type IAxisWorkerInfo, type IAxisWorktreeInfo } from '../workspaces/axisWorkspaceData.js';
import { AxisDaemonCallError, type IAxisDaemonClient } from './axisDaemonClient.js';
import { MAX_STATUS_IDS, readAttention, readCliRuns, readComposerRuns, readPendingChallenges, readProjects, readResolveReply, readWorkers, readWorktrees } from './axisDaemonReplies.js';

/**
 * The read calls the dashboard makes (docs/design/axis-shell-a2.md). The only
 * code that uses the client: fixed contract and method names, ids that match
 * the journal-id pattern and nothing else in the requests (never a path), and
 * every reply validated and cleaned before it is returned.
 */
export class AxisDaemonApi {

	constructor(private readonly client: IAxisDaemonClient, private readonly token?: CancellationToken) { }

	async listProjects(): Promise<IAxisProjectInfo[]> {
		return readProjects(await this.client.request('axis.projects', 'list', {}, this.token));
	}

	/** With `includeLocal`, the reply starts with the repository's own checkout (origin `local`, DC-7). */
	async listWorktrees(projectId: string, options: { readonly includeLocal?: true } = {}): Promise<IAxisWorktreeInfo[]> {
		const params = { projectId: checkedId(projectId), ...(options.includeLocal === true && { includeLocal: true as const }) };
		const reply = readWorktrees(await this.client.request('axis.worktrees', 'list', params, this.token), undefined, { local: options.includeLocal === true });
		return reply.filter(w => w.projectId === projectId); // another project's worktree is not this project's row
	}

	/** `status` of the given worktree ids, 100 per call; a reply for an id that was not asked for is dropped. */
	async statusOf(ids: readonly string[]): Promise<IAxisWorktreeInfo[]> {
		const out: IAxisWorktreeInfo[] = [];
		for (let i = 0; i < ids.length; i += MAX_STATUS_IDS) {
			const chunk = ids.slice(i, i + MAX_STATUS_IDS).map(checkedId);
			const reply = readWorktrees(await this.client.request('axis.worktrees', 'status', { ids: chunk }, this.token), MAX_STATUS_IDS);
			out.push(...reply.filter(w => w.id !== undefined && chunk.includes(w.id)));
		}
		return out;
	}

	async listCliRuns(): Promise<IAxisCliRun[]> {
		return readCliRuns(await this.client.request('axis.cli-runs', 'list', { limit: 200 }, this.token));
	}

	/** The project's workers (home v0, OS-8); a reply for another project is refused. */
	async listWorkers(projectId: string): Promise<IAxisWorkerInfo[]> {
		const id = checkedId(projectId);
		return readWorkers(await this.client.request('axis.agents', 'list', { projectId: id }, this.token), id);
	}

	/**
	 * Composer runs (home v0, OS-8): the newest 200, the protocol's most, oldest first as the daemon lists them. Older runs
	 * are not listed; the home shows recent runs only.
	 */
	async listComposerRuns(): Promise<IAxisComposerRun[]> {
		return readComposerRuns(await this.client.request('axis.runs', 'list', { limit: 200 }, this.token));
	}

	/** What needs the user in one project (home v0, OS-8); a summary of another project is refused. */
	async attentionOf(projectId: string): Promise<IAxisAttentionInfo> {
		const id = checkedId(projectId);
		return readAttention(await this.client.request('axis.attention', 'summary', { projectId: id }, this.token), id);
	}

	/** The open challenges of this window. */
	async pendingApprovals(): Promise<IAxisApprovalCard[]> {
		return readPendingChallenges(await this.client.request('axis.approvals', 'pending', {}, this.token));
	}

	/**
	 * The one write the shell makes: the user's answer to a challenge. The request carries the challenge id, the
	 * decision and the digest the user was shown, nothing else (identity comes from the port, never from here).
	 */
	async resolveApproval(challengeId: string, decision: AxisApprovalDecision, digest: string): Promise<IAxisApprovalResolveReply> {
		return readResolveReply(await this.client.request('axis.approvals', 'resolve', { challengeId, decision, digest }, this.token));
	}
}

function checkedId(value: string): string {
	if (!AXIS_ID_PATTERN.test(value)) {
		throw new AxisDaemonCallError('E_INVALID_ARGUMENT');
	}
	return value;
}
