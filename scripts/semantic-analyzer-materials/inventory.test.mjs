import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
	linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
	inventoryExperimentalAnalyzer as measure, verifyExperimentalAnalyzer as verify,
} from './inventory.mjs';

function fresh(t) {
	const path = mkdtempSync(join(realpathSync.native(tmpdir()), 'virune-analyzer-'));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
}

function sample(t, reversed = false) {
	const root = fresh(t);
	const directory = join(root, 'node_modules', 'fixture');
	mkdirSync(directory, { recursive: true });
	const entries = [
		[join(root, 'analyzer.mjs'), 'throw Error("must never load")'],
		[join(root, 'package-lock.json'), '{}'],
		[join(directory, 'package.json'), '{"type":"module","exports":"./lib.js"}'],
		[join(directory, 'lib.js'), 'export const n = 1;'],
		[join(directory, 'bytes'), Buffer.of(255, 0, 1)],
	];
	for (const [path, data] of reversed ? entries.reverse() : entries) {
		writeFileSync(path, data, { flag: 'wx' });
		if (reversed) utimesSync(path, 1000, 1000);
	}
	return { root, directory };
}

const incomplete = { message: 'Incomplete experimental analyzer inventory.' };
const differs = { message: 'Analyzer materials differ from the trusted inventory.' };
const sha = value => createHash('sha256').update(value).digest('hex');

test('portable material order, exact file bytes and independent expected identity', t => {
	const a = sample(t);
	const b = sample(t, true);
	const observed = measure(a.root);
	const { inventory, inventorySha256 } = observed;
	assert.equal(inventorySha256, sha(JSON.stringify(inventory)));
	assert.equal(inventory.experimental, true);
	assert.equal(inventory.node.version, process.version);
	assert.ok(inventory.node.bytes > 0);
	assert.match(inventory.node.sha256, /^[a-f0-9]{64}$/u);
	assert.deepEqual(verify(b.root, inventorySha256), observed);
	assert.equal(JSON.stringify(observed).includes(a.root), false);
	const { directories, files, bytes } = inventory.materials;
	assert.deepEqual(directories, ['node_modules', 'node_modules/fixture']);
	assert.deepEqual(files.map(f => f.path), [
		'analyzer.mjs', 'node_modules/fixture/bytes', 'node_modules/fixture/lib.js',
		'node_modules/fixture/package.json', 'package-lock.json',
	]);
	assert.equal(bytes, files.reduce((n, f) => n + f.bytes, 0));
	assert.equal(files[1].sha256, sha(Buffer.of(255, 0, 1)));
	for (const invalid of [undefined, {}, observed, 'a'.repeat(63), 'A'.repeat(64)]) {
		assert.throws(() => verify(a.root, invalid), /trusted analyzer inventory digest/u);
	}
});

test('installed sources and resolution metadata matter even with an unchanged lock', t => {
	const { root, directory } = sample(t);
	const { inventorySha256 } = measure(root);
	writeFileSync(join(directory, 'lib.js'), 'export const n = 2;');
	assert.throws(() => verify(root, inventorySha256), differs);
	writeFileSync(join(directory, 'lib.js'), 'export const n = 1;');
	writeFileSync(join(directory, 'package.json'), '{"type":"commonjs","exports":"./lib.js"}');
	assert.throws(() => verify(root, inventorySha256), differs);
});

test('an exact image also notices non-code data, names and empty directories', t => {
	const { root, directory } = sample(t);
	const { inventorySha256 } = measure(root);
	const file = join(directory, 'bytes');
	const other = join(directory, 'renamed');
	renameSync(file, other);
	assert.throws(() => verify(root, inventorySha256), differs);
	renameSync(other, file);
	writeFileSync(file, Buffer.of(254, 0, 1));
	assert.throws(() => verify(root, inventorySha256), differs);
	writeFileSync(file, Buffer.of(255, 0, 1));
	mkdirSync(join(root, 'extra'));
	assert.throws(() => verify(root, inventorySha256), differs);
});

test('incomplete or excessive materials cannot return an inventory prefix', t => {
	const empty = fresh(t);
	assert.throws(() => measure(empty), incomplete);
	assert.throws(() => measure('.'), incomplete);
	assert.throws(() => measure(join(empty, 'missing')), incomplete);
	const { root, directory } = sample(t);
	assert.throws(() => measure(join(directory, 'bytes')), incomplete);
	truncateSync(join(directory, 'bytes'), 16 * 1024 * 1024 + 1);
	assert.throws(() => measure(root), incomplete);
	truncateSync(join(directory, 'bytes'), 16 * 1024 * 1024);
	assert.throws(() => measure(root), incomplete);
	const deep = sample(t);
	mkdirSync(join(deep.directory, ...Array(31).fill('a')), { recursive: true });
	assert.throws(() => measure(deep.root), incomplete);
});

test('links are outside this profile', { skip: process.platform === 'win32' }, t => {
	const outside = sample(t);
	const other = sample(t);
	symlinkSync(outside.root, join(other.root, 'other'), 'dir');
	assert.throws(() => measure(other.root), incomplete);
	assert.throws(() => measure(join(other.root, 'other')), incomplete);
	const dangling = sample(t);
	symlinkSync('absent', join(dangling.root, 'unresolved'));
	assert.throws(() => measure(dangling.root), incomplete);
	const linked = sample(t);
	linkSync(join(outside.directory, 'lib.js'), join(linked.root, 'shared'));
	assert.throws(() => measure(linked.root), incomplete);
});

test('unsupported and ambiguous names have source-free failures', { skip: process.platform !== 'linux' }, t => {
	for (const name of ['AUX.txt', 'tail.', 'a:b', 'source\nannotation', '名前', 'ANALYZER.mjs']) {
		const { root } = sample(t);
		writeFileSync(join(root, name), 'one');
		assert.throws(() => measure(root), incomplete);
	}
});

test('bound directory enumeration, including empty files', t => {
	const root = fresh(t);
	for (let i = 0; i < 4097; i++) writeFileSync(join(root, String(i)), '');
	assert.throws(() => measure(root), incomplete);
});
