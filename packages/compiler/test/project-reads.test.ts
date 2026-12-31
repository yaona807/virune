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
	async function check(expected: string[], changed: string[] = [], current = host, visits = 2) {
		reads.length = 0;
		const token = {};
		const sourceSnapshot = { token, changed, ...(previous ? { previous } : {}) };
		const result = await builder.build(root, { write: false, host: current, sourceSnapshot, onProfile(profile) {
			assert.equal(profile.dfsVisits, visits);
			assert.equal(profile.sourceReads, expected.length);
		} });
		assert.deepEqual(reads, expected);
		const fresh = await buildProject(root, { write: false, host: current });
		assert.deepEqual(products(result), products(fresh));
		previous = token;
	}
	const all = [entry, dependency];
	await check(all);
	await check([], [], host, 0);
	await check([], [resolve(root, 'unknown.virune')]);
	await check(all, all);
	files.set(entry, `\n${main}`);
	await check([entry], [entry], host, 0);
	files.set(dependency, 'pub fn value() -> String => "text"\n');
	await check([dependency], [dependency], host, 0);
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

test('structural edits restore DFS order and shared dependencies without double counting the probe', async () => {
	const other = resolve(root, 'src/other.virune');
	const left = 'import { value } from "./value.virune"\n';
	const right = 'import { other } from "./other.virune"\n';
	const body = 'pub fn main() -> Unit {\n\treturn Unit\n}\n';
	const files = new Map([[config, '{}'], [dependency, value], [other, 'pub fn other() -> Int => 2\n']]);
	const host = { concurrentReads: true, async readFile(path: string) { return files.get(path)!; } };
	const builder = new IncrementalProjectBuilder();
	let previous = {};
	async function edit(path: string, text: string, visits: number, reads: number) {
		files.set(path, text);
		const token = {};
		const result = await builder.build(root, { host, write: false, sourceSnapshot: { previous, token, changed: [path] },
			onProfile(profile) {
				assert.equal(profile.sourceReads, reads);
				assert.equal(profile.dfsVisits, visits);
			} });
		previous = token;
		const fresh = await buildProject(root, { host, write: false });
		// Incremental FileIds stay stable when sibling order changes.
		const outputs = (build: ProjectBuildResult) => build.modules.map(m => [m.source.path, m.outputPath, m.output]);
		assert.deepEqual(outputs(result), outputs(fresh));
		assert.deepEqual(result.diagnostics, fresh.diagnostics);
		assert.equal(result.stats.parsedModules + result.stats.reusedParsedModules, fresh.modules.length);
		return result;
	}
	await edit(entry, left + body, 2, 2);
	await edit(entry, left + right + body, 3, 2);
	await edit(entry, right + left + body, 3, 1);
	assert.equal((await edit(entry, right + body, 2, 1)).stats.invalidatedModules, 1);
	await edit(entry, left + body, 2, 2);
	await edit(entry, left + right + body, 3, 2);
	await edit(other, left + 'pub fn other() -> Int => value()\n', 3, 1);
	await edit(other, left + 'pub fn other() -> Int => value() + 1\n', 0, 1);
	const cycle = 'import { main } from "./main.virune"\n' + value;
	assert.ok((await edit(dependency, cycle, 3, 1)).diagnostics.some(d => d.code === 'L4002'));
	await edit(dependency, value, 3, 1);
	const invalid = 'internal ' + left + right + 'record Secret { value: Int }\npub fn leak(x: Secret) -> Secret => x\n';
	const policy = await edit(entry, invalid, 3, 1);
	assert.deepEqual(policy.diagnostics.filter(d => ['L4019', 'L4010'].includes(d.code)).map(d => d.code), ['L4019', 'L4010']);
	await edit(entry, left + right + body, 3, 1);
	await edit(entry, left + right + 'pub fn broken(', 1, 1);
	await edit(entry, left + right + body, 3, 3);
});

