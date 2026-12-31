import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { IncrementalProjectBuilder } from '../src/project/incremental.js';
import { buildProject, ProjectBuildCache, type ProjectBuildResult, type ProjectHost } from '../src/project/project.js';

const root = resolve('virtual-project');
const config = resolve(root, 'virune.json');
const entry = resolve(root, 'src/main.virune');
const dependency = resolve(root, 'src/value.virune');
const main = 'import { value } from "./value.virune"\n\npub fn main() -> Unit {\n\tlet result: Int = value()\n}\n';
const value = 'pub fn value() -> Int => 1\n';

function products(result: ProjectBuildResult) {
	return { diagnostics: result.diagnostics, modules: result.modules.map(module => [
		module.source, module.diagnostics, module.outputPath, module.output,
	]) };
}

test('bounded sibling reads preserve sequential DFS, cycle and transient failure diagnostics', async () => {
	async function run(concurrentReads: boolean) {
		const imports = Array.from({ length: 15 }, (_, index) => `import { f${index} } from "./f${index}.virune"`);
		const source = [...imports];
		source.splice(1, 0, 'import { value } from "./value.virune"');
		const files = new Map([[config, '{}'], [entry, `${source.join('\n')}\n\npub fn main() -> Unit {\n\treturn Unit\n}\n`]]);
		for (let index = 0; index < imports.length; index++) {
			const nested = index === 0 ? 'import { value } from "./value.virune"\nimport { main } from "./main.virune"\n' : '';
			files.set(resolve(root, `src/f${index}.virune`), `${nested}pub fn f${index}() -> Int => ${index}\n`);
		}
		files.set(dependency, value);
		let attempts = 0, active = 0, peak = 0;
		const host: ProjectHost = { concurrentReads, async readFile(path) {
			peak = Math.max(peak, ++active);
			try {
				if (path === dependency && ++attempts === 1) throw new Error('transient');
				await new Promise<void>(done => setImmediate(done));
				return files.get(path)!;
			} finally { active--; }
		} };
		const result = await buildProject(root, { host, write: false });
		assert.equal(attempts, 2);
		assert.ok(result.diagnostics.some(item => item.code === 'L4002'));
		assert.equal(result.diagnostics.filter(item => item.code === 'L5001').length, 1);
		assert.ok(concurrentReads ? peak > 1 && peak <= 8 : peak === 1);
		return products(result);
	}
	assert.deepEqual(await run(true), await run(false));
});

test('complete snapshots reuse only unchanged sources; gaps, inputs and failed reads force discovery', async () => {
	const files = new Map([[config, '{}'], [entry, main], [dependency, value]]);
	const reads: string[] = [];
	const host: ProjectHost = { concurrentReads: true, async readFile(path) {
		if (path !== config) reads.push(path);
		if (!files.has(path)) throw new Error('unreadable');
		return files.get(path)!;
	} };
	const builder = new IncrementalProjectBuilder();
	let previous: object | undefined;
	async function check(expected: string[], changed: string[] = [], current = host) {
		reads.length = 0;
		const token = {};
		const sourceSnapshot = { token, changed, ...(previous ? { previous } : {}) };
		const result = await builder.build(root, { write: false, host: current, sourceSnapshot });
		assert.deepEqual(reads, expected);
		const fresh = await buildProject(root, { write: false, host: current });
		assert.deepEqual(products(result), products(fresh));
		previous = token;
	}
	const all = [entry, dependency];
	await check(all);
	await check([]);
	files.set(dependency, 'pub fn value() -> String => "text"\n');
	await check([dependency], [dependency]);
	files.set(dependency, value);
	previous = {}; // notification gap
	await check(all);
	files.set(config, '{"sourceMap":false}');
	await check(all, [config]);
	files.delete(dependency);
	await check([dependency], [dependency]);
	files.set(dependency, value);
	await check(all, [dependency]);
	await check(all, [], { ...host });
	files.set(dependency, 'pub fn value() -> Int => 3\n');
	reads.length = 0;
	await builder.build(root, { host, write: false });
	assert.deepEqual(reads, all);
});

