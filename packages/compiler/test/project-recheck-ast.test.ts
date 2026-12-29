import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildProject, ProjectBuildCache } from '../src/project/project.js';
import { recordDeclarationSpanOf, syntaxStartOf } from '../src/syntax/syntax-metadata.js';

test('a replayed parse preserves syntax locations and drops obsolete symbols on rejection and repair', async () => {
	const root = resolve('virtual-recheck');
	const main = join(root, 'src/main.virune');
	const provider = join(root, 'src/lib.virune');
	const sources = new Map([
		[join(root, 'virune.json'), JSON.stringify({
			languageVersion: '1.0', platform: 'node', entry: 'src/main.virune',
			sourceDir: 'src', outDir: 'dist', target: 'es2022', sourceMap: true, sourcesContent: true,
		})],
		[main, 'import { value } from "./lib.virune"\r\n/// 🎲\r\npub record Box { item: Int }\r\npub fn main() -> Int => value()\r\n'],
	]);
	const host = { async readFile(path: string) {
		const text = sources.get(path);
		if (text === undefined) throw new Error('Missing file ' + path);
		return text;
	} };
	const cache = new ProjectBuildCache();
	const options = { host, write: false };
	const value = 'pub fn value() -> Int => 42\n';
	sources.set(provider, value);
	const initial = await buildProject(root, { ...options, incrementalCache: cache });
	assert.deepEqual(initial.diagnostics, []);
	const first = initial.modules.at(-1)!;
	const snapshot = structuredClone(first.ast);
	const parsed = cache.get(main)!.parsed;
	for (const text of [value.slice(4), 'pub fn value( -> Bad\n', value]) {
		sources.set(provider, text);
		const actual = await buildProject(root, { ...options, incrementalCache: cache });
		const fresh = await buildProject(root, options);
		assert.equal(cache.get(main)!.parsed, parsed);
		assert.equal(actual.stats.reusedParsedModules, 1);
		assert.deepEqual(actual.diagnostics, fresh.diagnostics);
		const next = actual.modules.at(-1)!;
		const expected = fresh.modules.at(-1)!;
		assert.deepEqual(next.output, expected.output);
		assert.deepEqual(next.ast, expected.ast);
		assert.deepEqual(first.ast, snapshot);
		const record = next.ast!.declarations[0]!;
		const original = expected.ast!.declarations[0]!;
		assert.ok(record.kind === 'RecordDeclaration' && original.kind === 'RecordDeclaration');
		assert.deepEqual(recordDeclarationSpanOf(record), recordDeclarationSpanOf(original));
		assert.equal(syntaxStartOf(record), syntaxStartOf(original));
	}
});
