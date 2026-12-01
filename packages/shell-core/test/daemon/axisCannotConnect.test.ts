// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AXIS_CANNOT_CONNECT, axisCannotConnectClient } from '../../src/daemon/axisCannotConnect.js';
import { AxisDaemonCallError, isUsable } from '../../src/daemon/axisDaemonClient.js';

test('a window that cannot connect is down at once and for good, and every call fails unavailable', async () => {
	const c = axisCannotConnectClient();
	assert.deepStrictEqual(c.status, { kind: 'failed', reason: 'cannot_connect' });
	assert.strictEqual(c.status, AXIS_CANNOT_CONNECT);
	assert.strictEqual(isUsable(c.status), false);
	assert.ok(Object.isFrozen(c) && Object.isFrozen(c.status));
	let fired = 0;
	c.onDidChangeStatus(() => fired++).dispose();
	const err = await c.request('axis.projects', 'list', {}).then(() => undefined, (e: unknown) => e);
	assert.ok(err instanceof AxisDaemonCallError);
	assert.strictEqual(err.code, 'unavailable');
	assert.strictEqual(c.status, AXIS_CANNOT_CONNECT, 'the status never changes');
	assert.strictEqual(fired, 0);
	assert.strictEqual(c.events, undefined, 'no event transport');
});
