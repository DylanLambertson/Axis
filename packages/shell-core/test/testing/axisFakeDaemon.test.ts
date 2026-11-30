// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-5b: every recorded reply of the fake daemon is in the shape @axis/protocol's reply schema accepts, for the params the
// shell sends, and the shell's own readers read it; the fake copies, records, fails, waits and cancels as a test needs.
import assert from 'node:assert';
import { suite, test } from 'node:test';
import { contracts } from '@axis/protocol';
import { CancellationTokenSource } from '../../src/base/cancellation.js';
import { AxisDaemonApi } from '../../src/daemon/axisDaemonApi.js';
import { AxisDaemonCallError } from '../../src/daemon/axisDaemonClient.js';
import { AXIS_FAKE_SCENARIOS, AxisFakeDaemonClient, DEMO_SCENARIO, EMPTY_SCENARIO, HOSTILE_TEXT_SCENARIO } from '../../src/testing/index.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../testing.js';

/** The params the shell sends for each recorded call (the AxisDaemonApi and the home's reads). */
const PARAMS: Record<string, Record<string, unknown>> = {
	'axis.projects/1 list': {},
	'axis.worktrees/1 list': { projectId: 'proj-billing', includeLocal: true },
	'axis.worktrees/1 status': { ids: ['ws-proration', 'ws-webhooks'] },
	'axis.cli-runs/1 list': { limit: 200 },
	'axis.runs/1 list': { limit: 200 },
	'axis.approvals/1 pending': {},
	'axis.attention/1 summary': { projectId: 'proj-billing' },
	'axis.agents/1 list': { projectId: 'proj-billing' },
	'axis.files/1 list': { target: { workspaceId: 'ws-proration' }, path: '' },
	'axis.files/1 read': { target: { workspaceId: 'ws-proration' }, path: 'README.md' },
};

const code = async (p: Promise<unknown>): Promise<string> => {
	try {
		await p;
		return 'resolved';
	} catch (e) {
		return e instanceof AxisDaemonCallError ? e.code : 'other';
	}
};