test('late completion and thrown builds cannot publish staged modules or snapshot tokens', async () => {
	const builder = new IncrementalProjectBuilder();
	let release!: (text: string) => void;
	const blocked = new Promise<string>(done => { release = done; });
	let started!: () => void;
	const waiting = new Promise<void>(done => { started = done; });
	const old = builder.build(root, { write: false, host: { async readFile(path) {
		if (path === config) return '{}';
		started();
		return blocked;
	} } });
	await waiting;
	let text = value;
	const host = { async readFile(path: string) { return path === config ? '{}' : text; } };
	const token = {};
	const current = await builder.build(root, { host, write: false, sourceSnapshot: { token, changed: [] } });
	release('pub fn stale() -> Int => 0\n');
	await old;
	text = 'pub fn stale() -> Int => 2\n';
	await assert.rejects(builder.build(root, { host, write: false, onProfile() { throw new Error('abort'); } }), /abort/u);
	text = value;
	const next = await builder.build(root, { host, write: false, sourceSnapshot: { previous: token, token: {}, changed: [] } });
	assert.equal(next.modules[0], current.modules[0]);
});

test('snapshot reads require the last completed entry and exact private text', async () => {
	const files = new Map([[config, '{}'], [entry, main], [dependency, value]]);
	const reads: string[] = [];
	const host: ProjectHost = { async readFile(path) {
		if (path !== config) reads.push(path);
		if (!files.has(path)) throw new Error('unreadable');
		return files.get(path)!;
	} };
	const cache = new ProjectBuildCache();
	let previous: object | undefined;
	async function build() {
		reads.length = 0;
		const token = {};
		const result = await buildProject(root, {
			host, write: false, incrementalCache: cache,
			sourceSnapshot: { token, changed: [], ...(previous ? { previous } : {}) },
		});
		previous = token;
		return result;
	}
	const initial = await build();
	assert.deepEqual(reads, [entry, dependency]);
	await build();
	assert.deepEqual(reads, []);

	// The host has not changed. The caller replaced the cached entry.
	const original = cache.get(dependency)!;
	cache.set(dependency, { ...original, parsed: { ...original.parsed, source: { ...original.parsed.source, text: 'invalid' } } });
	const repaired = await build();
	assert.deepEqual(reads, [dependency]);
	assert.deepEqual(products(repaired), products(initial));

	// The same entry identity cannot vouch for a mutated SourceFile.
	Object.assign(cache.get(dependency)!.parsed.source, { text: 'invalid' });
	const recovered = await build();
	assert.deepEqual(reads, [dependency]);
	const fresh = await buildProject(root, { host, write: false });
	assert.deepEqual(products(recovered), products(fresh));
	await build();
	assert.deepEqual(reads, []);
});

test('a snapshot committed by another compiler cannot validate an older entry', async () => {
	const cache = new ProjectBuildCache();
	const files = new Map([[config, '{}'], [entry, main], [dependency, value]]);
	const reads: string[] = [];
	const host: ProjectHost = { async readFile(path) {
		if (path !== config) reads.push(path);
		if (!files.has(path)) throw new Error('unreadable');
		return files.get(path)!;
	} };
	const options = { host, write: false, incrementalCache: cache };
	const first = {};
	await buildProject(root, { ...options, sourceSnapshot: { token: first, changed: [] } });
	const saved = cache.get(dependency)!;
	const other = await import(new URL('../src/project/project.js?other-snapshot', import.meta.url).href) as typeof import('../src/project/project.js');
	files.set(dependency, 'pub fn value() -> Int => 2\n');
	const second = {};
	const current = await other.buildProject(root, { ...options, sourceSnapshot: { token: second, previous: first, changed: [dependency] } });
	cache.set(dependency, saved);
	reads.length = 0;
	const recovered = await buildProject(root, { ...options, sourceSnapshot: { token: {}, previous: second, changed: [] } });
	assert.deepEqual(reads, [entry, dependency]);
	assert.deepEqual(products(recovered), products(current));
});
