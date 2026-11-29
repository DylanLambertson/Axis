// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-8 home v0: the home's view model from the snapshot loader over the fake daemon. Projects keep their order with the
// local checkout first; CLI and composer runs get a closed sentence and tone; attention lists only what is not zero, "999+"
// when capped; a read that fails makes only its own part unavailable, never an empty or complete-looking home.
import assert from 'node:assert';
import { suite, test } from 'node:test';
import { AxisDaemonApi } from '../../src/daemon/axisDaemonApi.js';
import { countText, homeViewOf } from '../../src/home/axisHomeModel.js';
import { AxisFakeDaemonClient, DEMO_SCENARIO, EMPTY_SCENARIO, type AxisFakeScenario } from '../../src/testing/index.js';
import { AxisSnapshotLoader } from '../../src/workspaces/axisSnapshotLoader.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../testing.js';

async function home(scenario: AxisFakeScenario, setup: (fake: AxisFakeDaemonClient) => void = () => {}) {
	const fake = new AxisFakeDaemonClient(scenario);
	setup(fake);
	const snapshot = await new AxisSnapshotLoader(new AxisDaemonApi(fake)).load(fake.status);
	fake.dispose();
	return { view: homeViewOf(snapshot), snapshot, calls: fake.calls.map(c => c.key) };
}

