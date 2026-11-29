// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-8 home v0: the readers of the three home reads (workers, composer runs, attention). Each refuses an unknown field, an
// over-long array or string, a value outside its closed set, and a reply for another project than the one asked; names are
// cleaned for display; the renderer copies of the protocol's bounds equal the protocol's.
import assert from 'node:assert';
import { suite, test } from 'node:test';
import { AGENT_NAME_CHARS, ATTENTION_COUNT_CAP, MAX_AGENTS_PER_PROJECT, MAX_COMPOSER_RUNS_LIST, contracts } from '@axis/protocol';
import { AxisDaemonCallError } from '../../src/daemon/axisDaemonClient.js';
import { ATTENTION_CAP, MAX_COMPOSER_RUNS, MAX_WORKER_NAME, MAX_WORKERS, readAttention, readComposerRuns, readCount, readWorkers } from '../../src/daemon/axisDaemonReplies.js';
import { DEMO_SCENARIO } from '../../src/testing/index.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../testing.js';

const P = 'proj-billing';
const refused = (read: () => unknown, what: string) => assert.throws(read, (e: unknown) => e instanceof AxisDaemonCallError && e.code === 'invalid_reply', what);
const demo = (key: string, params: Record<string, unknown>) => {
	const r = DEMO_SCENARIO[key];
	return structuredClone(typeof r === 'function' ? (r as (p: Record<string, unknown>) => unknown)(params) : r) as Record<string, any>;
};
const agents = () => demo('axis.agents/1 list', { projectId: P });
const runs = () => demo('axis.runs/1 list', { limit: 200 });
const summary = () => demo('axis.attention/1 summary', { projectId: P });

