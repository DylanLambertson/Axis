// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Recorded daemon replies for the fake client (OS-5b), test and development only: `@axis/shell-core/testing`, never the
// package root, so the production renderer cannot reach it (pinned by apps/desktop/test/bundle.test.mjs). Each reply is
// plain JSON in exactly the shape `@axis/protocol`'s reply schema accepts; test/testing/axisFakeScenarios.test.ts parses
// every one with that schema and with the shell's own readers, so a protocol change that breaks a recording fails there.

import { fakeFilesList, fakeFilesRead } from './axisFakeFiles.js';

/** A recorded reply, or a reply built from the request's params. Keys are `<contract>/<major> <method>`. */
export type AxisFakeReply = unknown | ((params: Readonly<Record<string, unknown>>) => unknown);
export type AxisFakeScenario = Readonly<Record<string, AxisFakeReply>>;

const SHA_MAIN = '4f2d9c1a7b3e5d6f8091a2b3c4d5e6f708192a3b';
const SHA_FIX = '9a8b7c6d5e4f30211f0e1d2c3b4a59687766554e';
const SHA_HOOKS = '1122334455667788990011223344556677889900';
const T0 = '2026-11-28T09:00:00.000Z';
const T1 = '2026-11-28T09:12:30.000Z';
const T2 = '2026-11-28T09:40:05.000Z';

const BILLING = 'proj-billing';
const DOCS = 'proj-docs';

/** The worktree rows of the demo, by project; the first of a project's list is its local checkout when asked for. */
const LOCAL_BILLING = { origin: 'local', projectId: BILLING, branch: 'main', head: SHA_MAIN, path: '/home/user/src/billing-service', locked: false, present: true };
const WORKSPACES: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>> = {
	[BILLING]: [
		{
			id: 'ws-proration', origin: 'axis', projectId: BILLING, state: 'READY', branch: 'fix/proration-rounding', baseRef: 'main', baseSha: SHA_MAIN,
			head: SHA_FIX, path: '/home/user/.local/share/axis/worktrees/billing-service/fix-proration-rounding', locked: false, present: true,
			dirty: { staged: 0, unstaged: 2, untracked: 1 }, ahead: 1, behind: 0,
		},
		{
			id: 'ws-webhooks', origin: 'axis', projectId: BILLING, state: 'READY', branch: 'feat/webhook-retries', baseRef: 'main', baseSha: SHA_MAIN,
			head: SHA_HOOKS, path: '/home/user/.local/share/axis/worktrees/billing-service/feat-webhook-retries', locked: false, present: true,
			dirty: { staged: 0, unstaged: 0, untracked: 0 }, ahead: 3, behind: 1,
		},
	],
	[DOCS]: [],
};
const ALL_WORKSPACES = Object.values(WORKSPACES).flat();

const listWorktrees = (params: Readonly<Record<string, unknown>>): unknown => {
	const rows = WORKSPACES[String(params.projectId)] ?? [];
	return { worktrees: params.includeLocal === true && params.projectId === BILLING ? [LOCAL_BILLING, ...rows] : rows };
};
const statusWorktrees = (params: Readonly<Record<string, unknown>>): unknown => {
	const ids = Array.isArray(params.ids) ? params.ids : [];
	return { worktrees: ALL_WORKSPACES.filter(w => ids.includes(w.id)) };
};

