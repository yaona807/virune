// Optional one-task reproduction. Only for a separately trusted Linux
// checkout, immutable build, private temporary directory and offline host.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import observations from './observations.json' with { type: 'json' };
import { localGit } from './local-git.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const index = Number(process.argv[2]);
assert(process.argv.length === 3 && Number.isSafeInteger(index) && String(index) === process.argv[2]
	&& index >= 0 && index < observations.tasks.length);
const [left, right, expected] = observations.tasks[index];
const git = localGit();

function prepare(directory, state) {
	const { commits, sha256 } = observations.states[state];
	const inputs = new Map();
	const prefix = 'selfhost/mvp/';
	let size = 0;
	for (const [path, [mode, blob]] of git.inventory(commits[0])) {
		if (!path.startsWith(prefix)) continue;
		const name = path.slice(prefix.length);
		if (name !== 'virune.json' && !(name.startsWith('src/') && name.endsWith('.virune'))) continue;
		assert(mode === '100644' && (name === 'virune.json' || /^src\/[a-z0-9.-]+\.virune$/u.test(name)));
		const data = git.blob(blob);
		size += data.length;
		assert(inputs.size < 100 && data.length <= 524288 && size < 4 * 1024 * 1024);
		inputs.set(name, data);
	}
	const hashes = Object.fromEntries([...inputs.keys()].sort().map(name => [name, hash(inputs.get(name))]));
	assert.equal(hashes['virune.json'], observations.manifestSha256);
	assert.equal(hash(JSON.stringify(hashes)), sha256);
	mkdirSync(directory, { mode: 0o700 });
	mkdirSync(join(directory, 'src'), { mode: 0o700 });
	for (const [name, data] of inputs) writeFileSync(join(directory, name), data, { flag: 'wx', mode: 0o600 });
	return hashes;
}

function run(directory) {
	const files = { base: prepare(join(directory, 'a'), left), head: prepare(join(directory, 'b'), right) };
	const grants = ['scripts', 'node_modules', 'packages'].map(path => join(root, path));
	const child = spawnSync(process.execPath, [
		'--permission', '--no-addons', '--disallow-code-generation-from-strings', '--disable-proto=throw',
		'--max-old-space-size=2048', ...[...grants, directory].map(dir => '--allow-fs-read=' + dir),
		fileURLToPath(new URL('./probe-worker.mjs', import.meta.url)), directory,
	], { cwd: root, env: {}, timeout: 240_000, maxBuffer: 2 ** 20, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
	assert(!child.error && child.status === 0 && !child.stderr.length);
	const wire = child.stdout;
	assert(wire.at(-1) === 10 && hash(wire.subarray(0, -1)) === expected);
	const facts = JSON.parse(wire);
	for (const side of ['base', 'head']) {
		const paths = facts.experimentalCheckedSourceClosure[side];
		assert(paths.length && hash(JSON.stringify(paths)) === facts.sourceSha256[side]);
		assert(facts.experimentalProjectConfiguration[side].manifestSha256 === files[side]['virune.json']);
		for (const [path, digest] of paths) assert(files[side][path] === digest);
	}
	return wire;
}

const directory = mkdtempSync(join(tmpdir(), 'virune-candidate-'));
try {
	const verified = run(directory);
	process.stdout.write(verified);
} catch {
	process.stderr.write('Incomplete or inconsistent experimental project replay.\n');
	process.exitCode = 1;
} finally {
	rmSync(directory, { recursive: true, force: true });
}
