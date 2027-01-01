import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hosts = ['serial', 'io2', 'io4', 'io8', 'standard'];
const rounds = 5;

if (process.argv[2] === '--sample') {
	const [, , , project, size, shape, host] = process.argv;
	console.log(JSON.stringify(await sample(project, Number(size), shape, host)));
} else {
	const results = [];
	for (const size of [100, 500, 1000]) {
		for (const shape of ['star', 'chain', 'shared']) {
			results.push(await compare(size, shape));
		}
	}
	console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, rounds, hosts, results }));
}

async function compare(size, shape) {
	const project = await fs.mkdtemp(join(tmpdir(), 'virune-cold-'));
	try {
		await fixture(project, size, shape);
		const groups = new Map();
		let reference;
		for (let round = 0; round < rounds; round++) {
			for (let position = 0; position < hosts.length; position++) {
				const host = hosts[(round + position) % hosts.length];
				const args = [import.meta.filename, '--sample', project, String(size), shape, host];
				const pair = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
				for (const state of ['first', 'warm']) {
					const { fingerprint, ...metrics } = pair[state];
					if (round === 0 && host === 'serial' && state === 'first') reference = fingerprint;
					assert.deepEqual(fingerprint, reference, `${size}/${shape}/${round}/${host}/${state} differs from serial`);
					const key = `${host}/${state}`;
					if (!groups.has(key)) groups.set(key, []);
					groups.get(key).push(metrics);
				}
			}
		}
		return { size, shape, summaries: Object.fromEntries(Array.from(groups, ([key, rows]) => [key, summarize(rows)])) };
	} finally {
		await fs.rm(project, { recursive: true, force: true });
	}
}

async function fixture(project, size, shape) {
	const src = join(project, 'src');
	await fs.mkdir(src);
	await fs.writeFile(join(project, 'virune.json'), JSON.stringify({ sourceMap: false, sourcesContent: false }));
	const branches = Math.floor(Math.sqrt(size));
	for (let index = 0; index < size; index++) {
		const dependencies = [];
		if (shape === 'star' && index === 0) {
			for (let i = 1; i < size; i++) dependencies.push(i);
		} else if (shape === 'chain' && index + 1 < size) {
			dependencies.push(index + 1);
		} else if (shape === 'shared' && index === 0) {
			for (let i = 1; i <= branches; i++) dependencies.push(i);
		} else if (shape === 'shared' && index <= branches) {
			// All branches import one common leaf and a disjoint stripe of private leaves.
			dependencies.push(branches + 1);
			for (let i = branches + 1 + index; i < size; i += branches) dependencies.push(i);
		}
		const imports = dependencies.map(i => `import { value${i} } from "./module${i}.virune"`);
		const body = index === 0 ? 'pub fn main() -> Unit {\n\treturn Unit\n}' : `pub fn value${index}() -> Int => ${index}`;
		await fs.writeFile(join(src, index === 0 ? 'main.virune' : `module${index}.virune`), [...imports, body, ''].join('\n'));
	}
}

async function sample(project, size, shape, name) {
	const { IncrementalProjectBuilder } = await import('../packages/compiler/dist/src/experimental-api.js');
	const limit = name.startsWith('io') ? Number(name.slice(2)) : Infinity;
	const original = fs.readFile;
	let reads, active, peak;
	const waiting = [];
	// Process-local instrumentation also covers the compiler's default Node host.
	// Transfer the active slot directly to the next waiter so it cannot be stolen.
	fs.readFile = async (path, options) => {
		if (!path.endsWith('.virune')) return original(path, options);
		if (active === limit) await new Promise(resolve => waiting.push(resolve));
		else active++;
		reads++;
		peak = Math.max(peak, active);
		try {
			return await original(path, options);
		} finally {
			if (waiting.length) waiting.shift()();
			else active--;
		}
	};
	syncBuiltinESMExports();
	assert.equal(readFile, fs.readFile);
	const host = name === 'standard' ? undefined : {
		concurrentReads: name !== 'serial', readFile: path => readFile(path, 'utf8'),
	};

	async function build() {
		reads = active = peak = 0;
		const builder = new IncrementalProjectBuilder();
		let profile;
		const options = { host, write: false, sourceSnapshot: { token: {}, changed: [] }, onProfile: value => { profile = value; } };
		const start = performance.now();
		const result = await builder.build(project, options);
		const totalMs = performance.now() - start;
		assert.equal(active, 0);
		assert.equal(reads, size);
		assert.equal(profile.sourceReads, size);
		for (const phase of ['configMs', 'discoveryMs', 'interfacesMs', 'checkEmitMs']) {
			assert.ok(Number.isFinite(profile[phase]) && profile[phase] >= 0, phase);
		}
		assert.ok(peak <= Math.min(limit, 8));
		if (name === 'serial' || shape === 'chain') assert.equal(peak, 1);
		else assert.ok(peak > 1);
		assert.equal(result.modules.length, size);
		assert.equal(result.stats.emittedModules, size);
		assert.deepEqual(result.diagnostics.filter(d => d.severity === 'error'), []);
		const fingerprint = {
			order: digest(result.modules.map(m => [m.source.path, m.source.id])),
			outputs: digest(result.modules.map(m => [m.outputPath, m.output])),
			diagnostics: digest([result.diagnostics, result.modules.map(m => m.diagnostics)]),
		};
		return { fingerprint, totalMs, ...profile, reads, peak };
	}
	return { first: await build(), warm: await build() };
}

function digest(value) {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function summarize(rows) {
	assert.equal(rows.length, rounds);
	return Object.fromEntries(Object.keys(rows[0]).map(key => {
		const sorted = rows.map(row => row[key]).sort((a, b) => a - b);
		assert.ok(sorted.every(Number.isFinite), key);
		const values = [sorted[0], sorted[Math.floor(rounds / 2)], sorted.at(-1)];
		return [key, values.map(value => Number(value.toFixed(3)))];
	}));
}