suite('Axis home model (OS-8)', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('the demo: projects in order, the local checkout first, workspace counts, both kinds of run, trust text', async () => {
		const { view } = await home(DEMO_SCENARIO);
		assert.deepStrictEqual(view.projects.map(p => [p.name, p.trustText]), [['billing-service', 'Trusted to run'], ['docs-site', 'Untrusted: read only']]);
		const billing = view.projects[0]!;
		assert.strictEqual(billing.workspaces[0]!.isLocalCheckout, true);
		assert.strictEqual(billing.workspaces[0]!.label, 'Local checkout');
		const proration = billing.workspaces.find(w => w.key === 'ws-proration')!;
		assert.deepStrictEqual([proration.branchText, proration.changesText, proration.syncText], ['fix/proration-rounding', '2 changed files, 1 untracked', '1 ahead, 0 behind']);
		assert.deepStrictEqual(proration.runs.map(r => [r.kind, r.statusText, r.tone]), [['cli', 'Quiet: may be waiting for input', 'wait']]);
		const hooks = billing.workspaces.find(w => w.key === 'ws-webhooks')!;
		assert.deepStrictEqual([hooks.changesText, hooks.runs.map(r => [r.kind, r.statusText, r.tone])], ['No changes', [['composer', 'Failed', 'bad']]]);
		assert.deepStrictEqual(view.projects[1]!.workspaces, []);
		assert.strictEqual(view.pendingApprovals.state === 'ok' && view.pendingApprovals.value, '1 approval waiting');
		assert.strictEqual(view.composerRunsUnavailable, false);
	});

	test('attention lists only what is not zero, and the workers by kind', async () => {
		const { view } = await home(DEMO_SCENARIO);
		const billing = view.projects[0]!;
		assert.deepStrictEqual(billing.attention.state === 'ok' && billing.attention.value.map(i => [i.kind, i.text, i.tone]), [['failed', '1 failed run', 'bad'], ['quiet', '1 quiet CLI run', 'wait']]);
		assert.deepStrictEqual(view.projects[1]!.attention.state === 'ok' && view.projects[1]!.attention.value, []);
		assert.deepStrictEqual(billing.workers.state === 'ok' && billing.workers.value.map(w => [w.name, w.kindText]), [['Fixer', 'Composer'], ['Terminal helper', 'CLI']]);
	});

	test('"999+" when capped, the number otherwise, and plural only past one', async () => {
		assert.strictEqual(countText({ n: 999, capped: true }), '999+');
		assert.strictEqual(countText({ n: 7, capped: false }), '7');
		const capped: AxisFakeScenario = {
			...DEMO_SCENARIO,
			'axis.attention/1 summary': (p: Readonly<Record<string, unknown>>) => ({
				projectId: p.projectId, approvalsWaiting: { total: { n: 999, capped: true }, byAgent: [], more: false },
				failedRuns: { n: 2, capped: false }, quietCliRuns: { n: 0, capped: false }, driftFlags: { n: 1, capped: false }, unreadMessages: { n: 0, capped: false },
			}),
		};
		const { view } = await home(capped);
		const items = view.projects[0]!.attention;
		assert.deepStrictEqual(items.state === 'ok' && items.value.map(i => i.text), ['999+ approvals waiting', '2 failed runs', '1 workspace possibly changed outside Axis']);
	});

	test('a failed read makes only its own part unavailable', async () => {
		const attentionDown = await home(DEMO_SCENARIO, fake => fake.setFailure('axis.attention/1 summary', 'E_TIMEOUT'));
		assert.deepStrictEqual(attentionDown.view.projects.map(p => p.attention.state), ['unavailable', 'unavailable']);
		assert.deepStrictEqual(attentionDown.view.projects.map(p => p.workers.state), ['ok', 'ok'], 'the workers still read');
		assert.ok(attentionDown.view.projects[0]!.workspaces.length === 3, 'the workspaces still show');
		const workersDown = await home(DEMO_SCENARIO, fake => fake.setFailure('axis.agents/1 list', 'E_UNAVAILABLE'));
		assert.deepStrictEqual(workersDown.view.projects.map(p => p.workers.state), ['unavailable', 'unavailable']);
		const runsDown = await home(DEMO_SCENARIO, fake => fake.setFailure('axis.runs/1 list', 'E_INTERNAL'));
		assert.strictEqual(runsDown.view.composerRunsUnavailable, true);
		assert.deepStrictEqual(runsDown.view.projects[0]!.workspaces.find(w => w.key === 'ws-webhooks')!.runs, [], 'no composer row, and the home says so once');
		const approvalsDown = await home(DEMO_SCENARIO, fake => fake.setFailure('axis.approvals/1 pending', 'E_TIMEOUT'));
		assert.strictEqual(approvalsDown.view.pendingApprovals.state, 'unavailable');
		const wrongProject = await home({ ...DEMO_SCENARIO, 'axis.attention/1 summary': () => (DEMO_SCENARIO['axis.attention/1 summary'] as (p: object) => unknown)({ projectId: 'proj-docs' }) });
		assert.deepStrictEqual(wrongProject.view.projects.map(p => p.attention.state), ['unavailable', 'ok'], 'a summary for another project is dropped');
		assert.match(attentionDown.view.unavailableText, /could not be read/);
	});

	test('a stale snapshot keeps its rows but shows every home section as unavailable', async () => {
		const fake = new AxisFakeDaemonClient(DEMO_SCENARIO);
		const loader = new AxisSnapshotLoader(new AxisDaemonApi(fake));
		const fresh = homeViewOf(await loader.load(fake.status));
		assert.strictEqual(fresh.projects[0]!.attention.state, 'ok');
		fake.setFailure('axis.projects/1 list', 'E_TIMEOUT');
		const stale = await loader.load(fake.status);
		assert.strictEqual(stale.staleError, 'E_TIMEOUT');
		const view = homeViewOf(stale);
		assert.strictEqual(view.projects.length, 2, 'the rows stay');
		assert.deepStrictEqual(view.projects.map(p => [p.attention.state, p.workers.state]), [['unavailable', 'unavailable'], ['unavailable', 'unavailable']]);
		assert.strictEqual(view.composerRunsUnavailable, true);
		assert.strictEqual(view.pendingApprovals.state, 'unavailable');
		fake.dispose();
	});

	test('the reads the home makes: the local row asked for, each project read once, runs once; the empty scenario reads nothing more', async () => {
		const { calls } = await home(DEMO_SCENARIO);
		assert.deepStrictEqual(calls, [
			'axis.projects/1 list', 'axis.worktrees/1 list', 'axis.worktrees/1 list', 'axis.worktrees/1 status', 'axis.cli-runs/1 list', 'axis.approvals/1 pending',
			'axis.agents/1 list', 'axis.attention/1 summary', 'axis.agents/1 list', 'axis.attention/1 summary', 'axis.runs/1 list',
		]);
		const empty = await home(EMPTY_SCENARIO);
		assert.deepStrictEqual(empty.view.projects, []);
		assert.strictEqual(empty.snapshot.notRegistered, true);
		assert.deepStrictEqual(empty.calls, ['axis.projects/1 list', 'axis.approvals/1 pending']);
	});
});
