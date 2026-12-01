// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-14a: the core's module call path and the files readers. A module reaches a pair only if it is in both the core's
// table and its own manifest; the pair is two primitive strings; replies are read strictly; errors are closed codes.

import assert from 'node:assert';
import { suite, test } from 'node:test';
import { AxisDaemonCallError } from '../../src/daemon/axisDaemonClient.js';
import { AXIS_FILES_TEXT_BYTES, readFilesList, readFilesRead, readFilesStat } from '../../src/daemon/axisFilesReplies.js';
import { AXIS_MODULE_IN_FLIGHT, AXIS_MODULE_PAIRS, createModuleSend } from '../../src/daemon/axisModuleSend.js';
import { AXIS_MODULE_MESSAGE_BURST, AXIS_MODULE_MESSAGES_PER_SECOND, AXIS_MODULES_MESSAGE_BURST, AXIS_MODULES_MESSAGES_PER_SECOND, AxisRateBudget, createModulesBudget } from '../../src/daemon/axisRateBudget.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../testing.js';
import { FakeDaemonClient } from './axisDaemonFixtures.js';

const V = 'a'.repeat(64);
const entry = (extra: Record<string, unknown> = {}) => ({ name: 'src', displayName: 'src', addressable: true, kind: 'dir', sensitive: false, protectedPath: false, protectedRules: [], ...extra });
const ALL = new Set(AXIS_MODULE_PAIRS);
const target = { workspaceId: 'ws-1' };

function client() {
	const c = new FakeDaemonClient();
	c.replies.set('axis.files.list', { entries: [entry(), entry({ name: 'a.ts', displayName: 'a.ts', kind: 'file', size: 3, executable: false })] });
	c.replies.set('axis.files.stat', { kind: 'file', size: 3, executable: false, version: V, sensitive: false, protectedPath: false, protectedRules: [] });
	c.replies.set('axis.files.read', { kind: 'text', text: 'abc', size: 3, complete: true, suspicious: false, version: V, contentDigest: `sha256:${V}` });
	c.replies.set('axis.projects.list', { projects: [{ id: 'proj-1', name: 'Repo', trusted: true }] });
	return c;
}
const signal = () => new AbortController().signal;

