// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3.2b: the renderer's port client on a scripted port and manual timers: the welcome, the answers, the bounds, cancel,
// timeout, close, dropped frames, and a hostile-frame suite. The same behaviour against the real daemon host, side by side
// with the protocol's own client, is test/packages/renderer-port-conformance.test.mjs.

import assert from 'node:assert';
import { suite, test } from 'node:test';
import { MAX_DEPTH, MAX_MESSAGE_BYTES, MAX_MESSAGE_NODES, MAX_STRING_BYTES, MAX_TIMEOUT_MS } from '@axis/protocol';
import { AXIS_MESSAGES_PER_CALL, AXIS_PORT_MESSAGE_BURST, AXIS_PORT_MESSAGES_PER_SECOND } from '../../src/daemon/axisRateBudget.js';
import { AXIS_FRAME_MAX_BYTES, AXIS_FRAME_MAX_DEPTH, AXIS_FRAME_MAX_NODES, AXIS_FRAME_MAX_STRING, AXIS_PORT_ANSWER_MARGIN_MS, AXIS_PORT_MAX_DROPPED, AXIS_PORT_MAX_PENDING, AxisPortError, AxisRendererPortClient, isFrame, parseAnswerFrame, parseWelcomeFrame, type IAxisRendererPort } from '../../src/daemon/axisRendererPortClient.js';

const WELCOME = { type: 'welcome', protocolVersion: 1, contracts: [{ id: 'axis.projects', version: 1 }, { id: 'axis.files', version: 1 }], limits: { maxMessageBytes: 1_048_576, maxInFlight: 64, maxTimeoutMs: 30_000 } };
const CONTRACTS = [{ id: 'axis.projects', versions: [1] }, { id: 'axis.files', versions: [1] }];

function manualTimers() {
	let next = 1;
	const timers = new Map<number, { fn: () => void; ms: number }>();
	return {
		set: (fn: () => void, ms: number) => { const id = next++; timers.set(id, { fn, ms }); return id; },
		clear: (h: unknown) => void timers.delete(h as number),
		run: (ms: number) => { for (const [id, t] of [...timers]) { if (t.ms === ms) { timers.delete(id); t.fn(); } } },
		size: () => timers.size,
	};
}

/** A scripted port: what the client posted, a way to deliver frames, and a close in either direction. */
function scriptedPort() {
	const sent: unknown[] = [];
	const onMessage = new Set<(m: unknown) => void>();
	const onClose = new Set<() => void>();
	let closes = 0;
	const port: IAxisRendererPort = {
		send: m => { if (closes > 0) { throw new Error('closed'); } sent.push(structuredClone(m)); },
		onMessage: h => { onMessage.add(h); return () => onMessage.delete(h); },
		onClose: h => { onClose.add(h); return () => onClose.delete(h); },
		close: () => { closes++; for (const h of [...onClose]) { h(); } },
	};
	return { port, sent, deliver: (m: unknown) => { for (const h of [...onMessage]) { h(m); } }, closeFromPeer: () => port.close(), closes: () => closes, listeners: () => onMessage.size + onClose.size };
}

async function opened() {
	const p = scriptedPort();
	const timers = manualTimers();
	const clock = { t: 1_000_000 };
	const opening = AxisRendererPortClient.open(p.port, { contracts: CONTRACTS, timers, now: () => clock.t });
	p.deliver(structuredClone(WELCOME));
	return { ...p, timers, clock, client: await opening };
}

const code = async (x: Promise<unknown>) => x.then(() => 'resolved', (e: unknown) => (e instanceof AxisPortError ? e.code : 'other'));