suite('Axis home replies (OS-8)', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('the renderer copies of the protocol bounds are the protocol bounds', () => {
		assert.strictEqual(MAX_WORKERS, MAX_AGENTS_PER_PROJECT);
		assert.strictEqual(MAX_WORKER_NAME, AGENT_NAME_CHARS);
		assert.strictEqual(MAX_COMPOSER_RUNS, MAX_COMPOSER_RUNS_LIST);
		assert.strictEqual(ATTENTION_CAP, ATTENTION_COUNT_CAP);
		for (const [c, m] of [['axis.agents/1', 'list'], ['axis.runs/1', 'list'], ['axis.attention/1', 'summary']]) {
			assert.strictEqual(contracts[c!]?.[m!]?.sideEffect, 'read', `${c} ${m} is a read`);
			assert.strictEqual(contracts[c!]?.[m!]?.tier, 0, `${c} ${m} is tier 0`);
		}
	});

	test('workers: the demo reads; the name is cleaned; a worker of another project, an unknown field, a bad kind or too many refuse the reply', () => {
		assert.deepStrictEqual(readWorkers(agents(), P).map(w => [w.id, w.kind, w.name]), [['agent-fixer', 'composer', 'Fixer'], ['agent-cli', 'cli', 'Terminal helper']]);
		const bidi = agents();
		bidi.agents[0].name = 'Fix‮er';
		assert.ok(!/‮/.test(readWorkers(bidi, P)[0]!.name), 'a bidi control is not passed on');
		const other = agents();
		other.agents[1].projectId = 'proj-docs';
		refused(() => readWorkers(other, P), 'a worker of another project');
		refused(() => readWorkers(agents(), 'proj-docs'), 'the whole reply is for another project');
		const extra = agents();
		extra.agents[0].secret = 'x';
		refused(() => readWorkers(extra, P), 'an unknown field');
		const kind = agents();
		kind.agents[0].launch.kind = 'plugin';
		refused(() => readWorkers(kind, P), 'a launch kind outside the closed set');
		const mixed = agents();
		mixed.agents[1].launch = { kind: 'cli', entryId: 'cli-claude-code', connection: 'anthropic' };
		refused(() => readWorkers(mixed, P), 'a CLI launch with a composer field');
		const noModel = agents();
		delete noModel.agents[0].launch.modelId;
		refused(() => readWorkers(noModel, P), 'a composer launch without its model');
		const plugin = agents();
		plugin.agents[1].launch = { kind: 'plugin', entryId: 'cli-claude-code' };
		refused(() => readWorkers(plugin, P), 'a launch kind outside the closed set, in a CLI shape');
		const spacedModel = agents();
		spacedModel.agents[0].launch.modelId = 'model with spaces';
		refused(() => readWorkers(spacedModel, P), 'a model id outside its pattern');
		const badEntry = agents();
		badEntry.agents[1].launch.entryId = 'Not An Id';
		refused(() => readWorkers(badEntry, P), 'a CLI entry id outside its pattern');
		const time = agents();
		time.agents[0].updatedAt = '2026-13-01T00:00:00.000Z';
		refused(() => readWorkers(time, P), 'an impossible update time');
		const long = agents();
		long.agents[0].name = 'n'.repeat(MAX_WORKER_NAME + 1);
		refused(() => readWorkers(long, P), 'an over-long name');
		const many = { agents: Array.from({ length: MAX_WORKERS + 1 }, (_, i) => ({ ...agents().agents[0], id: `a${i}` })) };
		refused(() => readWorkers(many, P), 'too many workers');
		const dup = agents();
		dup.agents[1].id = dup.agents[0].id;
		refused(() => readWorkers(dup, P), 'a duplicate id');
	});

	test('composer runs: the demo reads without provider, model or usage; times must be ISO; the end and approval rules hold', () => {
		const [run] = readComposerRuns(runs());
		assert.deepStrictEqual(Object.keys(run!).sort(), ['awaitingApproval', 'createdAt', 'endedAt', 'live', 'mode', 'reason', 'runId', 'startedAt', 'state', 'workspaceId']);
		const time = runs();
		time.runs[0].createdAt = 'yesterday';
		refused(() => readComposerRuns(time), 'a time that is not ISO');
		for (const t of ['2026-99-99T99:99:99.000Z', '2026-11-28T09:00:00Z', '2026-11-28T09:00:00.1Z', '2026-02-30T00:00:00.000Z']) {
			const bad = runs();
			bad.runs[0].startedAt = t;
			refused(() => readComposerRuns(bad), `the time ${t}: the protocol's exact pattern and a real date`);
		}
		const ended = runs();
		ended.runs[0].endedAt = null;
		refused(() => readComposerRuns(ended), 'a terminal run without an end');
		const waiting = runs();
		waiting.runs[0].awaitingApproval = true;
		refused(() => readComposerRuns(waiting), 'only a live run can wait for an approval');
		const mode = runs();
		mode.runs[0].mode = 'god';
		refused(() => readComposerRuns(mode), 'a mode outside the closed set');
		const reason = runs();
		reason.runs[0].reason = 'free text from the daemon';
		refused(() => readComposerRuns(reason), 'a reason that is not a closed code');
		const extra = runs();
		extra.runs[0].prompt = 'x';
		refused(() => readComposerRuns(extra), 'an unknown field');
		refused(() => readComposerRuns({ runs: Array.from({ length: MAX_COMPOSER_RUNS + 1 }, (_, i) => ({ ...runs().runs[0], runId: `r${i}` })) }), 'too many runs');
	});

	test('attention: the demo reads; a summary of another project, a count over the cap or capped below it refuse', () => {
		const a = readAttention(summary(), P);
		assert.deepStrictEqual([a.failedRuns.n, a.quietCliRuns.n, a.approvalsWaiting.n], [1, 1, 0]);
		refused(() => readAttention(summary(), 'proj-docs'), 'a summary of another project');
		assert.deepStrictEqual(readCount({ n: ATTENTION_CAP, capped: true }), { n: 999, capped: true });
		refused(() => readCount({ n: ATTENTION_CAP + 1, capped: false }), 'over the cap');
		refused(() => readCount({ n: 5, capped: true }), 'capped below the cap');
		refused(() => readCount({ n: -1, capped: false }), 'negative');
		refused(() => readCount({ n: 1.5, capped: false }), 'fractional');
		const extra = summary();
		extra.extra = 1;
		refused(() => readAttention(extra, P), 'an unknown field');
		const listed = summary();
		listed.approvalsWaiting.byAgent = [{ agentId: 'agent-fixer', n: 2 }];
		refused(() => readAttention(listed, P), 'agents that do not add up to the total');
		const okListed = summary();
		okListed.approvalsWaiting = { total: { n: 3, capped: false }, byAgent: [{ agentId: null, n: 1 }, { agentId: 'agent-fixer', n: 2 }], more: false };
		assert.strictEqual(readAttention(okListed, P).approvalsWaiting.n, 3);
		const dupAgent = structuredClone(okListed);
		dupAgent.approvalsWaiting.byAgent[1].agentId = null;
		refused(() => readAttention(dupAgent, P), 'an agent listed twice');
		const moreShort = structuredClone(okListed);
		moreShort.approvalsWaiting.more = true;
		refused(() => readAttention(moreShort, P), 'more only past a full list');
		const zero = structuredClone(okListed);
		zero.approvalsWaiting.byAgent[0].n = 0;
		refused(() => readAttention(zero, P), 'a listed agent with no waiting run');
		const extraKey = structuredClone(okListed);
		extraKey.approvalsWaiting.byAgent[0].note = 'x';
		refused(() => readAttention(extraKey, P), 'an unknown field in a listed agent');
		const agentsTooMany = summary();
		agentsTooMany.approvalsWaiting.byAgent = Array.from({ length: 65 }, () => ({ agentId: null, n: 1 }));
		refused(() => readAttention(agentsTooMany, P), 'too many agents listed');
	});
});
