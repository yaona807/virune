import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { buildProject, IncrementalProjectBuilder } from '@virune/compiler/experimental';
import { TypeScriptInteropProvider } from '../src/index.js';
import { fixtureRoot } from './fixture.js';

test('a rechecked call cannot retain construction evidence from a previous provider generation', async t => {
	const root = await fixtureRoot();
	t.after(() => rm(root, { recursive: true, force: true }));
	const source = (name: string) => join(root, 'src', name);
	await writeFile(join(root, 'virune.json'), JSON.stringify({
		languageVersion: '1.0', platform: 'node', entry: 'src/main.virune',
		sourceDir: 'src', outDir: 'dist', target: 'es2022', sourceMap: true, sourcesContent: true,
	}));
	await writeFile(source('main.virune'), 'import js { factory } from "./library.js"\n\npub fn main() -> Unit uses JavaScript {\n\tlet result = factory()\n}\n');
	const builder = new IncrementalProjectBuilder();
	const options = (generation: number) => ({
		write: false, jsInteropProvider: new TypeScriptInteropProvider({ projectRoot: root, generation }),
	});
	await writeFile(source('library.d.ts'), 'export declare class factory {}\n');
	await writeFile(source('library.js'), 'export class factory {}\n');
	const first = await builder.build(root, options(1));
	const initialAst = structuredClone(first.modules[0]!.ast);
	assert.match(first.modules[0]!.output!.code, /new \(factory\)\(\)/u);

	await writeFile(source('library.d.ts'), 'export declare function factory(): object\n');
	await writeFile(source('library.js'), 'export const factory = () => ({})\n');
	const next = options(2);
	const actual = await builder.build(root, next);
	const fresh = await buildProject(root, options(2));
	assert.equal(actual.stats.reusedParsedModules, 1);
	assert.equal(actual.stats.checkedModules, 1);
	assert.match(fresh.modules[0]!.output!.code, / = factory\(\)/u);
	assert.deepEqual(actual.modules[0]!.output, fresh.modules[0]!.output);
	assert.deepEqual(actual.modules[0]!.ast, fresh.modules[0]!.ast);
	assert.deepEqual(first.modules[0]!.ast, initialAst);
	const repeat = await builder.build(root, next);
	assert.equal(repeat.stats.reusedCheckedModules, 1);
	assert.equal(repeat.modules[0], actual.modules[0]);
});
