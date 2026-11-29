// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-9: the own shell's project actions, renderer side: the exact request union, the strict answer reader, one action in
// flight, nonces matched exactly, the bound, and the closed sentence table.

import assert from 'node:assert';
import { suite, test } from 'node:test';
import { AXIS_OWN_PROJECT_NONCE, AXIS_OWN_PROJECT_OUTCOMES, AxisOwnProjectClient, ownProjectRequest, ownProjectSentence, readOwnProjectAnswer, type IAxisProjectTimers } from '../../src/projects/axisOwnProjectActions.js';
import { AxisFakeProjectBridge } from '../../src/testing/axisFakeProjectBridge.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../testing.js';

const NONCE = 'A'.repeat(22);
const bytes = (n: number) => new Uint8Array(n).map((_, i) => i * 7);

/** A clock that only moves when told. */
function fakeTimers(): IAxisProjectTimers & { advance(ms: number): void } {
	let now = 0;
	const due: { at: number; run: () => void; id: number }[] = [];
	let next = 0;
	return {
		setTimeout: (run, ms) => (due.push({ at: now + ms, run, id: ++next }), next),
		clearTimeout: id => { const at = due.findIndex(t => t.id === id); if (at !== -1) { due.splice(at, 1); } },
		advance(ms) { now += ms; for (const t of due.filter(x => x.at <= now)) { due.splice(due.indexOf(t), 1); t.run(); } },
	};
}

/** A bridge that records and lets the test answer by hand. */
function handBridge() {
	const sent: unknown[] = [];
	let listener: ((d: unknown) => void) | undefined;
	return { sent, answer: (d: unknown) => listener?.(d), bridge: { send: (r: unknown) => void sent.push(r), onAnswer: (l: (d: unknown) => void) => { listener = l; return () => { listener = undefined; }; } } };
}

