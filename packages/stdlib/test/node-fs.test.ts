import assert from 'node:assert/strict';
import fs, { type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeHandle, openHandle, readHandle, writeHandle } from '../src/node-fs.js';

async function fixture(t: TestContext) {
	const root = await fs.mkdtemp(join(tmpdir(), 'virune-close-'));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	const path = join(root, 'value.txt');
	await fs.writeFile(path, 'preserved');
	return path;
}

test('cancelled openings leave the file intact and never transfer a handle', async t => {
	const path = await fixture(t);
	for (const flags of ['w', 'w+', 'a', 'r']) {
		for (const before of [true, false]) {
			const controller = new AbortController();
			const reason = new Error('stopped');
			if (before) controller.abort(reason);
			const pending = openHandle(path, flags, controller);
			if (!before) controller.abort(reason);
			const result = await pending;
			if (result.$tag === 'Ok') await result.$values[0].close();
			assert.equal(await fs.readFile(path, 'utf8'), 'preserved', flags);
			assert.equal(result.$tag, 'Err', flags);
			assert.equal(result.$values[0].message, reason.message);
		}
	}
});

test('a native open that finishes after cancellation is closed before reporting the error', async t => {
	const path = await fixture(t);
	const controller = new AbortController();
	const nativeOpen = fs.open;
	let acquired: FileHandle | undefined;
	// Abort at the ownership boundary, without depending on filesystem timing.
	const intercept = t.mock.method(fs, 'open', async (...args: Parameters<typeof nativeOpen>) => {
		const handle = await nativeOpen(...args);
		if (args[0] === path) {
			acquired = handle;
			controller.abort(new Error('cancelled during open'));
		}
		return handle;
	});
	try {
		syncBuiltinESMExports();
		const result = await openHandle(path, 'r', controller);
		assert.ok(acquired);
		assert.equal(acquired.fd, -1);
		assert.equal(result.$tag, 'Err');
		assert.equal(result.$values[0].message, 'cancelled during open');
	} finally {
		intercept.mock.restore();
		syncBuiltinESMExports();
		await acquired?.close();
	}
});

test('cancellation prevents ordinary I/O but cannot prevent release', async t => {
	const path = await fixture(t);
	const controller = new AbortController();
	const opened = await openHandle(path, 'r+', controller);
	assert.equal(opened.$tag, 'Ok');
	const handle = opened.$values[0];
	try {
		controller.abort(new Error('cancelled'));
		assert.equal((await readHandle(handle, controller)).$tag, 'Err');
		assert.equal((await writeHandle(handle, 'changed', controller)).$tag, 'Err');
		assert.deepEqual(await closeHandle(handle, controller), { $tag: 'Ok', $values: [undefined] });
		assert.equal(handle.fd, -1);
		assert.equal(await fs.readFile(path, 'utf8'), 'preserved');
	} finally {
		await handle.close();
	}
});

test('close failures report the filesystem error even when the caller is cancelled', async t => {
	const path = await fixture(t);
	const handle = await fs.open(path);
	const failure = new Error('native close failed');
	const close = t.mock.method(handle, 'close', async () => { throw failure; });
	try {
		const result = await closeHandle(handle, { signal: AbortSignal.abort(new Error('stopped')) });
		assert.equal(close.mock.callCount(), 1);
		assert.equal(result.$tag, 'Err');
		assert.equal(result.$values[0].message, failure.message);
	} finally {
		close.mock.restore();
		await handle.close();
	}
});