suite('Axis renderer port client (OS-3.2b)', () => {
	test('its frame bounds are the protocol\'s', () => {
		assert.deepStrictEqual([AXIS_FRAME_MAX_DEPTH, AXIS_FRAME_MAX_NODES, AXIS_FRAME_MAX_STRING, AXIS_FRAME_MAX_BYTES], [MAX_DEPTH, MAX_MESSAGE_NODES, MAX_STRING_BYTES, MAX_MESSAGE_BYTES]);
		assert.strictEqual(MAX_TIMEOUT_MS, 30_000);
	});

	test('hello with the asked contracts, then only a well-formed welcome opens it', async () => {
		const p = scriptedPort();
		const timers = manualTimers();
		const opening = AxisRendererPortClient.open(p.port, { contracts: CONTRACTS, timers });
		assert.deepStrictEqual(p.sent, [{ type: 'hello', protocolVersions: [1], contracts: [{ id: 'axis.projects', versions: [1] }, { id: 'axis.files', versions: [1] }] }]);
		p.deliver(structuredClone(WELCOME));
		const client = await opening;
		assert.deepStrictEqual([...client.contracts], [['axis.projects', 1], ['axis.files', 1]]);
		assert.strictEqual(timers.size(), 0, 'the welcome bound is cleared');
	});

	test('anything but a welcome first, hello-rejected, a close or silence refuses it and closes the port', async () => {
		const bad: unknown[] = [
			{ type: 'hello-rejected', error: { code: 'E_VERSION_UNSUPPORTED', message: 'x', retryable: false, correlationId: 'c' } },
			{ ...WELCOME, extra: 1 },
			{ ...WELCOME, protocolVersion: 2 },
			{ ...WELCOME, contracts: [{ id: 'axis.projects', version: 1 }, { id: 'axis.projects', version: 1 }] },
			{ ...WELCOME, contracts: [{ id: 'AXIS.x', version: 1 }] },
			{ ...WELCOME, limits: { ...WELCOME.limits, maxTimeoutMs: 30_001 } },
			{ ...WELCOME, limits: { maxMessageBytes: 1, maxInFlight: 1 } },
			{ v: 1, id: 'c1', ok: true, result: {} },
			'welcome',
			null,
		];
		for (const frame of bad) {
			const p = scriptedPort();
			const opening = AxisRendererPortClient.open(p.port, { contracts: CONTRACTS, timers: manualTimers() });
			p.deliver(frame);
			assert.strictEqual(await code(opening), 'E_UNAUTHENTICATED', JSON.stringify(frame));
			assert.strictEqual(p.closes(), 1);
			assert.strictEqual(p.listeners(), 0, 'nothing listens after a refusal');
		}
		const closed = scriptedPort();
		const c1 = AxisRendererPortClient.open(closed.port, { contracts: CONTRACTS, timers: manualTimers() });
		closed.closeFromPeer();
		assert.strictEqual(await code(c1), 'E_UNAUTHENTICATED');
		const silent = scriptedPort();
		const timers = manualTimers();
		const c2 = AxisRendererPortClient.open(silent.port, { contracts: CONTRACTS, timers });
		timers.run(10_000);
		assert.strictEqual(await code(c2), 'E_TIMEOUT');
		assert.strictEqual(silent.closes(), 1);
	});

	test('a call is one envelope with the selected version; its answer is the result or a closed code', async () => {
		const { client, sent, deliver } = await opened();
		const a = client.call('axis.projects', 'list', {});
		assert.deepStrictEqual(sent.at(-1), { v: 1, id: 'c1', contract: 'axis.projects', contractVersion: 1, method: 'list', payload: {} });
		deliver({ v: 1, id: 'c1', ok: true, result: { projects: [] } });
		assert.deepStrictEqual(await a, { ok: true, result: { projects: [] } });
		const b = client.call('axis.projects', 'list', {});
		deliver({ v: 1, id: 'c2', ok: false, error: { code: 'E_NOT_FOUND', message: '<img src=x onerror=alert(1)>', retryable: false, correlationId: 'k' } });
		assert.deepStrictEqual(await b, { ok: false, error: { code: 'E_NOT_FOUND' } }, 'the code only: the message never leaves the client');
		const c = client.call('axis.projects', 'list', {});
		deliver({ v: 1, id: 'c3', ok: false, error: { code: 'E_MADE_UP', message: 'x' } });
		assert.deepStrictEqual(await c, { ok: false, error: { code: 'E_INTERNAL' } }, 'an unknown code is E_INTERNAL');
		const d = client.call('axis.projects', 'list', {});
		deliver({ v: 1, id: 'c4', ok: false, error: { code: 'unavailable', message: 'x' } });
		assert.deepStrictEqual(await d, { ok: false, error: { code: 'E_INTERNAL' } }, 'a client-side code from the daemon is not trusted');
		const e = client.call('axis.projects', 'list', {});
		deliver({ v: 2, id: 'c5', ok: true, result: {} });
		assert.strictEqual(await code(e), 'invalid_reply', 'an answer of another protocol version is not an answer');
		const f = client.call('axis.projects', 'list', {});
		const sentResult = { projects: [{ id: 'p' }] };
		deliver({ v: 1, id: 'c6', ok: true, result: sentResult });
		const got = (await f) as { result: { projects: unknown[] } };
		assert.deepStrictEqual(got.result, sentResult);
		assert.notStrictEqual(got.result, sentResult, 'the result is a fresh copy');
		assert.notStrictEqual(got.result.projects, sentResult.projects);
	});

	test('a contract the welcome did not select, a bad method or payload: refused here, nothing sent', async () => {
		const { client, sent } = await opened();
		const before = sent.length;
		assert.strictEqual(await code(client.call('axis.agents', 'list', {})), 'E_VERSION_UNSUPPORTED');
		assert.strictEqual(await code(client.call('axis.projects', 'li st', {})), 'E_INVALID_ARGUMENT');
		assert.strictEqual(await code(client.call('axis.projects', 'list', { f: () => 1 })), 'E_INVALID_ARGUMENT');
		assert.strictEqual(sent.length, before);
	});

	test('at most 64 calls wait: the 65th is a closed busy at once, never a hang', async () => {
		const { client, deliver } = await opened();
		const calls = Array.from({ length: AXIS_PORT_MAX_PENDING }, () => client.call('axis.projects', 'list', {}));
		assert.strictEqual(await code(client.call('axis.projects', 'list', {})), 'E_BACKPRESSURE');
		deliver({ v: 1, id: 'c1', ok: true, result: {} });
		await calls[0];
		const next = client.call('axis.projects', 'list', {});
		deliver({ v: 1, id: 'c65', ok: true, result: { n: 1 } }); // the refused call took no id
		assert.deepStrictEqual(await next, { ok: true, result: { n: 1 } }, 'a settled call frees its place');
	});

	test('abort sends one cancel and fails the call; a late answer for it is dropped', async () => {
		const { client, sent, deliver } = await opened();
		const ac = new AbortController();
		const a = client.call('axis.projects', 'list', {}, { signal: ac.signal });
		ac.abort();
		ac.abort();
		assert.strictEqual(await code(a), 'E_CANCELLED');
		assert.deepStrictEqual(sent.filter(m => (m as { cancel?: string }).cancel !== undefined), [{ v: 1, cancel: 'c1' }], 'exactly one cancel');
		deliver({ v: 1, id: 'c1', ok: true, result: { late: true } });
		const pre = new AbortController();
		pre.abort();
		assert.strictEqual(await code(client.call('axis.projects', 'list', {}, { signal: pre.signal })), 'E_CANCELLED', 'an aborted signal sends nothing');
		assert.strictEqual(sent.filter(m => (m as { id?: string }).id === 'c2').length, 0);
	});

	test('no answer within the welcome\'s timeout plus the margin: E_TIMEOUT and a cancel; the late answer is dropped', async () => {
		const { client, sent, timers, deliver } = await opened();
		const a = client.call('axis.projects', 'list', {});
		timers.run(30_000 + AXIS_PORT_ANSWER_MARGIN_MS);
		assert.strictEqual(await code(a), 'E_TIMEOUT');
		assert.deepStrictEqual(sent.at(-1), { v: 1, cancel: 'c1' });
		deliver({ v: 1, id: 'c1', ok: true, result: {} });
	});

	test('a close fails every waiting call once; a second close does nothing; nothing is sent after', async () => {
		const { client, closeFromPeer, sent } = await opened();
		let settled = 0;
		const calls = [1, 2, 3].map(() => client.call('axis.projects', 'list', {}).then(() => 'ok', (e: unknown) => { settled++; return (e as AxisPortError).code; }));
		closeFromPeer();
		client.close();
		closeFromPeer();
		assert.deepStrictEqual(await Promise.all(calls), ['unavailable', 'unavailable', 'unavailable']);
		assert.strictEqual(settled, 3);
		assert.strictEqual(client.closed, true);
		const before = sent.length;
		assert.strictEqual(await code(client.call('axis.projects', 'list', {})), 'unavailable');
		assert.strictEqual(sent.length, before);
	});

	test('dropped frames are counted; past the cap the connection closes instead of reading forever', async () => {
		const { client, deliver, closes } = await opened();
		const waiting = client.call('axis.projects', 'list', {});
		for (let i = 0; i < AXIS_PORT_MAX_DROPPED; i++) {
			deliver({ v: 1, id: `unknown${i}`, ok: true, result: {} });
		}
		assert.strictEqual(closes(), 0);
		deliver('noise');
		assert.strictEqual(closes(), 1);
		assert.strictEqual(await code(waiting), 'unavailable');
		deliver({ v: 1, id: 'c1', ok: true, result: {} }); // after close: ignored
	});

	test('a malformed frame naming a waiting call fails it invalid_reply; a duplicate answer is dropped', async () => {
		const { client, deliver } = await opened();
		const a = client.call('axis.projects', 'list', {});
		deliver({ v: 1, id: 'c1', ok: true, result: {}, extra: 1 });
		assert.strictEqual(await code(a), 'invalid_reply');
		const b = client.call('axis.projects', 'list', {});
		deliver({ v: 1, id: 'c2', ok: true, result: { first: 1 } });
		deliver({ v: 1, id: 'c2', ok: true, result: { second: 1 } });
		assert.deepStrictEqual(await b, { ok: true, result: { first: 1 } });
	});

	test('hostile frames are not frames: forbidden keys, depth, size, nodes, shared references, accessors, odd prototypes, Proxies', async () => {
		const deep: Record<string, unknown> = {};
		let at = deep;
		for (let i = 0; i < 20; i++) { at.x = {}; at = at.x as Record<string, unknown>; }
		const shared = { a: 1 };
		const withGetter = Object.defineProperty({}, 'id', { get: () => 'c1', enumerable: true });
		const hostile: unknown[] = [
			JSON.parse('{"v":1,"id":"c1","ok":true,"result":{"__proto__":{"polluted":true}}}'),
			{ v: 1, id: 'c1', ok: true, result: { constructor: { prototype: {} } } },
			{ v: 1, id: 'c1', ok: true, result: deep },
			{ v: 1, id: 'c1', ok: true, result: 'x'.repeat(AXIS_FRAME_MAX_STRING + 1) },
			{ v: 1, id: 'c1', ok: true, result: Array.from({ length: AXIS_FRAME_MAX_NODES }, () => 0) },
			{ v: 1, id: 'c1', ok: true, result: Array.from({ length: 5 }, () => 'y'.repeat(100_000)) },
			{ v: 1, id: 'c1', ok: true, result: { a: shared, b: shared } },
			{ v: 1, id: 'c1', ok: true, result: withGetter },
			{ v: 1, id: 'c1', ok: true, result: new Map() },
			{ v: 1, id: 'c1', ok: true, result: new Proxy({}, { ownKeys: () => { throw new Error('trap'); } }) },
			{ v: 1, id: 'c1', ok: true, result: NaN },
			{ v: 1, id: 'c1', ok: true, result: { [Symbol('s')]: 1 } },
			{ v: 1, id: 'c'.repeat(65), ok: true, result: {} },
			{ v: 1, id: 'c1', ok: false, error: { code: 'E_NOT_FOUND', stack: 'x' } },
		];
		for (const frame of hostile) {
			assert.strictEqual(parseAnswerFrame(frame), undefined);
		}
		assert.strictEqual(({} as { polluted?: unknown }).polluted, undefined, 'no prototype was touched');
		assert.strictEqual(isFrame({ v: 1, ok: true, list: [1, 'a', null, true, { b: [] }] }), true, 'plain data is a frame');
		assert.strictEqual(isFrame(Object.create(null)), true);
		assert.strictEqual(parseWelcomeFrame(JSON.parse(JSON.stringify(WELCOME).replace('"limits"', '"__proto__":{},"limits"'))), undefined);
		// A hostile frame naming a waiting call fails it invalid_reply, and the connection still serves the next call.
		const { client, deliver } = await opened();
		const victim = client.call('axis.projects', 'list', {});
		deliver(hostile[0]);
		assert.strictEqual(await code(victim), 'invalid_reply');
		const next = client.call('axis.projects', 'list', {});
		deliver({ v: 1, id: 'c2', ok: true, result: { fine: true } });
		assert.deepStrictEqual(await next, { ok: true, result: { fine: true } });
	});

	test('the daemon\'s one answer to a cancelled or timed-out call is expected: 100 cancels leave the connection open; a second answer counts', async () => {
		const { client, deliver, closes, timers, clock } = await opened();
		for (let i = 0; i < 100; i++) {
			clock.t += 1000; // within the message budget: this test is about the expected answers
			const ac = new AbortController();
			const call = client.call('axis.projects', 'list', {}, { signal: ac.signal });
			ac.abort();
			await call.catch(() => undefined);
			deliver({ v: 1, id: `c${i + 1}`, ok: false, error: { code: 'E_CANCELLED', message: 'cancelled' } });
		}
		const timed = client.call('axis.projects', 'list', {});
		timers.run(30_000 + AXIS_PORT_ANSWER_MARGIN_MS);
		await timed.catch(() => undefined);
		deliver({ v: 1, id: 'c101', ok: true, result: {} });
		assert.strictEqual(closes(), 0, 'ordinary cancels and timeouts never close the connection');
		const next = client.call('axis.projects', 'list', {});
		deliver({ v: 1, id: 'c102', ok: true, result: { still: true } });
		assert.deepStrictEqual(await next, { ok: true, result: { still: true } });
		// The expected answer is taken once: a second one for the same id counts toward the cap.
		for (let i = 0; i <= AXIS_PORT_MAX_DROPPED; i++) {
			deliver({ v: 1, id: 'c101', ok: true, result: {} });
		}
		assert.strictEqual(closes(), 1, 'repeated answers still close it past the cap');
	});

	test('the welcome\'s maxInFlight caps the waiting calls when it is lower than 64 (the real daemon says 16)', async () => {
		const p = scriptedPort();
		const opening = AxisRendererPortClient.open(p.port, { contracts: CONTRACTS, timers: manualTimers() });
		p.deliver({ ...structuredClone(WELCOME), limits: { ...WELCOME.limits, maxInFlight: 16 } });
		const client = await opening;
		const calls = Array.from({ length: 16 }, () => client.call('axis.projects', 'list', {}));
		const sent = p.sent.length;
		assert.strictEqual(await code(client.call('axis.projects', 'list', {})), 'E_BACKPRESSURE', 'the 17th is busy here, not sent');
		assert.strictEqual(p.sent.length, sent);
		void calls;
	});

	test('strays spread over a long healthy session never close it: a good answer resets the count', async () => {
		const { client, deliver, closes } = await opened();
		for (let round = 0; round < 5; round++) {
			for (let i = 0; i < AXIS_PORT_MAX_DROPPED; i++) {
				deliver({ v: 1, id: `stray-${round}-${i}`, ok: true, result: {} });
			}
			const call = client.call('axis.projects', 'list', {});
			deliver({ v: 1, id: `c${round + 1}`, ok: true, result: {} });
			await call;
		}
		assert.strictEqual(closes(), 0, '5 x 64 strays, each run followed by a good answer');
	});

	test('cancelled calls whose answers are still expected: none forgotten early; at 64 a new call is busy, nothing sent; each answer frees one', async () => {
		const { client, deliver, closes, timers, sent } = await opened();
		for (let i = 0; i < 64; i++) {
			const ac = new AbortController();
			const call = client.call('axis.projects', 'list', {}, { signal: ac.signal });
			ac.abort();
			await call.catch(() => undefined);
		}
		const before = sent.length;
		assert.strictEqual(await code(client.call('axis.projects', 'list', {})), 'E_BACKPRESSURE', '64 answers still expected: busy here');
		assert.strictEqual(sent.length, before, 'nothing sent');
		// Answers arriving long after, in any order, are all expected: none counts, and each frees one place.
		deliver({ v: 1, id: 'c64', ok: false, error: { code: 'E_CANCELLED' } });
		const next = client.call('axis.projects', 'list', {});
		deliver({ v: 1, id: 'c65', ok: true, result: { n: 1 } });
		assert.deepStrictEqual(await next, { ok: true, result: { n: 1 } });
		for (let i = 1; i <= 40; i++) {
			deliver({ v: 1, id: `c${i}`, ok: true, result: {} });
		}
		assert.strictEqual(closes(), 0, 'late answers of a long burst never count');
		// An answer the daemon never sent within its timeout plus the margin is forgotten; one arriving after that counts.
		timers.run(30_000 + AXIS_PORT_ANSWER_MARGIN_MS);
		for (let i = 41; i <= 63; i++) {
			deliver({ v: 1, id: `c${i}`, ok: true, result: {} });
		}
		for (let i = 0; i <= AXIS_PORT_MAX_DROPPED - 23; i++) {
			deliver({ v: 1, id: `x${i}`, ok: true, result: {} });
		}
		assert.strictEqual(closes(), 1, 'the 23 forgotten answers counted with the strays past the cap');
	});

	test('a burst of cancels faster than the daemon answers never closes the connection', async () => {
		const { client, deliver, closes } = await opened();
		const pending: string[] = [];
		let n = 0;
		for (let round = 0; round < 10; round++) {
			for (let i = 0; i < 40; i++) {
				const ac = new AbortController();
				const call = client.call('axis.projects', 'list', {}, { signal: ac.signal });
				ac.abort();
				if ((await code(call)) === 'E_CANCELLED') {
					pending.push(`c${++n}`);
				}
			}
			// The daemon answers only half of them before the next round.
			for (const id of pending.splice(0, 20)) {
				deliver({ v: 1, id, ok: false, error: { code: 'E_CANCELLED' } });
			}
		}
		for (const id of pending.splice(0)) {
			deliver({ v: 1, id, ok: false, error: { code: 'E_CANCELLED' } });
		}
		assert.ok(n > 64, `${n} cancels`);
		assert.strictEqual(closes(), 0);
	});

	test('the connection\'s message budget: two per call, 80 a second with a burst of 150; past it a call is busy with nothing sent', async () => {
		const { client, sent, clock, deliver, closes } = await opened();
		assert.deepStrictEqual([AXIS_MESSAGES_PER_CALL, AXIS_PORT_MESSAGES_PER_SECOND, AXIS_PORT_MESSAGE_BURST], [2, 80, 150]);
		const start = sent.length;
		const outcomes: string[] = [];
		for (let i = 0; i < 80; i++) {
			const ac = new AbortController();
			const call = client.call('axis.projects', 'list', {}, { signal: ac.signal });
			ac.abort();
			const o = await code(call);
			outcomes.push(o);
			if (o === 'E_CANCELLED') {
				deliver({ v: 1, id: `c${outcomes.length}`, ok: false, error: { code: 'E_CANCELLED' } }); // answered: only the budget binds
			}
		}
		assert.strictEqual(outcomes.filter(o => o === 'E_CANCELLED').length, 75, 'the burst: 150 messages, 75 calls with their cancels');
		assert.ok(outcomes.slice(75).every(o => o === 'E_BACKPRESSURE'));
		assert.strictEqual(sent.length - start, 150, 'never more messages than the budget');
		clock.t -= 60_000;
		assert.strictEqual(await code(client.call('axis.projects', 'list', {})), 'E_BACKPRESSURE', 'a clock going back refills nothing');
		clock.t += 60_000 + 25;
		const one = client.call('axis.projects', 'list', {});
		assert.strictEqual(sent.length - start, 151, '25 ms refill two tokens: one call');
		assert.strictEqual(await code(client.call('axis.projects', 'list', {})), 'E_BACKPRESSURE');
		deliver({ v: 1, id: 'c76', ok: true, result: {} });
		await one;
		clock.t += 10_000;
		const many = Array.from({ length: 16 }, () => client.call('axis.projects', 'list', {}));
		assert.strictEqual(sent.length - start, 167, 'refilled to the burst cap, not past it: 16 calls go');
		for (let i = 77; i <= 92; i++) {
			deliver({ v: 1, id: `c${i}`, ok: true, result: {} });
		}
		await Promise.all(many);
		assert.strictEqual(closes(), 0);
	});

	test('cancelling the waiting calls takes the due answers past 64: none forgotten, none counted; each due id\'s timer is cleared by its answer or the close', async () => {
		const { client, deliver, closes, timers, clock } = await opened();
		for (let i = 0; i < 60; i++) {
			clock.t += 1000;
			const ac = new AbortController();
			const call = client.call('axis.projects', 'list', {}, { signal: ac.signal });
			ac.abort();
			await call.catch(() => undefined);
		}
		clock.t += 10_000;
		const acs = Array.from({ length: 16 }, () => new AbortController());
		const calls = acs.map(ac => client.call('axis.projects', 'list', {}, { signal: ac.signal }));
		for (const ac of acs) {
			ac.abort();
		}
		assert.deepStrictEqual(await Promise.all(calls.map(code)), new Array(16).fill('E_CANCELLED'), '16 calls waited while 60 answers were due');
		assert.strictEqual(await code(client.call('axis.projects', 'list', {})), 'E_BACKPRESSURE', '76 answers due: busy');
		assert.strictEqual(timers.size(), 76, 'one forgetting timer per due id, and none left for the settled calls');
		for (let i = 1; i <= 76; i++) {
			deliver({ v: 1, id: `c${i}`, ok: false, error: { code: 'E_CANCELLED' } });
		}
		assert.strictEqual(closes(), 0, 'all 76 expected');
		assert.strictEqual(timers.size(), 0, 'each answer cleared its id\'s timer');
		for (let i = 0; i < AXIS_PORT_MAX_DROPPED; i++) {
			deliver({ v: 1, id: `c${i + 1}`, ok: true, result: {} });
		}
		assert.strictEqual(closes(), 0, 'a second answer for each counts: 64 is the cap, not past it');
		deliver({ v: 1, id: 'c1', ok: true, result: {} });
		assert.strictEqual(closes(), 1);
		const other = await opened();
		for (let i = 0; i < 3; i++) {
			const ac = new AbortController();
			const call = other.client.call('axis.projects', 'list', {}, { signal: ac.signal });
			ac.abort();
			await call.catch(() => undefined);
		}
		assert.strictEqual(other.timers.size(), 3);
		other.client.close();
		assert.strictEqual(other.timers.size(), 0, 'the close clears every due id\'s timer');
	});
});
