// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A fake project bridge (OS-9) for tests and the development build: it records every request and answers each one with a
// scripted outcome after a short delay, the way main answers through the preload. Never part of the production renderer.
import { type AxisOwnProjectAction, type AxisOwnProjectOutcome, type AxisOwnProjectRequest, type IAxisProjectBridge } from '../projects/axisOwnProjectActions.js';

export const AXIS_FAKE_PROJECT_OUTCOMES: Readonly<Record<AxisOwnProjectAction, AxisOwnProjectOutcome>> = Object.freeze({
	add: 'added_read_only',
	open: 'opened',
	trust: 'trusted',
	untrust: 'untrusted',
	status: 'status_read_only',
});

export class AxisFakeProjectBridge implements IAxisProjectBridge {
	readonly requests: AxisOwnProjectRequest[] = [];
	private readonly listeners = new Set<(data: unknown) => void>();

	constructor(private readonly outcomes: Partial<Record<AxisOwnProjectAction, AxisOwnProjectOutcome>> = {}, private readonly delayMs = 50) { }

	send(request: AxisOwnProjectRequest): void {
		this.requests.push(request);
		const outcome = this.outcomes[request.action] ?? AXIS_FAKE_PROJECT_OUTCOMES[request.action];
		setTimeout(() => this.answer({ nonce: request.nonce, outcome }), this.delayMs);
	}

	/** Delivers any value as main's answer (a test can send a forged, foreign or late one). */
	answer(data: unknown): void {
		for (const l of [...this.listeners]) {
			l(data);
		}
	}

	onAnswer(listener: (data: unknown) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}