suite('Axis fake daemon (OS-5b)', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('every recorded reply of every scenario is what the protocol accepts, for the params the shell sends', () => {
		assert.deepStrictEqual(Object.keys(AXIS_FAKE_SCENARIOS).sort(), ['capped', 'demo', 'empty', 'hostile']);
		let checked = 0;
		for (const [name, scenario] of Object.entries(AXIS_FAKE_SCENARIOS).filter(([n]) => n !== 'hostile')) {
			for (const [key, reply] of Object.entries(scenario)) {
				const [contract, method] = key.split(' ');
				const spec = contracts[contract!]?.[method!];
				assert.ok(spec !== undefined, `${name} ${key}: a contract and method the protocol defines`);
				const params = PARAMS[key];
				assert.ok(params !== undefined, `${name} ${key}: params recorded`);
				assert.ok(spec.request.safeParse(params).success, `${name} ${key}: the request is valid`);
				const value = typeof reply === 'function' ? reply(params) : reply;
				const parsed = spec.response.safeParse(value);
				assert.ok(parsed.success, `${name} ${key}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`);
				checked++;
			}
		}
		assert.ok(checked >= 20, `${checked} replies checked`);
		// Each function-built reply also passes for the other project the demo knows.
		for (const key of ['axis.worktrees/1 list', 'axis.attention/1 summary', 'axis.agents/1 list']) {
			const [contract, method] = key.split(' ');
			const reply = DEMO_SCENARIO[key] as (p: Record<string, unknown>) => unknown;
			assert.ok(contracts[contract!]![method!]!.response.safeParse(reply({ ...PARAMS[key], projectId: 'proj-docs' })).success, key);
		}
	});

	test('the hostile scenario is a daemon the protocol would refuse, and the shell still reads it cleaned', async () => {
		const projects = HOSTILE_TEXT_SCENARIO['axis.projects/1 list'];
		assert.ok(!contracts['axis.projects/1']!['list']!.response.safeParse(projects).success, 'the protocol refuses its bidi project name');
		const api = new AxisDaemonApi(new AxisFakeDaemonClient(HOSTILE_TEXT_SCENARIO));
		const names = (await api.listProjects()).map(p => p.name);
		assert.ok(names.every(n => !/[\u202a-\u202e\u2066-\u2069]/.test(n)), 'no bidi control reaches the shell');
		assert.ok(names[0]!.includes('<img src=x onerror=alert(1)>'), 'markup stays as text, for the home to show as text');
		const workers = await api.listWorkers('proj-billing');
		assert.ok(!/\u2066/.test(workers[0]!.name));
	});

	test('the shell reads the demo through its own readers: projects, the local row first, statuses, CLI runs, approvals', async () => {
		const fake = new AxisFakeDaemonClient(DEMO_SCENARIO);
		const api = new AxisDaemonApi(fake);
		assert.deepStrictEqual((await api.listProjects()).map(p => [p.id, p.trusted]), [['proj-billing', true], ['proj-docs', false]]);
		const rows = await api.listWorktrees('proj-billing', { includeLocal: true });
		assert.deepStrictEqual(rows.map(w => w.origin), ['local', 'axis', 'axis']);
		assert.deepStrictEqual((await api.listWorktrees('proj-billing')).map(w => w.id), ['ws-proration', 'ws-webhooks'], 'no local row unless asked');
		assert.deepStrictEqual((await api.statusOf(['ws-webhooks'])).map(w => w.id), ['ws-webhooks']);
		assert.deepStrictEqual((await api.listCliRuns()).map(r => [r.runId, r.status]), [['run-cli-1', 'quiet']]);
		assert.deepStrictEqual((await api.pendingApprovals()).map(c => [c.tier, c.nativeConfirmationRequired]), [[4, true]]);
		const empty = new AxisDaemonApi(new AxisFakeDaemonClient(EMPTY_SCENARIO));
		assert.deepStrictEqual(await empty.listProjects(), []);
		fake.dispose();
	});

	test('replies are fresh copies, calls are recorded with copied params, and an unknown call is E_METHOD_NOT_FOUND', async () => {
		const fake = new AxisFakeDaemonClient(DEMO_SCENARIO);
		const first = await fake.request('axis.projects', 'list', {}) as { projects: { name: string }[] };
		first.projects[0]!.name = 'changed';
		const second = await fake.request('axis.projects', 'list', {}) as { projects: { name: string }[] };
		assert.strictEqual(second.projects[0]!.name, 'billing-service');
		const params = { projectId: 'proj-billing' };
		await fake.request('axis.worktrees', 'list', params);
		params.projectId = 'changed';
		assert.deepStrictEqual(fake.calls.map(c => c.key), ['axis.projects/1 list', 'axis.projects/1 list', 'axis.worktrees/1 list']);
		assert.deepStrictEqual(fake.calls[2]!.params, { projectId: 'proj-billing' });
		assert.strictEqual(await code(fake.request('axis.worktrees', 'create', {})), 'E_METHOD_NOT_FOUND');
		assert.strictEqual(await code(fake.request('axis.worktrees', 'toString', {})), 'E_METHOD_NOT_FOUND', 'an inherited name is not a recording');
		fake.dispose();
	});

	test('a contract the shell did not agree at connect is refused, as the daemon does; the shell agrees every read it makes', async () => {
		const fake = new AxisFakeDaemonClient(DEMO_SCENARIO, { contracts: ['axis.projects'] });
		assert.strictEqual(await code(fake.request('axis.projects', 'list', {})), 'resolved');
		assert.strictEqual(await code(fake.request('axis.agents', 'list', { projectId: 'proj-billing' })), 'E_VERSION_UNSUPPORTED');
		fake.dispose();
		const shell = new AxisFakeDaemonClient(DEMO_SCENARIO);
		for (const key of Object.keys(DEMO_SCENARIO)) {
			const [contract, method] = key.replace('/1', '').split(' ');
			assert.notStrictEqual(await code(shell.request(contract as never, method!, PARAMS[key]!)), 'E_VERSION_UNSUPPORTED', `${contract} is agreed at connect`);
		}
		shell.dispose();
	});

	test('status, a failure per call, latency and cancellation drive each state', async () => {
		const fake = new AxisFakeDaemonClient(DEMO_SCENARIO, { status: { kind: 'connecting' } });
		const seen: string[] = [];
		const listener = fake.onDidChangeStatus(s => seen.push(s.kind));
		assert.strictEqual(await code(fake.request('axis.projects', 'list', {})), 'unavailable', 'no reply while not connected');
		fake.setStatus({ kind: 'degraded' });
		assert.strictEqual(await code(fake.request('axis.projects', 'list', {})), 'resolved', 'degraded still reads');
		fake.setStatus({ kind: 'failed', reason: 'crash_loop' });
		assert.strictEqual(await code(fake.request('axis.projects', 'list', {})), 'unavailable');
		fake.setStatus({ kind: 'ready' });
		assert.deepStrictEqual(seen, ['degraded', 'failed', 'ready']);
		fake.setFailure('axis.projects/1 list', 'E_TIMEOUT');
		assert.strictEqual(await code(fake.request('axis.projects', 'list', {})), 'E_TIMEOUT');
		fake.setFailure('axis.projects/1 list', undefined);
		assert.strictEqual(await code(fake.request('axis.projects', 'list', {})), 'resolved');
		listener.dispose();
		fake.dispose();

		const slow = new AxisFakeDaemonClient(DEMO_SCENARIO, { latencyMs: 20 });
		const source = new CancellationTokenSource();
		const pending = code(slow.request('axis.projects', 'list', {}, source.token));
		source.cancel();
		assert.strictEqual(await pending, 'E_CANCELLED');
		assert.strictEqual(await code(slow.request('axis.projects', 'list', {}, source.token)), 'E_CANCELLED', 'an already cancelled token');
		assert.strictEqual(await code(slow.request('axis.projects', 'list', {})), 'resolved', 'answered after the wait');
		source.dispose();
		slow.dispose();
	});
});