suite('Axis module send (OS-14a)', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('the core table is exactly the v0 pairs', () => {
		assert.deepStrictEqual([...AXIS_MODULE_PAIRS], ['axis.files/1 list', 'axis.files/1 stat', 'axis.files/1 read', 'axis.projects/1 list', 'axis.worktrees/1 list']);
	});

	test('a pair is sent only when it is in the core table AND the manifest: each direction refused with nothing sent', async () => {
		const c = client();
		const onlyList = createModuleSend(c, new Set(['axis.files/1 list', 'axis.git/1 push', 'axis.files/1 write']));
		assert.deepStrictEqual(await onlyList('axis.files/1', 'read', { target, path: 'a.ts' }, signal()), { ok: false, code: 'E_POLICY_DENIED' }, 'in the table, not in the manifest');
		assert.deepStrictEqual(await onlyList('axis.git/1', 'push', {}, signal()), { ok: false, code: 'E_POLICY_DENIED' }, 'in the manifest, not in the table');
		assert.deepStrictEqual(await onlyList('axis.files/1', 'write', {}, signal()), { ok: false, code: 'E_POLICY_DENIED' }, 'a write pair');
		assert.strictEqual(c.calls.length, 0, 'nothing sent');
		const ok = await onlyList('axis.files/1', 'list', { target, path: '' }, signal());
		assert.ok(ok.ok);
		assert.deepStrictEqual(c.calls.map(x => [x.contract, x.method]), [['axis.files', 'list']]);
		c.dispose();
	});

	test('the pair and params are type-exact; extra params and the reveal flag are refused before sending', async () => {
		const c = client();
		const send = createModuleSend(c, ALL);
		for (const [contract, method] of [[['axis.files/1'], 'list'], [new String('axis.files/1'), 'list'], ['axis.files/1', { toString: () => 'list' }]]) {
			assert.deepStrictEqual(await send(contract, method, { target, path: '' }, signal()), { ok: false, code: 'E_POLICY_DENIED' });
		}
		for (const params of [null, 'x', [], undefined]) {
			assert.deepStrictEqual(await send('axis.files/1', 'list', params, signal()), { ok: false, code: 'E_POLICY_DENIED' });
		}
		assert.deepStrictEqual(await send('axis.files/1', 'read', { target, path: 'a.ts', reveal: true }, signal()), { ok: false, code: 'E_INVALID_ARGUMENT' }, 'the module never reveals');
		assert.deepStrictEqual(await send('axis.files/1', 'list', { target, path: '', extra: 1 }, signal()), { ok: false, code: 'E_INVALID_ARGUMENT' });
		assert.deepStrictEqual(await send('axis.projects/1', 'list', { any: 1 }, signal()), { ok: false, code: 'E_INVALID_ARGUMENT' });
		assert.deepStrictEqual(await send('axis.worktrees/1', 'list', { projectId: 'proj-1', extra: 1 }, signal()), { ok: false, code: 'E_INVALID_ARGUMENT' });
		assert.deepStrictEqual(await send('axis.files/1', 'stat', { target, path: 'a.ts', reveal: true }, signal()), { ok: false, code: 'E_INVALID_ARGUMENT' });
		const inherited = Object.assign(Object.create({ toJSON: () => ({ target, path: 'a.ts', reveal: true }) }), { target, path: 'a.ts' });
		assert.deepStrictEqual(await send('axis.files/1', 'read', inherited, signal()), { ok: false, code: 'E_INVALID_ARGUMENT' }, 'a non-plain prototype is refused by the core itself');
		assert.strictEqual(c.calls.length, 0);
		c.dispose();
	});

	test('replies are read strictly; an invalid reply and a daemon error are closed codes, never text', async () => {
		const c = client();
		const send = createModuleSend(c, ALL);
		assert.deepStrictEqual(await send('axis.files/1', 'read', { target, path: 'a.ts' }, signal()), { ok: true, value: { kind: 'text', text: 'abc', size: 3, complete: true, suspicious: false, version: V, contentDigest: `sha256:${V}` } });
		const projects = await send('axis.projects/1', 'list', {}, signal());
		assert.ok(projects.ok && Array.isArray(projects.value));
		c.replies.set('axis.files.stat', { kind: 'file', size: 3, executable: false, version: V, sensitive: false, protectedPath: false, protectedRules: [], secret: 'x' });
		assert.deepStrictEqual(await send('axis.files/1', 'stat', { target, path: 'a.ts' }, signal()), { ok: false, code: 'invalid_reply' });
		c.replies.set('axis.files.stat', () => { throw new AxisDaemonCallError('E_NOT_FOUND'); });
		assert.deepStrictEqual(await send('axis.files/1', 'stat', { target, path: 'a.ts' }, signal()), { ok: false, code: 'E_NOT_FOUND' });
		c.replies.set('axis.files.stat', () => { throw new Error('daemon said /home/u/secret'); });
		assert.deepStrictEqual(await send('axis.files/1', 'stat', { target, path: 'a.ts' }, signal()), { ok: false, code: 'E_INTERNAL' });
		c.dispose();
	});

	test('an abort during the call cancels it, and the listener is gone once it settles', async () => {
		let token: { isCancellationRequested: boolean } | undefined;
		let release!: () => void;
		const c = client();
		(c as { request: unknown }).request = (_c: never, _m: string, _p: object, t: typeof token) => {
			token = t;
			return new Promise(resolve => (release = () => resolve({ entries: [] })));
		};
		const send = createModuleSend(c, ALL);
		const ctl = new AbortController();
		const listeners = new Set<unknown>();
		const add = ctl.signal.addEventListener.bind(ctl.signal);
		const remove = ctl.signal.removeEventListener.bind(ctl.signal);
		(ctl.signal as { addEventListener: unknown }).addEventListener = (type: string, l: never, o: never) => (listeners.add(l), add(type, l, o));
		(ctl.signal as { removeEventListener: unknown }).removeEventListener = (type: string, l: never) => (listeners.delete(l), remove(type, l));
		const pending = send('axis.files/1', 'list', { target, path: '' }, ctl.signal);
		await Promise.resolve();
		assert.strictEqual(token?.isCancellationRequested, false);
		assert.strictEqual(listeners.size, 1);
		ctl.abort();
		assert.strictEqual(token?.isCancellationRequested, true, 'the abort reached the call in flight');
		release();
		await pending;
		assert.strictEqual(listeners.size, 0, 'the listener is removed');
		c.dispose();
	});

	test('an abort frees its slot at once, after the cancel ran, and exactly once', async () => {
		const c = client();
		const calls: { token: { isCancellationRequested: boolean; onCancellationRequested(l: () => void): { dispose(): void } }; release(): void }[] = [];
		const seen: string[] = [];
		(c as { request: unknown }).request = (_c: never, _m: string, _p: object, token: (typeof calls)[number]['token']) =>
			new Promise(resolve => calls.push({ token, release: () => resolve({ entries: [] }) }));
		const send = createModuleSend(c, ALL);
		const ctl = new AbortController();
		const first = send('axis.files/1', 'list', { target, path: '' }, ctl.signal);
		const rest = Array.from({ length: 3 }, () => send('axis.files/1', 'list', { target, path: '' }, signal()));
		await Promise.resolve();
		assert.strictEqual(calls.length, 4);
		// While the cancel runs, the slot is still held: a call made from inside it is busy.
		const sub = calls[0]!.token.onCancellationRequested(() => void send('axis.files/1', 'list', { target, path: '' }, signal()).then(r => seen.push(r.ok ? 'ok' : r.code)));
		ctl.abort();
		sub.dispose();
		const fifth = send('axis.files/1', 'list', { target, path: '' }, signal());
		await Promise.resolve();
		assert.deepStrictEqual(seen, ['E_BACKPRESSURE'], 'held while the cancel ran');
		assert.strictEqual(calls.length, 5, 'free right after the abort: a call in the same tick is sent');
		calls[0]!.release();
		await first;
		assert.deepStrictEqual(await send('axis.files/1', 'list', { target, path: '' }, signal()), { ok: false, code: 'E_BACKPRESSURE' }, 'the settle of the aborted call frees nothing more');
		for (const x of calls.slice(1)) {
			x.release();
		}
		await Promise.all([...rest, fifth]);
		c.dispose();
	});

	test('a module\'s budget: one per request, one more per cancel (into debt); a request/abort loop sends 15, then about 7.5 a second; all modules share 20 a second', async () => {
		assert.deepStrictEqual([AXIS_MODULE_MESSAGES_PER_SECOND, AXIS_MODULE_MESSAGE_BURST, AXIS_MODULES_MESSAGES_PER_SECOND, AXIS_MODULES_MESSAGE_BURST], [15, 30, 20, 40]);
		const c = client();
		let requests = 0;
		(c as { request: unknown }).request = (_c: never, _m: string, _p: object, t: { onCancellationRequested(l: () => void): { dispose(): void } }) =>
			new Promise((_resolve, reject) => {
				requests++;
				const sub = t.onCancellationRequested(() => (sub.dispose(), reject(new AxisDaemonCallError('E_CANCELLED'))));
			});
		const clock = { t: 5_000 };
		const now = () => clock.t;
		const shared = createModulesBudget(now);
		const looping = createModuleSend(c, ALL, { now, shared });
		const other = createModuleSend(c, ALL, { now, shared });
		const loop = async (send: typeof looping, n: number) => {
			const before = requests;
			for (let i = 0; i < n; i++) {
				const ctl = new AbortController();
				const p = send('axis.files/1', 'list', { target, path: '' }, ctl.signal);
				ctl.abort();
				await p;
			}
			return requests - before;
		};
		assert.strictEqual(await loop(looping, 30), 15, 'the burst: 30 messages, 15 requests with their cancels');
		assert.strictEqual(await loop(other, 30), 5, 'the shared budget had 10 left: another module gets 5 calls, not its own 15');
		clock.t += 1_000;
		assert.strictEqual(await loop(looping, 30), 8, 'a second later: 15 tokens, 8 requests (the last cancel goes into debt)');
		c.dispose();
	});

	test('the budget: a clock step back re-anchors (no credit, the normal refill after it); a cancel goes into debt, at most one burst', () => {
		const clock = { t: 1_000 };
		const b = new AxisRateBudget(10, 20, () => clock.t);
		assert.ok(b.take(20) && !b.take(1));
		clock.t -= 3_600_000;
		assert.strictEqual(b.has(1), false, 'no credit for the step back');
		clock.t += 500;
		assert.ok(b.take(5) && !b.take(1), 'half a second after it: 5 tokens, not frozen for the hour');
		b.charge(100);
		clock.t += 2_000;
		assert.strictEqual(b.has(1), false, 'debt is at most one burst: 20 owed, 20 refilled, none left');
		clock.t += 100;
		assert.ok(b.take(1));
		clock.t += 60_000;
		assert.ok(b.take(20) && !b.take(1), 'a long idle refills to the burst, not past it');
		// The default clock is the monotonic performance.now: moving it moves the budget, whatever Date.now does.
		const real = performance.now.bind(performance);
		const defaults = new AxisRateBudget(10, 10);
		assert.ok(defaults.take(10) && !defaults.take(1));
		const start = real();
		performance.now = () => start + 60_000;
		try {
			assert.ok(defaults.take(10), 'a minute on performance.now refills it');
		} finally {
			performance.now = real;
		}
	});

	test('a call that settled before its abort is charged no cancel', async () => {
		const c = client();
		const releases: (() => void)[] = [];
		(c as { request: unknown }).request = () => new Promise(resolve => releases.push(() => resolve({ entries: [] })));
		const own = new AxisRateBudget(1000, 1000, () => 0);
		const send = createModuleSend(c, ALL, { now: () => 0, shared: own });
		for (let i = 0; i < 10; i++) {
			const ctl = new AbortController();
			const p = send('axis.files/1', 'list', { target, path: '' }, ctl.signal);
			await Promise.resolve();
			releases.shift()?.();
			await p;
			ctl.abort();
		}
		let sent = 0;
		for (let i = 0; i < 40; i++) {
			const p = send('axis.files/1', 'list', { target, path: '' }, signal());
			await Promise.resolve();
			if (releases.length > 0) {
				sent++;
			}
			releases.shift()?.();
			await p;
		}
		assert.strictEqual(sent, 20, 'the module had 30, the 10 settled calls took 10 and no cancel: 20 left');
		c.dispose();
	});

	test('a call refused for the cap of 4 spends nothing of the module\'s budget', async () => {
		const c = client();
		const releases: (() => void)[] = [];
		(c as { request: unknown }).request = () => new Promise(resolve => releases.push(() => resolve({ entries: [] })));
		const send = createModuleSend(c, ALL, { now: () => 0 });
		const go = () => send('axis.files/1', 'list', { target, path: '' }, signal());
		const first = Array.from({ length: 4 }, go);
		await Promise.resolve();
		for (let i = 0; i < 30; i++) {
			assert.deepStrictEqual(await go(), { ok: false, code: 'E_BACKPRESSURE' });
		}
		for (const r of releases.splice(0)) {
			r();
		}
		await Promise.all(first);
		let sent = 0;
		for (let round = 0; round < 10; round++) {
			const batch = Array.from({ length: 4 }, go);
			await Promise.resolve();
			sent += releases.length;
			for (const r of releases.splice(0)) {
				r();
			}
			await Promise.all(batch);
		}
		assert.strictEqual(sent, 26, 'the 30 refused calls took no tokens: 30 - 4 leaves 26 calls');
		c.dispose();
	});

	test('an aborted signal cancels the call', async () => {
		let token: { isCancellationRequested: boolean } | undefined;
		const c = client();
		const request = c.request.bind(c);
		(c as { request: unknown }).request = (contract: never, method: string, params: object, t: typeof token) => ((token = t), request(contract, method, params));
		const send = createModuleSend(c, ALL);
		const ctl = new AbortController();
		ctl.abort();
		await send('axis.files/1', 'list', { target, path: '' }, ctl.signal);
		assert.strictEqual(token?.isCancellationRequested, true);
		c.dispose();
	});
});

