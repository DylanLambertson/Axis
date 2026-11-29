// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Strict readers of `axis.files/1` replies (OS-14a; docs/design/files-contract.md), the renderer copies of the protocol's
// schemas in packages/protocol/src/files.ts. A reply that is not exactly the contract shape is dropped whole
// (`invalid_reply`); a value is never echoed. Only two fields pass free text on, both through the text readers R3 pins:
// an entry's `displayName` (cleaned for display) and a read's `text` (shown only in a <pre> as one text node). A symlink's
// target is never on the wire and never read here; a protected path's rule labels are checked and NOT passed on (only the
// flag reaches a caller; the read-only files module does not show it). A reply carries no echo of the request, so nothing
// in it can claim to be the answer to another target or path: each answer belongs to the one call that asked.

import { cleanDisplayText } from '../workspaces/displayText.js';
import { AxisDaemonCallError } from './axisDaemonClient.js';

/** The protocol's caps (packages/protocol/src/files.ts, pinned by test/packages/files-copies.test.mjs). An entry's `name` is
 * read a little more loosely than the protocol's name schema (it takes `.git`, say): it is only sent back, and the daemon
 * checks every path it is sent. */
export const AXIS_FILES_PAGE = 500;
export const AXIS_FILES_DISPLAY_NAME = 255;
export const AXIS_FILES_TEXT_BYTES = 262_144;
export const AXIS_FILES_RULE_LABEL = 64;
export const AXIS_FILES_RULES = 4;
const MAX_RULES = AXIS_FILES_RULES;
const MAX_SIZE = Number.MAX_SAFE_INTEGER;
const KINDS = ['file', 'dir', 'symlink', 'other'] as const;
const VERSION = /^[0-9a-f]{64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
export const AXIS_FILES_CURSOR = /^f1\.[0-9a-f]{32}\.[0-9a-f]{16}\.[A-Za-z0-9_-]{0,1366}$/;
const CURSOR = AXIS_FILES_CURSOR;
/** An entry name the module may send back as a later path segment: no separator, no control, format or line separator. */
const SEGMENT = /^(?!\.\.?$)[^/\\\p{Cc}\p{Cf}\u2028\u2029]{1,255}$/u;

export type AxisFilesKind = (typeof KINDS)[number];

export interface IAxisFilesEntry {
	/** The name to send back in a path, or null when the daemon cannot address it (then only `displayName` is shown). */
	readonly name: string | null;
	readonly displayName: string;
	readonly kind: AxisFilesKind;
	readonly size?: number;
	readonly executable?: boolean;
	/** For a symlink only: its target leaves the root or dangles. The target itself is never known here. */
	readonly escapes?: boolean;
	readonly sensitive: boolean;
	readonly protectedPath: boolean;
}

export interface IAxisFilesList {
	readonly entries: readonly IAxisFilesEntry[];
	readonly nextCursor?: string;
}

export interface IAxisFilesStat {
	readonly kind: AxisFilesKind;
	readonly size: number;
	readonly executable: boolean;
	readonly version: string;
	readonly sensitive: boolean;
	readonly protectedPath: boolean;
	readonly targetInside?: boolean;
}

export type IAxisFilesRead =
	| { readonly kind: 'text'; readonly text: string; readonly size: number; readonly complete: boolean; readonly suspicious: boolean; readonly version: string; readonly contentDigest?: string }
	| { readonly kind: 'binary'; readonly size: number; readonly version: string };

function invalid(): never {
	throw new AxisDaemonCallError('invalid_reply');
}

type Record_ = Readonly<Record<string, unknown>>;

function record(value: unknown, allowed: readonly string[], required: readonly string[]): Record_ {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return invalid();
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		return invalid();
	}
	const keys = Object.keys(value);
	if (keys.some(key => !allowed.includes(key)) || required.some(key => !keys.includes(key))) {
		return invalid();
	}
	return value as Record_;
}

function array(value: unknown, max: number): readonly unknown[] {
	return Array.isArray(value) && value.length <= max ? value : invalid();
}

function text(value: unknown, max: number): string {
	return typeof value === 'string' && value.length <= max ? value : invalid();
}

function bool(value: unknown): boolean {
	return typeof value === 'boolean' ? value : invalid();
}

function count(value: unknown): number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SIZE ? value : invalid();
}

function oneOf<T extends string>(value: unknown, set: readonly T[]): T {
	return typeof value === 'string' && (set as readonly string[]).includes(value) ? value as T : invalid();
}

function match(value: unknown, pattern: RegExp): string {
	return typeof value === 'string' && pattern.test(value) ? value : invalid();
}

function nullable<T>(value: unknown, read: (v: unknown) => T): T | null {
	return value === null ? null : read(value);
}

