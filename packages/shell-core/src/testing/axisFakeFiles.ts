// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A recorded workspace tree for the fake daemon's `axis.files/1` (OS-14a), test and development only: folders, a long text
// file, a binary file, a text file over the read ceiling, a sensitive file, a symlink inside and one escaping the root, a
// special file, hostile names and a folder of several pages. Replies are built from the request's params, in exactly the
// shape `@axis/protocol` accepts (checked by test/testing/axisFakeDaemon.test.ts), so the files module is driven through
// the shell's own readers and the core's checks.

import { AxisDaemonCallError } from '../daemon/axisDaemonClient.js';
import { AXIS_SHELL_CONTRACTS } from '../daemon/axisDaemonReconnect.js';

/** The shell's contracts without `axis.files`: a daemon whose welcome does not offer it (the service off Linux today). */
export const AXIS_FAKE_CONTRACTS_WITHOUT_FILES: readonly string[] = Object.freeze(AXIS_SHELL_CONTRACTS.map(c => c.id).filter(id => id !== 'axis.files'));

type Node =
	| { readonly kind: 'dir'; readonly children: Readonly<Record<string, Node>> }
	| { readonly kind: 'file'; readonly text?: string; readonly binarySize?: number; readonly cutSize?: number; readonly sensitive?: boolean }
	| { readonly kind: 'symlink'; readonly escapes: boolean }
	| { readonly kind: 'other' };

/** Entries a page holds: small, so a folder of 23 entries is three pages. */
export const AXIS_FAKE_FILES_PAGE = 10;
/** The hostile entry's name: markup a careless view would render. Sent back to open it; shown only as cleaned text. */
export const AXIS_FAKE_HOSTILE_NAME = '<img src=x onerror=alert(1)>.md';

const LONG = Array.from({ length: 1200 }, (_, i) => `${String(i + 1).padStart(4, ' ')}  const line${i} = compute(${i}); // <b>not markup</b>`).join('\n');

const TREE: Node = {
	kind: 'dir',
	children: {
		'README.md': { kind: 'file', text: '# Billing service\n\nRead only here. <script>alert(1)</script> stays text.\n' },
		src: {
			kind: 'dir',
			children: {
				'proration.ts': { kind: 'file', text: 'export function prorate(days: number, total: number): number {\n\treturn Math.round((total * days) / 30);\n}\n' },
				'long.ts': { kind: 'file', text: LONG },
				lib: { kind: 'dir', children: { 'util.ts': { kind: 'file', text: 'export const id = <T,>(x: T): T => x;\n' } } },
			},
		},
		'logo.png': { kind: 'file', binarySize: 48_213 },
		'dump.sql': { kind: 'file', cutSize: 9_437_184 },
		'.env': { kind: 'file', sensitive: true },
		'current': { kind: 'symlink', escapes: false },
		'outside': { kind: 'symlink', escapes: true },
		'events.fifo': { kind: 'other' },
		[AXIS_FAKE_HOSTILE_NAME]: { kind: 'file', text: 'The file behind a hostile name.\n' },
		many: { kind: 'dir', children: Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`item-${String(i + 1).padStart(2, '0')}.txt`, { kind: 'file', text: `item ${i + 1}\n` } as Node])) },
	},
};

const hex = (n: number, width: number): string => n.toString(16).padStart(width, '0').slice(-width);
const VERSION = 'a'.repeat(64);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const bytes = (s: string): number => new TextEncoder().encode(s).length;
/** A cursor of the protocol's form whose key holds the next offset. */
const cursorOf = (offset: number): string => `f1.${'c'.repeat(32)}.${hex(offset, 16)}.o${offset}`;
const offsetOf = (cursor: unknown): number => (typeof cursor === 'string' ? Number(/\.o(\d+)$/.exec(cursor)?.[1] ?? NaN) : 0);

function at(path: unknown): Node | undefined {
	if (typeof path !== 'string') {
		return undefined;
	}
	let node: Node | undefined = TREE;
	for (const seg of path === '' ? [] : path.split('/')) {
		node = node?.kind === 'dir' && Object.hasOwn(node.children, seg) ? node.children[seg] : undefined;
	}
	return node;
}

function notFound(): never {
	throw new AxisDaemonCallError('E_NOT_FOUND');
}

function entry(name: string, node: Node): Record<string, unknown> {
	const base = { name, displayName: name, addressable: true, kind: node.kind, sensitive: node.kind === 'file' && node.sensitive === true, protectedPath: false, protectedRules: [] as string[] };
	if (node.kind === 'file') {
		return { ...base, size: node.text !== undefined ? bytes(node.text) : (node.binarySize ?? node.cutSize ?? 0), executable: false };
	}
	return node.kind === 'symlink' ? { ...base, escapes: node.escapes } : base;
}

/** `axis.files/1 list`: a folder's entries, folders first, a page at a time; an unaddressable entry closes the root. */
export function fakeFilesList(params: Readonly<Record<string, unknown>>): unknown {
	const node = at(params.path);
	if (node?.kind !== 'dir') {
		return notFound();
	}
	const names = Object.keys(node.children).sort((a, b) => Number(node.children[b]!.kind === 'dir') - Number(node.children[a]!.kind === 'dir') || (a < b ? -1 : 1));
	const all = names.map(n => entry(n, node.children[n]!));
	// A name that cannot be sent back (it held a control character): shown cleaned, never opened.
	if (params.path === '') {
		all.push({ name: null, displayName: 'bad�name�.txt', addressable: false, kind: 'file', size: 3, executable: false, sensitive: false, protectedPath: false, protectedRules: [] });
	}
	const from = offsetOf(params.cursor);
	if (!Number.isInteger(from) || from < 0 || from > all.length) {
		return notFound();
	}
	const page = all.slice(from, from + AXIS_FAKE_FILES_PAGE);
	return from + AXIS_FAKE_FILES_PAGE < all.length ? { entries: page, nextCursor: cursorOf(from + AXIS_FAKE_FILES_PAGE) } : { entries: page };
}

/** `axis.files/1 read`: a whole text file, binary, or the first bytes of a file over the ceiling; a sensitive file refused. */
export function fakeFilesRead(params: Readonly<Record<string, unknown>>): unknown {
	const node = at(params.path);
	if (node?.kind !== 'file') {
		return notFound();
	}
	if (node.sensitive === true) {
		throw new AxisDaemonCallError('E_CONFLICT');
	}
	if (node.binarySize !== undefined) {
		return { kind: 'binary', size: node.binarySize, version: VERSION };
	}
	if (node.cutSize !== undefined) {
		return { kind: 'text', text: '-- first part only\n', size: node.cutSize, complete: false, suspicious: false, version: VERSION };
	}
	const text = node.text ?? '';
	return { kind: 'text', text, size: bytes(text), complete: true, suspicious: false, version: VERSION, contentDigest: DIGEST };
}
