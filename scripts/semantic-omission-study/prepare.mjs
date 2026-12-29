// Trusted complete local clone only. No checkout, external diff, textconv,
// working-tree filters, network fetch or execution of historical programs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { root, stage, pairs, pathPattern, directory, verify } from './inputs.mjs';

function git(args) {
	return execFileSync('git', args, {
		cwd: root, maxBuffer: 4 * 1024 * 1024, timeout: 15000, stdio: 'pipe',
		env: {
			PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
			GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
			GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
		},
	});
}
const strings = new Map();
function materialize(pair, side) {
	const commit = side === 'old' ? pair.base : pair.head;
	assert.match(commit, /^[0-9a-f]{40}$/u);
	const { tree } = pair[side];
	const meta = git(['ls-tree', commit, '--', 'selfhost/mvp']).toString();
	if (tree === null) {
		assert.equal(meta, '');
		return new Map();
	}
	assert.match(tree, /^[0-9a-f]{40}$/u);
	assert.equal(meta, '040000 tree ' + tree + '\tselfhost/mvp\n');
	const dir = directory(pair, side);
	const files = new Map();
	const records = git(['ls-tree', '-rz', tree]).toString().split('\0');
	assert.equal(records.pop(), '');
	for (const row of records) {
		const [object, path] = row.split('\t');
		if (path !== 'virune.json' && !(path.startsWith('src/') && path.endsWith('.virune') && !path.endsWith('.spec.virune'))) continue;
		assert(path === 'virune.json' || pathPattern.test(path));
		const [, blob] = /^100644 blob ([a-f0-9]{40})$/u.exec(object);
		if (!strings.has(blob)) {
			const bytes = git(['cat-file', 'blob', blob]);
			strings.set(blob, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
		}
		assert(!files.has(path));
		files.set(path, strings.get(blob));
	}
	verify(files, pair[side]);
	mkdirSync(dir);
	mkdirSync(join(dir, 'src'));
	for (const [path, text] of files) writeFileSync(join(dir, path), text, { flag: 'wx', mode: 0o600 });
	return files;
}

if (process.argv.length !== 2) throw new Error('The fixed study takes no input paths.');
const temp = join(root, '.test-tmp');
mkdirSync(temp, { recursive: true });
assert(lstatSync(temp).isDirectory());
mkdirSync(stage, { mode: 0o700 });
for (const pair of pairs) {
	assert(Number.isSafeInteger(pair.pr) && pair.pr > 0);
	mkdirSync(join(stage, String(pair.pr)));
	const old = materialize(pair, 'old');
	const proposed = materialize(pair, 'new');
	const changed = [...new Set([...old.keys(), ...proposed.keys()])]
		.filter(path => path !== 'virune.json' && old.get(path) !== proposed.get(path)).sort();
	assert.deepEqual(changed, pair.edits.map(([path]) => path));
}
console.log(JSON.stringify({ pairs: pairs.length, blobs: strings.size }));
