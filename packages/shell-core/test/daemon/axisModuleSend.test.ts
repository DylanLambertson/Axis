// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-14a: the core's module call path and the files readers. A module reaches a pair only if it is in both the core's
// table and its own manifest; the pair is two primitive strings; replies are read strictly; errors are closed codes.

import assert from 'node:assert';
import { suite, test } from 'node:test';
import { AxisDaemonCallError } from '../../src/daemon/axisDaemonClient.js';
import { AXIS_FILES_TEXT_BYTES, readFilesList, readFilesRead, readFilesStat } from '../../src/daemon/axisFilesReplies.js';
import { AXIS_MODULE_PAIRS, createModuleSend } from '../../src/daemon/axisModuleSend.js';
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
