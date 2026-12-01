// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The daemon client of a window that cannot connect: its private port to the preload could not be set up
// (docs/design/renderer-lockdown.md), so it never asks main for a connection. Not transient: no retry and no other path. The
// status is the closed `failed: cannot_connect` from the start, and every call fails `unavailable` without sending anything.

import { Event } from '../base/event.js';
import { AxisDaemonCallError, type AxisDaemonStatus, type IAxisDaemonClient } from './axisDaemonClient.js';

/** The fixed status of a window that cannot connect. */
export const AXIS_CANNOT_CONNECT: AxisDaemonStatus = Object.freeze({ kind: 'failed', reason: 'cannot_connect' });

/** A client that is down at once, for good: the status never changes and nothing is ever sent. */
export function axisCannotConnectClient(): IAxisDaemonClient {
	return Object.freeze({
		status: AXIS_CANNOT_CONNECT,
		onDidChangeStatus: Event.None,
		request: (): Promise<unknown> => Promise.reject(new AxisDaemonCallError('unavailable')),
	});
}
