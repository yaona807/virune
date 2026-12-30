import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const stage = join(root, '.test-tmp', 'omission-v1');
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const corpusBytes = readFileSync(new URL('./pairs.json', import.meta.url));
export const corpusSha256 = sha(corpusBytes);
export const { pairs, manifestSha256 } = JSON.parse(corpusBytes);
export const pathPattern = /^src\/[a-z0-9-]+\.virune$/u;

export function digest(files) {
	return sha([...files.keys()].sort().map(path => sha(files.get(path)) + '  ' + path + '\n').join(''));
}

export function verify(files, binding) {
	assert.equal(sha(files.get('virune.json')), manifestSha256);
	assert.equal(digest(files), binding.inputs);
	assert.equal([...files.values()].reduce((n, text) => n + Buffer.byteLength(text), 0), binding.bytes);
}

export function directory(pair, side) {
	return join(stage, String(pair.pr), side);
}

// Require a private, immutable staging tree. Bind the type, size and
// bounded read to one descriptor, refusing a link in the final component.
export function readRegular(file, left) {
	const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
	assert(O_NOFOLLOW && O_NONBLOCK, 'This study requires no-follow and nonblocking opens');
	const fd = openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	try {
		const st = fstatSync(fd);
		assert(st.isFile() && st.nlink === 1 && st.size <= left);
		const buffer = Buffer.alloc(st.size + 1);
		let length = 0;
		while (length < buffer.length) {
			const count = readSync(fd, buffer, length, buffer.length - length, null);
			if (!count) break;
			length += count;
		}
		assert.equal(length, st.size);
		return buffer.subarray(0, length);
	} finally {
		closeSync(fd);
	}
}

export function readState(pair, side) {
	const dir = directory(pair, side);
	for (const path of [join(root, '.test-tmp'), stage, join(stage, String(pair.pr)), dir, join(dir, 'src')]) {
		assert(lstatSync(path).isDirectory());
	}
	assert.deepEqual(readdirSync(dir).sort(), ['src', 'virune.json']);
	const paths = readdirSync(join(dir, 'src')).map(name => 'src/' + name);
	assert(paths.length <= 100 && paths.every(path => pathPattern.test(path)));
	const files = new Map();
	let left = pair[side].bytes;
	for (const path of ['virune.json', ...paths.sort()]) {
		const bytes = readRegular(join(dir, path), left);
		left -= bytes.length;
		files.set(path, new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(bytes));
	}
	verify(files, pair[side]);
	return files;
}

// One in-memory intervention. Retain the proposed manifest and all other files.
export function omit(old, proposed, path) {
	assert(pathPattern.test(path) && old.get(path) !== proposed.get(path));
	const files = new Map(proposed);
	if (old.has(path)) files.set(path, old.get(path));
	else files.delete(path);
	return files;
}
