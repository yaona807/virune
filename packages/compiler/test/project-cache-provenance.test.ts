import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildProject, ProjectBuildCache, projectRuntimeModuleClosure } from '../src/project/project.js';

function fixture(root = resolve('virtual-project-cache')) {
	const entry = join(root, 'src/main.virune');
	const lib = join(root, 'src/lib.virune');
	const sources = new Map([
		[join(root, 'virune.json'), JSON.stringify({
			languageVersion: '1.0', platform: 'node', entry: 'src/main.virune',
			sourceDir: 'src', outDir: 'dist', target: 'es2022', sourceMap: true, sourcesContent: true,
		})],
		[entry, 'import { value } from "./lib.virune"\npub fn main() -> Int => value()\n'],
		[lib, 'pub fn value() -> Int => 19\n'],
	]);
	const host = { async readFile(path: string) {
		const text = sources.get(path);
		if (text === undefined) throw new Error('Missing virtual file ' + path);
		return text;
	} };
	const cache = new ProjectBuildCache();
	const options = { write: false, host, incrementalCache: cache };
	return { root, entry, lib, sources, cache, options };
}

test('a second compiler instance cannot reuse modules without its runtime dependency evidence', async () => {
	const { root, entry, lib, options } = fixture();
	await buildProject(root, options);
	const other = await import(new URL('../src/project/project.js?other', import.meta.url).href) as typeof import('../src/project/project.js');
	const rebuilt = await other.buildProject(root, options);
	assert.equal(rebuilt.stats.parsedModules, 2);
	assert.equal(rebuilt.stats.checkedModules, 2);
	assert.deepEqual(other.projectRuntimeModuleClosure(rebuilt, [entry]).map(module => module.source.path), [lib, entry]);
	const next = await other.buildProject(root, options);
	assert.equal(next.stats.reusedCheckedModules, 2);
	assert.equal(next.stats.reusedEmittedModules, 2);
	const back = await buildProject(root, options);
	assert.deepEqual(projectRuntimeModuleClosure(back, [entry]).map(module => module.source.path), [lib, entry]);
});

test('an entry from a different cache cannot alias another module’s file ID', async () => {
	const { root, entry, lib, cache, options } = fixture();
	const other = new ProjectBuildCache();
	await buildProject(root, { ...options, incrementalCache: other, includeConfigEntry: false, additionalEntries: [lib] });
	cache.set(lib, other.get(lib)!);
	const rebuilt = await buildProject(root, options);
	assert.equal(rebuilt.stats.reusedParsedModules, 0);
	assert.equal(new Set(rebuilt.modules.map(module => module.source.id)).size, 2);
	assert.deepEqual(projectRuntimeModuleClosure(rebuilt, [entry]).map(module => module.source.path), [lib, entry]);
});

test('a copied or incomplete entry is rebuilt without losing a verified sibling', async () => {
	const { root, entry, lib, cache, options } = fixture();
	const initial = await buildProject(root, options);
	for (const incomplete of [false, true]) {
		const old = cache.get(lib)!;
		const copy = { ...old, built: { ...old.built } };
		if (incomplete) Reflect.deleteProperty(copy, 'built');
		cache.set(lib, copy);
		const result = await buildProject(root, options);
		assert.equal(result.stats.parsedModules, 1);
		assert.equal(result.stats.reusedCheckedModules, 1);
		assert.deepEqual(result.modules.map(module => module.output), initial.modules.map(module => module.output));
		assert.deepEqual(projectRuntimeModuleClosure(result, [entry]).map(module => module.source.path), [lib, entry]);
	}
});

test('same text at a different path cannot reuse the old path’s source or output', async () => {
	const { root, entry, lib, sources, cache, options } = fixture();
	const renamed = join(root, 'src/renamed.virune');
	await buildProject(root, options);
	sources.set(entry, sources.get(entry)!.replace('lib.virune', 'renamed.virune'));
	sources.set(renamed, sources.get(lib)!);
	cache.set(renamed, cache.get(lib)!);
	const result = await buildProject(root, options);
	assert.equal(result.stats.parsedModules, 2);
	assert.deepEqual(projectRuntimeModuleClosure(result, [entry]).map(module => module.source.path), [renamed, entry]);
	assert.equal(result.modules[0]!.outputPath, join(root, 'dist/renamed.js'));
});

test('a failed output write cannot validate diagnostics from an older provider', async t => {
	const root = await mkdtemp(join(tmpdir(), 'virune-interrupted-build-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const { entry, lib, sources, options, cache } = fixture(root);
	const record = join(root, 'src/types.virune');
	const text = 'pub record Box { value: List<Int, String> }\n';
	sources.set(record, text);
	sources.set(entry, 'import type { Box } from "./types.virune"\n' + sources.get(entry)!);
	const before = await buildProject(root, options);
	const lines = (result: typeof before) => result.modules.find(module => module.source.path === entry)!
		.diagnostics.map(item => [item.code, item.span.start.line]);
	assert.deepEqual(lines(before), [['L2041', 1]]);
	const oldEntry = cache.get(entry)!;
	sources.set(record, '// shifted 🎲\r\n' + text);

	// The type provider is processed first. The output directory is blocked
	// when the builder tries to write the next module's cached output.
	await writeFile(join(root, 'dist'), 'blocked');
	await assert.rejects(buildProject(root, { ...options, write: true }), { code: 'EEXIST' });
	const fresh = await buildProject(root, { host: options.host, write: false });
	assert.deepEqual(lines(fresh), [['L2041', 2]]);
	const recovered = await buildProject(root, options);
	assert.deepEqual(recovered.diagnostics, fresh.diagnostics);
	assert.equal(recovered.modules.find(module => module.source.path === lib), before.modules.find(module => module.source.path === lib));
	assert.equal((await buildProject(root, options)).stats.reusedCheckedModules, 3);

	// Restoring a previously valid importer by itself must not resurrect the
	// old location even if its own source and dependencies' types still match.
	cache.set(entry, oldEntry);
	const replay = await buildProject(root, options);
	assert.deepEqual(replay.diagnostics, fresh.diagnostics);
	assert.equal(replay.stats.reusedCheckedModules, 2);
});