suite('Axis own project actions (OS-9)', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('requests are the strict frozen union: open needs a well-formed id, no other action takes one', () => {
		assert.deepStrictEqual(ownProjectRequest(NONCE, 'add'), { nonce: NONCE, action: 'add' });
		assert.deepStrictEqual(ownProjectRequest(NONCE, 'open', 'proj-1'), { nonce: NONCE, action: 'open', projectId: 'proj-1' });
		assert.ok(Object.isFrozen(ownProjectRequest(NONCE, 'trust')));
		for (const bad of [() => ownProjectRequest(NONCE, 'open'), () => ownProjectRequest(NONCE, 'open', '../x'), () => ownProjectRequest(NONCE, 'open', 'a b'), () => ownProjectRequest(NONCE, 'add', 'proj-1'), () => ownProjectRequest('short', 'add'), () => ownProjectRequest(NONCE, 'remove' as never)]) {
			assert.throws(bad);
		}
	});

	test('the client: a 16-byte base64url nonce, open only for an id of the last snapshot, one action in flight', async () => {
		const asked: number[] = [];
		const { sent, answer, bridge } = handBridge();
		const client = new AxisOwnProjectClient(bridge, n => (asked.push(n), bytes(n)));
		assert.deepStrictEqual(await client.run('open', 'proj-2', new Set(['proj-1'])), { outcome: 'refused' }, 'an id not in the snapshot');
		assert.deepStrictEqual(await client.run('open', 'bad id', new Set(['bad id'])), { outcome: 'refused' }, 'a malformed id');
		assert.strictEqual(sent.length, 0, 'nothing sent for either');
		const first = client.run('trust');
		assert.deepStrictEqual(await client.run('add'), { outcome: 'busy' }, 'a second action while one waits');
		assert.strictEqual(sent.length, 1, 'only the first was sent');
		assert.deepStrictEqual(asked, [16]);
		const nonce = (sent[0] as { nonce: string }).nonce;
		assert.match(nonce, AXIS_OWN_PROJECT_NONCE);
		assert.deepStrictEqual(Object.keys(sent[0] as object).sort(), ['action', 'nonce']);
		answer({ nonce: 'B'.repeat(22), outcome: 'trusted' });
		answer({ nonce, outcome: 'trusted', extra: 1 });
		assert.strictEqual(client.busy, true, 'a foreign nonce and a malformed answer settle nothing');
		answer({ nonce, outcome: 'trusted' });
		assert.deepStrictEqual(await first, { outcome: 'trusted' });
		answer({ nonce, outcome: 'untrusted' });
		assert.strictEqual(client.busy, false, 'a repeated answer settles nothing new');
		client.dispose();
	});

	test('no answer within the bound is unavailable, and a late answer then settles nothing', async () => {
		const timers = fakeTimers();
		const { sent, answer, bridge } = handBridge();
		const client = new AxisOwnProjectClient(bridge, bytes, timers, 90_000);
		const pending = client.run('add');
		timers.advance(89_999);
		assert.strictEqual(client.busy, true);
		timers.advance(1);
		assert.deepStrictEqual(await pending, { outcome: 'unavailable' });
		answer({ nonce: (sent[0] as { nonce: string }).nonce, outcome: 'added' });
		assert.strictEqual(client.busy, false);
		const second = client.run('status');
		assert.strictEqual(sent.length, 2, 'the next action goes out');
		client.dispose();
		assert.deepStrictEqual(await second, { outcome: 'unavailable' }, 'dispose settles what waits');
	});

	test('answers are read strictly: closed outcomes, closed keys, own data only, a project id only on the two status outcomes', () => {
		for (const outcome of AXIS_OWN_PROJECT_OUTCOMES) {
			assert.deepStrictEqual(readOwnProjectAnswer({ nonce: NONCE, outcome })?.answer, { outcome });
		}
		assert.deepStrictEqual(readOwnProjectAnswer({ nonce: NONCE, outcome: 'status_trusted', projectId: 'proj-1' })?.answer, { outcome: 'status_trusted', projectId: 'proj-1' });
		let runs = 0;
		const bad: unknown[] = [
			null, 'x', [], { nonce: NONCE }, { nonce: NONCE, outcome: 'pwned' }, { nonce: NONCE, outcome: 'trusted', text: 'hello' },
			{ nonce: NONCE, outcome: 'trusted', projectId: 'proj-1' }, { nonce: NONCE, outcome: 'status_trusted', projectId: '../x' },
			{ nonce: 'bad', outcome: 'trusted' }, Object.create({ nonce: NONCE, outcome: 'trusted' }),
			{ nonce: NONCE, get outcome() { runs++; return 'trusted'; } },
			new Proxy({}, { ownKeys() { runs++; throw new Error('trap'); } }),
			{ nonce: NONCE, outcome: 'trusted', [Symbol('s')]: 1 },
		];
		for (const [i, b] of bad.entries()) {
			assert.strictEqual(readOwnProjectAnswer(b), undefined, `bad answer ${i}`);
		}
		assert.strictEqual(runs, 1, 'the getter never ran (only the throwing trap was called)');
	});

	test('every outcome has its own sentence from the closed table (the set is pinned to main\'s in test/packages/project-actions-copies)', () => {
		const sentences = AXIS_OWN_PROJECT_OUTCOMES.map(ownProjectSentence);
		assert.strictEqual(new Set(sentences).size, sentences.length, 'no two outcomes read the same');
		for (const s of sentences) {
			assert.match(s, /^[^\p{Cc}\p{Cf}]+$/u);
		}
	});

	test('the fake bridge answers by script, as main would', async () => {
		const fake = new AxisFakeProjectBridge({ trust: 'busy' }, 0);
		const client = new AxisOwnProjectClient(fake, bytes);
		assert.deepStrictEqual(await client.run('trust'), { outcome: 'busy' });
		assert.deepStrictEqual(await client.run('open', 'proj-1', new Set(['proj-1'])), { outcome: 'opened' });
		assert.deepStrictEqual(fake.requests.map(r => r.action), ['trust', 'open']);
		client.dispose();
	});
});