suite('Axis files readers (OS-14a)', () => {
	test('list: closed keys, kinds, unique names, the cursor form, rule labels checked and dropped, a symlink with escapes only', () => {
		const ok = readFilesList({ entries: [entry({ protectedPath: true, protectedRules: ['ci'] }), entry({ name: 'l', displayName: 'l', kind: 'symlink', escapes: true })], nextCursor: `f1.${'0'.repeat(32)}.${'0'.repeat(16)}.abc` });
		assert.deepStrictEqual(ok.entries[0], { name: 'src', displayName: 'src', kind: 'dir', sensitive: false, protectedPath: true });
		assert.strictEqual('protectedRules' in ok.entries[0]!, false, 'labels are not passed on');
		assert.deepStrictEqual(ok.entries[1], { name: 'l', displayName: 'l', kind: 'symlink', escapes: true, sensitive: false, protectedPath: false });
		const bad: unknown[] = [
			{ entries: [entry({ target: '/etc/passwd' })] },
			{ entries: [entry({ kind: 'symlink' })] },
			{ entries: [entry({ escapes: false })] },
			{ entries: [entry({ size: 3 })] },
			{ entries: [entry(), entry()] },
			{ entries: [entry({ name: '../x' })] },
			{ entries: [entry({ name: 'a/b' })] },
			{ entries: [entry({ name: 'a\u202Eb' })] },
			{ entries: [entry({ name: null })] },
			{ entries: [entry({ protectedPath: true })] },
			{ entries: [entry({ protectedRules: ['x'.repeat(65)] })] },
			{ entries: Array.from({ length: 501 }, (_, i) => entry({ name: `n${i}`, displayName: 'n' })) },
			{ entries: [], nextCursor: 'nope' },
			{ entries: [], extra: 1 },
		];
		for (const [i, b] of bad.entries()) {
			assert.throws(() => readFilesList(b), /invalid_reply/, `bad list ${i}`);
		}
		assert.strictEqual(readFilesList({ entries: [entry({ displayName: 'a\u202Eb' })] }).entries[0]!.displayName, 'a\uFFFDb', 'the display name is cleaned: the bidi control is replaced');
	});

	test('stat and read: targetInside only for a symlink, text within the byte cap, complete exactly with its digest, binary', () => {
		assert.deepStrictEqual(readFilesStat({ kind: 'symlink', size: 0, executable: false, version: V, sensitive: false, protectedPath: false, protectedRules: [], targetInside: false }).targetInside, false);
		assert.throws(() => readFilesStat({ kind: 'file', size: 0, executable: false, version: V, sensitive: false, protectedPath: false, protectedRules: [], targetInside: true }), /invalid_reply/);
		const stat = (extra: Record<string, unknown>) => ({ kind: 'file', size: 0, executable: false, version: V, sensitive: false, protectedPath: false, protectedRules: [], ...extra });
		for (const [i, b] of [stat({ protectedPath: true }), stat({ protectedRules: ['ci'] }), stat({ protectedPath: true, protectedRules: ['x'.repeat(65)] }), stat({ version: 'A'.repeat(64) }), stat({ version: 'abc' })].entries()) {
			assert.throws(() => readFilesStat(b), /invalid_reply/, `bad stat ${i}`);
		}
		assert.strictEqual(readFilesStat(stat({ protectedPath: true, protectedRules: ['ci'] })).protectedPath, true);
		assert.deepStrictEqual(readFilesRead({ kind: 'binary', size: 9, version: V }), { kind: 'binary', size: 9, version: V });
		const partial = readFilesRead({ kind: 'text', text: 'ab', size: 300_000, complete: false, suspicious: false, version: V });
		assert.ok(partial.kind === 'text' && partial.complete === false && partial.size === 300_000);
		for (const [i, b] of ([
			{ kind: 'text', text: 'ab', size: 2, complete: true, suspicious: false, version: V },
			{ kind: 'text', text: 'ab', size: 3, complete: true, suspicious: false, version: V, contentDigest: `sha256:${V}` },
			{ kind: 'text', text: 'é'.repeat(AXIS_FILES_TEXT_BYTES / 2 + 1), size: 1, complete: false, suspicious: false, version: V },
			{ kind: 'binary', size: 1, version: V, text: 'x' },
			{ kind: 'other', size: 1, version: V },
		] as unknown[]).entries()) {
			assert.throws(() => readFilesRead(b), /invalid_reply/, `bad read ${i}`);
		}
	});
});

