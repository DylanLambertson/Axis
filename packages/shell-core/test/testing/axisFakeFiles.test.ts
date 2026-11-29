// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-14a: the fake daemon's files tree answers in exactly the shape @axis/protocol accepts and the shell's readers read,
// for every folder, every page and every file of it; a sensitive file is refused, and a missing path is E_NOT_FOUND.
import assert from 'node:assert';
import { suite, test } from 'node:test';
import { contracts } from '@axis/protocol';
import { AxisDaemonCallError } from '../../src/daemon/axisDaemonClient.js';
import { readFilesList, readFilesRead } from '../../src/daemon/axisFilesReplies.js';
import { AXIS_FAKE_FILES_PAGE, AXIS_FAKE_HOSTILE_NAME } from '../../src/testing/index.js';
import { fakeFilesList, fakeFilesRead } from '../../src/testing/axisFakeFiles.js';

const target = { workspaceId: 'ws-proration' };
const list = contracts['axis.files/1']!['list']!;
const read = contracts['axis.files/1']!['read']!;
const code = (f: () => unknown): string => {
	try {
		f();
		return 'answered';
	} catch (e) {
		return e instanceof AxisDaemonCallError ? e.code : 'other';
	}
};

/** Every page of a folder, each checked against the protocol and the reader. */
function pages(path: string): ReturnType<typeof readFilesList>[] {
	const out = [];
	let cursor: string | undefined;
	do {
		const params = cursor === undefined ? { target, path } : { target, path, cursor };
		assert.ok(list.request.safeParse(params).success, JSON.stringify(params));
		const reply = fakeFilesList(params);
		const parsed = list.response.safeParse(reply);
		assert.ok(parsed.success, `${path}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`);
		const page = readFilesList(reply);
		out.push(page);
		cursor = page.nextCursor;
	} while (cursor !== undefined);
	return out;
}

suite('Axis fake files tree (OS-14a)', () => {
	test('every folder and file of the tree passes the protocol and the readers', () => {
		const seen: string[] = [];
		const visit = (path: string) => {
			for (const e of pages(path).flatMap(p => p.entries)) {
				if (e.name === null) {
					continue;
				}
				const child = path === '' ? e.name : `${path}/${e.name}`;
				seen.push(child);
				if (e.kind === 'dir') {
					visit(child);
				} else if (e.kind === 'file' && !e.sensitive) {
					assert.ok(read.request.safeParse({ target, path: child }).success, child);
					const reply = fakeFilesRead({ target, path: child });
					assert.ok(read.response.safeParse(reply).success, child);
					readFilesRead(reply);
				}
			}
		};
		visit('');
		for (const p of ['README.md', 'src/long.ts', 'src/lib/util.ts', 'logo.png', 'dump.sql', '.env', 'outside', 'current', 'events.fifo', AXIS_FAKE_HOSTILE_NAME, 'many/item-23.txt']) {
			assert.ok(seen.includes(p), p);
		}
	});

	test('the root has every kind a view must handle, and a folder of several pages', () => {
		const root = pages('').flatMap(p => p.entries);
		const by = (n: string) => root.find(e => e.name === n)!;
		assert.strictEqual(by('outside').escapes, true);
		assert.strictEqual(by('current').escapes, false);
		assert.strictEqual(by('.env').sensitive, true);
		assert.strictEqual(by('events.fifo').kind, 'other');
		assert.deepStrictEqual(root.filter(e => e.name === null).map(e => e.displayName), ['bad�name�.txt']);
		assert.strictEqual(pages('many').length, Math.ceil(23 / AXIS_FAKE_FILES_PAGE));
		assert.deepStrictEqual(readFilesRead(fakeFilesRead({ target, path: 'logo.png' })), { kind: 'binary', size: 48_213, version: 'a'.repeat(64) });
		const cut = readFilesRead(fakeFilesRead({ target, path: 'dump.sql' }));
		assert.ok(cut.kind === 'text' && !cut.complete && cut.size > 262_144);
		const long = readFilesRead(fakeFilesRead({ target, path: 'src/long.ts' }));
		assert.ok(long.kind === 'text' && long.complete && long.text.split('\n').length === 1200);
	});

	test('a sensitive file is refused, a missing path or a bad cursor is E_NOT_FOUND, a folder is not read', () => {
		assert.strictEqual(code(() => fakeFilesRead({ target, path: '.env' })), 'E_CONFLICT');
		assert.strictEqual(code(() => fakeFilesRead({ target, path: 'nope.txt' })), 'E_NOT_FOUND');
		assert.strictEqual(code(() => fakeFilesRead({ target, path: 'src' })), 'E_NOT_FOUND');
		assert.strictEqual(code(() => fakeFilesList({ target, path: 'README.md' })), 'E_NOT_FOUND');
		assert.strictEqual(code(() => fakeFilesList({ target, path: 'many', cursor: `f1.${'c'.repeat(32)}.${'0'.repeat(16)}.o999` })), 'E_NOT_FOUND');
		assert.strictEqual(code(() => fakeFilesList({ target, path: 'src/../..' })), 'E_NOT_FOUND');
	});
});