test('shared leaf tables follow parse identity while re-exports replay diagnostics', async () => {
	const barrel = resolve(root, 'src/barrel.virune');
	const files = new Map([[config, '{}'], [dependency, value], [barrel, 'pub import { value } from "./value.virune"\n'],
		[entry, 'import { value as indirect } from "./barrel.virune"\n' + main]]);
	const host = { async readFile(path: string) { return files.get(path)!; } };
	const builder = new IncrementalProjectBuilder();
	async function check(hits: number) {
		const result = await builder.build(root, { host, write: false, onProfile(profile) {
			assert.equal(profile.reusedInterfaces, hits);
			assert.equal(profile.builtInterfaces, 3 - hits);
		} });
		assert.deepEqual(products(result), products(await buildProject(root, { host, write: false })));
		return result.diagnostics.filter(item => item.severity === 'error');
	}
	assert.deepEqual(await check(0), []);
	assert.deepEqual(await check(1), []);
	builder.invalidate(dependency);
	assert.deepEqual(await check(0), []);
	files.set(dependency, value.replace('pub', 'internal'));
	assert.ok((await check(0)).some(item => item.code === 'L4018'));
	assert.ok((await check(1)).some(item => item.code === 'L4018'));
	files.set(dependency, 'internal fn value() -> String => "changed"\n');
	assert.ok((await check(0)).some(item => item.message.includes('String') && item.message.includes('Int')));
	await check(1);
	files.set(dependency, value);
	assert.deepEqual(await check(0), []);
});

test('external imports keep traversing even with complete notifications', async () => {
	for (const source of ['import js { value } from "./value.virune"\n', 'import { value } from "missing"\n']) {
		const host = { async readFile(path: string) {
			if (path === config) return '{}';
			if (path === entry) return source;
			throw new Error('missing package');
		} };
		const builder = new IncrementalProjectBuilder();
		const token = {};
		await builder.build(root, { host, write: false, sourceSnapshot: { token, changed: [] } });
		const warm = await builder.build(root, { host, write: false, sourceSnapshot: { previous: token, token: {}, changed: [] },
			onProfile: profile => assert.equal(profile.dfsVisits, 1) });
		assert.deepEqual(products(warm), products(await buildProject(root, { host, write: false })));
	}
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
	const next = await builder.build(root, { host, write: false, sourceSnapshot: { previous: token, token: {}, changed: [] },
		onProfile(profile) {
			assert.equal(profile.dfsVisits, 0);
			assert.equal(profile.reusedInterfaces, 1);
		} });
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
	async function build(expectedVisits: number) {
		reads.length = 0;
		const token = {};
		const result = await buildProject(root, {
			host, write: false, incrementalCache: cache,
			sourceSnapshot: { token, changed: [], ...(previous ? { previous } : {}) },
			onProfile: profile => assert.equal(profile.dfsVisits, expectedVisits),
		});
		previous = token;
		return result;
	}
	const initial = await build(2);
	assert.deepEqual(reads, [entry, dependency]);
	await build(0);
	assert.deepEqual(reads, []);

	// The host has not changed. The caller replaced the cached entry.
	const original = cache.get(dependency)!;
	cache.set(dependency, { ...original, parsed: { ...original.parsed, source: { ...original.parsed.source, text: 'invalid' } } });
	const repaired = await build(2);
	assert.deepEqual(reads, [dependency]);
	assert.deepEqual(products(repaired), products(initial));

	// The same entry identity cannot vouch for a mutated SourceFile.
	Object.assign(cache.get(dependency)!.parsed.source, { text: 'invalid' });
	const recovered = await build(2);
	assert.deepEqual(reads, [dependency]);
	const fresh = await buildProject(root, { host, write: false });
	assert.deepEqual(products(recovered), products(fresh));
	await build(0);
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
	const recovered = await buildProject(root, { ...options, sourceSnapshot: { token: {}, previous: second, changed: [] },
		onProfile: profile => assert.equal(profile.dfsVisits, 2) });
	assert.deepEqual(reads, [entry, dependency]);
	assert.deepEqual(products(recovered), products(current));
});