/** The protected flag, with its rule labels checked and dropped: they must be at most 4 strings of at most 64 characters. */
function readProtectedFlag(r: Record_): boolean {
	const rules = array(r.protectedRules, MAX_RULES);
	if (rules.some(l => typeof l !== 'string' || l.length > AXIS_FILES_RULE_LABEL)) {
		return invalid();
	}
	const flag = bool(r.protectedPath);
	if (flag !== rules.length > 0) {
		return invalid();
	}
	return flag;
}

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

function readFilesEntry(value: unknown): IAxisFilesEntry {
	const e = record(value, ['name', 'displayName', 'addressable', 'kind', 'size', 'executable', 'escapes', 'sensitive', 'protectedPath', 'protectedRules'], ['name', 'displayName', 'addressable', 'kind', 'sensitive', 'protectedPath', 'protectedRules']);
	const kind = oneOf(e.kind, KINDS);
	if (bool(e.addressable) !== (e.name !== null)) {
		invalid();
	}
	if (kind !== 'file' && (e.size !== undefined || e.executable !== undefined)) {
		invalid();
	}
	if ((kind === 'symlink') !== (e.escapes !== undefined)) {
		invalid();
	}
	return {
		name: nullable(e.name, v => match(v, SEGMENT)),
		displayName: cleanDisplayText(text(e.displayName, AXIS_FILES_DISPLAY_NAME), AXIS_FILES_DISPLAY_NAME),
		kind,
		...(e.size !== undefined ? { size: count(e.size) } : {}),
		...(e.executable !== undefined ? { executable: bool(e.executable) } : {}),
		...(e.escapes !== undefined ? { escapes: bool(e.escapes) } : {}),
		sensitive: bool(e.sensitive),
		protectedPath: readProtectedFlag(e),
	};
}

/** `axis.files/1 list`: at most 500 entries, names unique, a cursor of the protocol's form. */
export function readFilesList(value: unknown): IAxisFilesList {
	const r = record(value, ['entries', 'nextCursor'], ['entries']);
	const entries = array(r.entries, AXIS_FILES_PAGE).map(readFilesEntry);
	const names = entries.map(e => e.name).filter((n): n is string => n !== null);
	if (new Set(names).size !== names.length) {
		invalid();
	}
	return {
		entries,
		...(r.nextCursor !== undefined ? { nextCursor: match(r.nextCursor, CURSOR) } : {}),
	};
}

/** `axis.files/1 stat`. */
export function readFilesStat(value: unknown): IAxisFilesStat {
	const r = record(value, ['kind', 'size', 'executable', 'version', 'sensitive', 'protectedPath', 'protectedRules', 'targetInside'], ['kind', 'size', 'executable', 'version', 'sensitive', 'protectedPath', 'protectedRules']);
	const kind = oneOf(r.kind, KINDS);
	if ((kind === 'symlink') !== (r.targetInside !== undefined)) {
		invalid();
	}
	return {
		kind,
		size: count(r.size),
		executable: bool(r.executable),
		version: match(r.version, VERSION),
		sensitive: bool(r.sensitive),
		protectedPath: readProtectedFlag(r),
		...(r.targetInside !== undefined ? { targetInside: bool(r.targetInside) } : {}),
	};
}

/** `axis.files/1 read`: text of at most 262,144 UTF-8 bytes (all of it when complete, with its digest), or binary. */
export function readFilesRead(value: unknown): IAxisFilesRead {
	// The kind decides the shape: read as an own data property only (a getter or an inherited kind is never consulted).
	const d = typeof value === 'object' && value !== null ? Object.getOwnPropertyDescriptor(value, 'kind') : undefined;
	const kind = d !== undefined && 'value' in d ? d.value : undefined;
	if (kind === 'binary') {
		const r = record(value, ['kind', 'size', 'version'], ['kind', 'size', 'version']);
		return { kind: 'binary', size: count(r.size), version: match(r.version, VERSION) };
	}
	const r = record(value, ['kind', 'text', 'size', 'complete', 'suspicious', 'version', 'contentDigest'], ['kind', 'text', 'size', 'complete', 'suspicious', 'version']);
	if (r.kind !== 'text') {
		invalid();
	}
	const body = text(r.text, AXIS_FILES_TEXT_BYTES);
	const size = count(r.size);
	const complete = bool(r.complete);
	if (utf8Bytes(body) > AXIS_FILES_TEXT_BYTES || complete !== (r.contentDigest !== undefined) || (complete && utf8Bytes(body) !== size)) {
		invalid();
	}
	return {
		kind: 'text',
		text: body,
		size,
		complete,
		suspicious: bool(r.suspicious),
		version: match(r.version, VERSION),
		...(r.contentDigest !== undefined ? { contentDigest: match(r.contentDigest, DIGEST) } : {}),
	};
}