/** A project with two workspaces (one with a running CLI run, one with a failed composer run), one waiting approval, and an untrusted second project. */
export const DEMO_SCENARIO: AxisFakeScenario = Object.freeze({
	'axis.projects/1 list': { projects: [{ id: BILLING, name: 'billing-service', trusted: true }, { id: DOCS, name: 'docs-site', trusted: false }] },
	'axis.worktrees/1 list': listWorktrees,
	'axis.worktrees/1 status': statusWorktrees,
	'axis.cli-runs/1 list': {
		runs: [{
			runId: 'run-cli-1', workspaceId: 'ws-proration', agentId: 'cli-claude-code', state: 'RUNNING', status: 'quiet', reason: null, exitCode: null,
			createdAt: T1, startedAt: T1, endedAt: null, live: true, lastOutputAt: 1_764_321_150_000, outputChars: 18_204, droppedChars: 0, snapshotAfter: 'pending',
		}],
	},
	'axis.runs/1 list': {
		runs: [{
			runId: 'run-composer-1', workspaceId: 'ws-webhooks', mode: 'agent', providerId: 'anthropic', modelId: 'model-default', state: 'FAILED',
			reason: 'BUDGET_TOKENS', createdAt: T0, startedAt: T0, endedAt: T2, live: false, awaitingApproval: false, usage: null,
		}],
	},
	'axis.approvals/1 pending': {
		challenges: [{
			challengeId: 'chal_DemoPendingRemove000000', digest: 'c'.repeat(64), contract: 'axis.worktrees', method: 'remove', tier: 4,
			targetSummary: 'Remove the workspace feat/webhook-retries', nativeConfirmationRequired: true, expiresAt: 1_764_325_000_000,
		}],
	},
	'axis.attention/1 summary': (params: Readonly<Record<string, unknown>>) => ({
		projectId: params.projectId === DOCS ? DOCS : BILLING,
		approvalsWaiting: { total: { n: 0, capped: false }, byAgent: [], more: false },
		failedRuns: { n: params.projectId === DOCS ? 0 : 1, capped: false },
		quietCliRuns: { n: params.projectId === DOCS ? 0 : 1, capped: false },
		driftFlags: { n: 0, capped: false },
		unreadMessages: { n: 0, capped: false },
	}),
	'axis.agents/1 list': (params: Readonly<Record<string, unknown>>) => ({
		agents: params.projectId !== BILLING ? [] : [
			{
				id: 'agent-fixer', projectId: BILLING, name: 'Fixer', launch: { kind: 'composer', connection: 'anthropic', modelId: 'model-default', mode: 'agent' },
				homeWorkspaceId: 'ws-webhooks', groupId: null, archived: false, createdAt: T0, updatedAt: T0,
			},
			{
				id: 'agent-cli', projectId: BILLING, name: 'Terminal helper', launch: { kind: 'cli', entryId: 'cli-claude-code' },
				homeWorkspaceId: 'ws-proration', groupId: null, archived: false, createdAt: T0, updatedAt: T1,
			},
		],
	}),
	// The same recorded tree for every workspace (axisFakeFiles.ts): what the files module reads.
	'axis.files/1 list': fakeFilesList,
	'axis.files/1 read': fakeFilesRead,
});

/** No project yet: the first-run state. */
export const EMPTY_SCENARIO: AxisFakeScenario = Object.freeze({
	'axis.projects/1 list': { projects: [] },
	'axis.worktrees/1 list': { worktrees: [] },
	'axis.worktrees/1 status': { worktrees: [] },
	'axis.cli-runs/1 list': { runs: [] },
	'axis.runs/1 list': { runs: [] },
	'axis.approvals/1 pending': { challenges: [] },
	'axis.agents/1 list': { agents: [] },
});

/** The demo with every attention count past the cap: the home shows "999+". */
export const CAPPED_SCENARIO: AxisFakeScenario = Object.freeze({
	...DEMO_SCENARIO,
	'axis.attention/1 summary': (params: Readonly<Record<string, unknown>>) => ({
		projectId: params.projectId === DOCS ? DOCS : BILLING,
		approvalsWaiting: { total: { n: 999, capped: true }, byAgent: [], more: false },
		failedRuns: { n: 999, capped: true },
		quietCliRuns: { n: 999, capped: true },
		driftFlags: { n: 999, capped: true },
		unreadMessages: { n: 999, capped: true },
	}),
});

/**
 * A misbehaving daemon: names with markup, a data URL holding a script, bidi controls and a very long word, some of which the protocol
 * itself refuses (so this scenario is outside the schema check; test/testing/axisFakeDaemon.test.ts says which). The
 * shell's readers must still clean them, and the home must show them as plain text and wrap the long one.
 */
export const HOSTILE_TEXT_SCENARIO: AxisFakeScenario = Object.freeze({
	...DEMO_SCENARIO,
	'axis.projects/1 list': {
		projects: [
			{ id: BILLING, name: 'billing\u202Eecivres <img src=x onerror=alert(1)>', trusted: true },
			{ id: DOCS, name: 'data:text/html,<script>alert(1)</script>' + 'd'.repeat(40), trusted: false },
		],
	},
	'axis.agents/1 list': (params: Readonly<Record<string, unknown>>) => ({
		agents: params.projectId !== BILLING ? [] : [{
			id: 'agent-fixer', projectId: BILLING, name: '<b onclick="x()">Fixer</b>\u2066' + 'w'.repeat(36), launch: { kind: 'cli', entryId: 'cli-claude-code' },
			homeWorkspaceId: 'ws-proration', groupId: null, archived: false, createdAt: T0, updatedAt: T0,
		}],
	}),
});

/** The scenarios by name, for a development build to pick one. */
export const AXIS_FAKE_SCENARIOS: Readonly<Record<string, AxisFakeScenario>> = Object.freeze({ demo: DEMO_SCENARIO, empty: EMPTY_SCENARIO, capped: CAPPED_SCENARIO, hostile: HOSTILE_TEXT_SCENARIO });
