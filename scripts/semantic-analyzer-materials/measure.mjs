// Reproduce exact image sensitivity on disposable, previously verified
// material copies. Do not load or run the modified modules.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
	existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withTemporaryExample } from './example.mjs';
import { inventoryExperimentalAnalyzer as measure } from './inventory.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Compare file selection only. Neither control is a production identity
// implementation. Runtime and all tool versions stay fixed across cases.
function views({ inventory, inventorySha256 }) {
	const { files } = inventory.materials;
	const original = path => [
		'scripts/bind-semantic-evidence.mjs', 'scripts/compare-semantic-evidence.mjs',
		'scripts/demo-semantic-evidence.mjs', 'scripts/semantic-compiled-identity.mjs', 'package-lock.json',
	].includes(path) || /^packages\/(?:compiler\/dist\/src|runtime\/dist\/src|stdlib\/dist)\/.*\.js$/u.test(path);
	return {
		reviewFiles: digest(files.filter(f => original(f.path))),
		jsAndJson: digest(files.filter(f => /\.(?:js|mjs|cjs|json)$/u.test(f.path))),
		full: inventorySha256,
	};
}

function applyOnce(root, sample, known) {
	// All original files and parent directories come from the initial
	// validated inventory. Every path must stay inside this temporary image.
	function path(key) {
		assert.ok(key.split('/').every(p => /^[A-Za-z0-9_.@+-]+$/u.test(p) && p !== '.' && p !== '..'));
		return join(root, key);
	}
	function vacant(key) {
		const dest = path(key);
		assert.ok(known.directories.includes(dirname(key).replaceAll('\\', '/')) && !existsSync(dest));
		return dest;
	}
	const { mode } = sample;
	if (mode === 'new' || mode === 'mkdir') {
		const p = vacant(sample.path);
		if (mode === 'new') writeFileSync(p, '\n', { flag: 'wx' });
		else mkdirSync(p);
		try {
			return measure(root);
		} finally {
			if (mode === 'new') unlinkSync(p);
			else rmdirSync(p);
		}
	}
	assert.ok(known.files.some(f => f.path === sample.path));
	const file = path(sample.path);
	if (mode === 'rename') {
		const target = vacant(sample.other);
		renameSync(file, target);
		try {
			return measure(root);
		} finally {
			renameSync(target, file);
		}
	}
	const bytes = readFileSync(file);
	try {
		if (mode === 'append') writeFileSync(file, Buffer.concat([bytes, Buffer.from(' ')]));
		else if (mode === 'rewrite') writeFileSync(file, bytes);
		else if (mode === 'mtime') utimesSync(file, 1000, 1000);
		else if (mode === 'remove') unlinkSync(file);
		else throw new Error('Unexpected case');
		return measure(root);
	} finally {
		writeFileSync(file, bytes);
	}
}

function replay(root) {
	const cases = JSON.parse(readFileSync(new URL('./drift-v1.json', import.meta.url)));
	const inputsSha256 = digest(cases);
	assert.equal(inputsSha256, '19aa31ee65e986e9203b932e427578e24a006e9c9f504ab5a502217d9ee59501');
	const initial = measure(root);
	const before = views(initial);
	const methods = Object.keys(before);
	const rows = cases.cases.map(sample => {
		const after = views(applyOnce(root, sample, initial.inventory.materials));
		const changes = methods.filter(method => before[method] !== after[method]);
		// The intended intervention defines the answer, independent of any of the hashes.
		const expected = !['rewrite', 'mtime'].includes(sample.mode);
		return { id: sample.id, expected, changes, after };
	});
	assert.deepEqual(measure(root), initial);
	const scores = {};
	for (const method of methods) {
		const score = scores[method] = { tp: 0, fp: 0, fn: 0, tn: 0 };
		for (const { expected, changes } of rows) {
			const hit = changes.includes(method);
			score[expected ? (hit ? 'tp' : 'fn') : (hit ? 'fp' : 'tn')]++;
		}
	}
	return { experimental: true, schemaVersion: 1, inputsSha256, before, scores, rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	if (process.argv.length !== 2) throw new Error('This benchmark takes no arguments.');
	process.stdout.write(JSON.stringify(withTemporaryExample(replay)) + '\n');
}
