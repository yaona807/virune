import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { buildProject, ProjectBuildCache } from '../src/project/project.js';
import { AstBuilder } from '../src/syntax/cst-to-ast.js';

function project() {
	const root = resolve('project-internal-recovery');
	const provider = resolve(root, 'src/provider.virune');
	const files = new Map([
		[resolve(root, 'virune.json'), JSON.stringify({
			languageVersion: '1.0', platform: 'node', sourceDir: 'src', outDir: 'dist',
			entry: 'src/main.virune', target: 'es2022', sourceMap: true, sourcesContent: true,
		})],
		[resolve(root, 'src/main.virune'), 'import { answer } from "./provider.virune"\npub fn main() -> Int => answer()\n'],
		[provider, 'pub fn answer() -> Int => 1\n'],
	]);
	const host = {
		async readFile(path: string) {
			const text = files.get(path);
			assert.ok(text !== undefined, path);
			return text;
		},
	};
	const cache = new ProjectBuildCache();
	return {
		edit: (text: string) => files.set(provider, text),
		build: () => buildProject(root, { incrementalCache: cache, host, write: false }),
		fresh: () => buildProject(root, { host, write: false }),
	};
}

test('an internal AST failure cannot poison a subsequent build of the same dependency', async t => {
	const { build, edit, fresh } = project();
	assert.deepEqual((await build()).diagnostics, []);
	edit('// 修正 🎲\npub fn answer() -> Int => 42\n');
	t.mock.method(AstBuilder.prototype, 'module', () => { throw new RangeError('temporary AST failure'); }, { times: 1 });
	const failed = await build();
	assert.ok(failed.diagnostics.some(item => item.code === 'L9001' && item.message.includes('temporary AST failure')));

	const retried = await build();
	assert.equal(retried.stats.parsedModules, 1);
	assert.equal(retried.stats.reusedParsedModules, 1);
	const expected = await fresh();
	assert.deepEqual(expected.diagnostics, []);
	assert.deepEqual(retried.diagnostics, expected.diagnostics);
	assert.deepEqual(retried.modules.map(m => m.output), expected.modules.map(m => m.output));
	const unchanged = await build();
	assert.equal(unchanged.stats.reusedParsedModules, 2);
	assert.equal(unchanged.stats.reusedEmittedModules, 2);
});

test('deterministic syntax errors still reuse the parse until the dependency changes', async () => {
	const { build, edit } = project();
	edit('pub fn answer() -> Int =>\n');
	const failed = await build();
	assert.ok(failed.diagnostics.some(item => item.code === 'L0002'));
	const repeated = await build();
	assert.equal(repeated.stats.reusedParsedModules, 2);
	assert.deepEqual(repeated.diagnostics, failed.diagnostics);
	edit('pub fn answer() -> Int => 42\n');
	assert.deepEqual((await build()).diagnostics, []);
});
