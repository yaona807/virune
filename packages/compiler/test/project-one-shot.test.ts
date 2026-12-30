import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildProject, ProjectBuildCache } from '../src/project/project.js';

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