suite('Axis module send: checked values only (OS-14a)', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('the params sent are rebuilt from checked values: a Proxy or a getter cannot change them after the check', async () => {
		const c = client();
		const send = createModuleSend(c, ALL);
		let asked = 0;
		const shifty = new Proxy({ target, path: 'a.ts' } as Record<string, unknown>, {
			ownKeys: t => (asked++ === 0 ? Reflect.ownKeys(t) : [...Reflect.ownKeys(t), 'reveal']),
			getOwnPropertyDescriptor: (t, k) => (k === 'reveal' ? { value: true, enumerable: true, configurable: true, writable: true } : Reflect.getOwnPropertyDescriptor(t, k)),
		});
		assert.ok((await send('axis.files/1', 'read', shifty, signal())).ok);
		assert.deepStrictEqual(c.calls.at(-1)?.params, { target, path: 'a.ts' }, 'no key added after the check reaches the wire');
		let reads = 0;
		const getter = { target, get path() { return reads++ === 0 ? 'a.ts' : '../../etc/passwd'; } };
		assert.deepStrictEqual(await send('axis.files/1', 'read', getter, signal()), { ok: false, code: 'E_INVALID_ARGUMENT' }, 'an accessor is refused, never read');
		assert.strictEqual(reads, 0);
		c.dispose();
	});

	test('the core applies the path, target, cursor and option rules itself', async () => {
		const c = client();
		const send = createModuleSend(c, ALL);
		const before = c.calls.length;
		const bad: [string, string, Record<string, unknown>][] = [
			['axis.files/1', 'read', { target, path: '../x' }], ['axis.files/1', 'read', { target, path: 'a/./b' }], ['axis.files/1', 'read', { target, path: '/etc/passwd' }],
			['axis.files/1', 'read', { target, path: 'a\u0000b' }], ['axis.files/1', 'read', { target, path: 'a\\b' }], ['axis.files/1', 'read', { target, path: 'C:x' }],
			['axis.files/1', 'read', { target, path: '' }], ['axis.files/1', 'read', { target, path: 'x'.repeat(4097) }], ['axis.files/1', 'read', { target, path: 1 }],
			['axis.files/1', 'read', { target: { workspaceId: 'ws-1', projectId: 'p' }, path: 'a' }], ['axis.files/1', 'read', { target: { workspaceId: '../x' }, path: 'a' }],
			['axis.files/1', 'read', { target: 'ws-1', path: 'a' }], ['axis.files/1', 'list', { target, path: '', cursor: 'nope' }],
			['axis.files/1', 'list', { target, path: '', reveal: true }], ['axis.files/1', 'stat', { target, path: 'a', cursor: `f1.${'0'.repeat(32)}.${'0'.repeat(16)}.x` }],
			['axis.worktrees/1', 'list', { projectId: 'proj-1', includeLocal: 'yes' }], ['axis.worktrees/1', 'list', { projectId: '../p' }],
		];
		for (const [i, [contract, method, params]] of bad.entries()) {
			assert.deepStrictEqual(await send(contract, method, params, signal()), { ok: false, code: 'E_INVALID_ARGUMENT' }, `bad params ${i}`);
		}
		assert.strictEqual(c.calls.length, before, 'nothing sent for any of them');
		assert.ok((await send('axis.files/1', 'list', { target: { projectId: 'proj-1' }, path: '', cursor: `f1.${'0'.repeat(32)}.${'0'.repeat(16)}.x` }, signal())).ok, 'a project target and a cursor of the protocol form');
		c.dispose();
	});

	test('one module has at most 4 calls in flight: the fifth is E_BACKPRESSURE with nothing sent, and a slot frees when one settles', async () => {
		assert.strictEqual(AXIS_MODULE_IN_FLIGHT, 4);
		const c = client();
		const releases: (() => void)[] = [];
		(c as { request: unknown }).request = () => new Promise(resolve => releases.push(() => resolve({ entries: [] })));
		const send = createModuleSend(c, ALL);
		const pending = Array.from({ length: 4 }, () => send('axis.files/1', 'list', { target, path: '' }, signal()));
		await Promise.resolve();
		assert.deepStrictEqual(await send('axis.files/1', 'list', { target, path: '' }, signal()), { ok: false, code: 'E_BACKPRESSURE' });
		assert.strictEqual(releases.length, 4, 'the fifth was never sent');
		const other = createModuleSend(c, ALL);
		void other('axis.files/1', 'list', { target, path: '' }, signal());
		await Promise.resolve();
		assert.strictEqual(releases.length, 5, 'another module has its own count');
		releases[0]!();
		await pending[0];
		void send('axis.files/1', 'list', { target, path: '' }, signal());
		await Promise.resolve();
		assert.strictEqual(releases.length, 6, 'a settled call frees its slot');
		for (const r of releases.slice(1)) {
			r();
		}
		await Promise.all(pending);
		c.dispose();
	});

	test('the readers: the label count and type, the display name cap, sizes, dot names and the reply prototype', () => {
		const bad: unknown[] = [
			{ entries: [entry({ protectedPath: true, protectedRules: ['a', 'b', 'c', 'd', 'e'] })] },
			{ entries: [entry({ protectedPath: true, protectedRules: [1] })] },
			{ entries: [entry({ displayName: 'x'.repeat(256) })] },
			{ entries: [entry({ name: 'f', displayName: 'f', kind: 'file', size: -1 })] },
			{ entries: [entry({ name: 'f', displayName: 'f', kind: 'file', size: 1.5 })] },
			{ entries: [entry({ name: '.' })] },
			{ entries: [entry({ name: '..' })] },
			Object.assign(Object.create({ inherited: 1 }), { entries: [] }),
		];
		for (const [i, b] of bad.entries()) {
			assert.throws(() => readFilesList(b), /invalid_reply/, `bad list ${i}`);
		}
		assert.strictEqual(readFilesList({ entries: [entry({ displayName: 'x'.repeat(255) })] }).entries[0]!.displayName.length <= 255, true);
		assert.throws(() => readFilesRead(Object.assign(Object.create({ kind: 'binary' }), { size: 1, version: V })), /invalid_reply/, 'a kind only on the prototype');
		assert.throws(() => readFilesRead({ get kind() { return 'binary'; }, size: 1, version: V }), /invalid_reply/, 'a kind behind a getter is not read');
	});
});
