import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildProject, ProjectBuildCache } from '../src/project/project.js';

test('interface and importer fingerprints are independent of host case ordering', async t => {
	const root = resolve('virtual-case-order');
	const entry = join(root, 'src/main.virune');
	const library = join(root, 'src/lib.virune');
	const files = new Map([
		[join(root, 'virune.json'), '{}'],
		[entry, 'import { key } from "./lib.virune"\npub fn main() -> Int => key()\n'],
		[library, 'pub fn Key() -> Int => 1\npub fn key() -> Int => 2\n'],
	]);
	const host = { async readFile(path: string) { return files.get(path)!; } };
	async function fingerprints(caseFirst: 'upper' | 'lower') {
		const collator = new Intl.Collator('en', { caseFirst });
		const order = t.mock.method(String.prototype, 'localeCompare', function (this: string, other: string) {
			return collator.compare(this, other);
		});
		try {
			const incrementalCache = new ProjectBuildCache();
			const result = await buildProject(root, { write: false, host, incrementalCache });
			assert.deepEqual(result.diagnostics, []);
			return [incrementalCache.get(library)!.interfaceHash, incrementalCache.get(entry)!.buildFingerprint];
		} finally {
			order.mock.restore();
		}
	}
	assert.deepEqual(await fingerprints('upper'), await fingerprints('lower'));
});

test('warm fingerprints follow output config and signatures through an unchanged re-export', async () => {
	const root = resolve('virtual-forwarding');
	const files = new Map([
		[join(root, 'src/main.virune'), 'import { value } from "./api.virune"\npub fn main() -> Int => value()\n'],
		[join(root, 'src/api.virune'), 'pub import { value } from "./lib.virune"\n'],
	]);
	const host = { async readFile(path: string) {
		const text = files.get(path);
		if (text === undefined) throw new Error('Missing file ' + path);
		return text;
	} };
	const incrementalCache = new ProjectBuildCache();
	for (const [sourceMap, definition, checked, error] of [
		[true, 'Int => 1', 3, false],
		[true, 'Int => 2', 1, false],
		[false, 'Int => 2', 3, false],
		[false, 'String => "two"', 3, true],
		[false, 'Int => 2', 3, false],
		[true, 'Int => 2', 3, false],
	] as const) {
		files.set(join(root, 'virune.json'), JSON.stringify({ sourceMap }));
		files.set(join(root, 'src/lib.virune'), `pub fn value() -> ${definition}\n`);
		const fresh = await buildProject(root, { host, write: false });
		assert.equal(fresh.diagnostics.some(item => item.severity === 'error'), error, definition);
		for (const expected of [checked, 0]) {
			const result = await buildProject(root, { host, write: false, incrementalCache });
			assert.equal(result.stats.checkedModules, expected, definition);
			assert.deepEqual(result.diagnostics, fresh.diagnostics);
			assert.deepEqual(result.modules.map(m => [m.outputPath, m.output]), fresh.modules.map(m => [m.outputPath, m.output]));
		}
	}
});

test('one-shot builds match cached output and diagnostics across an import change', async () => {
	const root = resolve('virtual-one-shot');
	const provider = join(root, 'src/lib.virune');
	const files = new Map([
		[join(root, 'virune.json'), JSON.stringify({
			languageVersion: '1.0', platform: 'node', entry: 'src/main.virune',
			sourceDir: 'src', outDir: 'dist', target: 'es2022', sourceMap: true, sourcesContent: true,
		})],
		[join(root, 'src/main.virune'), 'import { value } from "./lib.virune"\npub fn main() -> Int => value()\n'],
	]);
	const host = { async readFile(path: string) {
		const text = files.get(path);
		if (text === undefined) throw new Error('Missing file ' + path);
		return text;
	} };
	const options = { host, write: false };
	const incrementalCache = new ProjectBuildCache();
	for (const exported of [true, false]) {
		files.set(provider, `${exported ? 'pub ' : ''}fn value() -> Int => 42\n`);
		const fresh = await buildProject(root, options);
		assert.equal(fresh.stats.parsedModules, 2);
		assert.equal(fresh.stats.checkedModules, 2);
		assert.equal(fresh.modules.at(-1)?.output !== undefined, exported);
		assert.equal(fresh.diagnostics.some(item => item.severity === 'error'), !exported);
		for (const warm of [false, true]) {
			const cached = await buildProject(root, { ...options, incrementalCache });
			assert.equal(cached.stats.reusedCheckedModules, warm ? 2 : 0);
			assert.deepEqual(cached.diagnostics, fresh.diagnostics);
			assert.deepEqual(cached.modules.map(m => [m.outputPath, m.output]), fresh.modules.map(m => [m.outputPath, m.output]));
		}
	}
});
