import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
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
		const file = join(dir, path);
		const st = lstatSync(file);
		assert(st.isFile() && st.nlink === 1 && st.size <= left);
		const bytes = readFileSync(file);
		assert.equal(bytes.length, st.size);
		left -= st.size;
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
