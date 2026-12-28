import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildProject } from '../src/project/project.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';
import { createSelfhostMvpKernel, type SelfhostMvpModule } from '../src/selfhost/mvp-adapter.js';
import type { KernelInputV1 } from '../src/selfhost/contract.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const mvpRoot = join(repositoryRoot, 'selfhost', 'mvp');
const temporaryRoot = join(repositoryRoot, '.test-tmp');

const input = (text: string): KernelInputV1 => ({
	contractVersion: '1',
	languageVersion: '1.0',
	platform: 'node',
	entryPath: 'src/main.virune',
	sources: [{ path: 'src/main.virune', text }],
	interopManifest: { version: '1', modules: [] },
	emit: { target: 'es2022', sourceMap: false, sourcesContent: true },
});

const source = [
	'pub fn main(encoded: String) -> Result<String, List<JsonError>> {',
	'\tlet raw = Json.parse(encoded)?',
	'\tlet values = Json.decode<List<Int>>(raw)?',
	'\treturn Json.encode<List<Int>>(values)',
	'}',
	'',
].join('\n');

test('generic Json type arguments lower to executable generated code', async () => {
	const loaded = await loadMvpModule();
	try {
		const output = await createSelfhostMvpKernel(loaded.module).compile(input(source));
		assert.equal(output.accepted, true, JSON.stringify(output.diagnostics, null, 2));
		assert.deepEqual(output.diagnostics, []);
		assert.equal(output.emittedModules.length, 1);
		const emittedCode = output.emittedModules[0]?.code ?? '';
		assert.match(emittedCode, /JSON\.parse/);
		assert.match(emittedCode, /JSON\.stringify/);
		assert.doesNotMatch(emittedCode, /\bJson\.(?:parse|decode|encode)\b/u);

		const emittedPath = join(loaded.root, 'generic-json-generated.mjs');
		await writeFile(emittedPath, emittedCode);
		await execFileAsync(process.execPath, ['--check', emittedPath]);
		const generated = await import(`${pathToFileURL(emittedPath).href}?run=${Date.now()}`) as {
			readonly main: (encoded: string) => {
				readonly $tag: string;
				readonly $values: readonly unknown[];
			};
		};
		assert.deepEqual(generated.main('[1,2]'), {
			$tag: 'Ok',
			$values: ['[1,2]'],
		});
		const invalid = generated.main('{');
		assert.equal(invalid.$tag, 'Err');
		assert.equal(invalid.$values.length, 1);
		assert.ok(Array.isArray(invalid.$values[0]));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('standalone plain JSON encoding preserves Legacy list shapes at the generated JS boundary', async () => {
	const loaded = await loadMvpModule();
	try {
		const request = input('pub fn main(values: List<List<Int>>) -> Result<String, List<JsonError>> => Json.encode<List<List<Int>>>(values)\n');
		const preview = await createSelfhostMvpKernel(loaded.module).compile(request);
		const legacy = await compileWithLegacyKernel(request);
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		assert.equal(legacy.accepted, true, JSON.stringify(legacy.diagnostics));
		const loadGenerated = async (name: string, code: string) => {
			const path = join(loaded.root, name + '.mjs');
			await writeFile(path, code);
			return await import(pathToFileURL(path).href) as { readonly main: (value: unknown) => unknown };
		};
		const selfhost = await loadGenerated('plain-selfhost', preview.emittedModules[0]!.code);
		const stable = await loadGenerated('plain-legacy', legacy.emittedModules[0]!.code);
		const innerSparse: unknown[] = [];
		innerSparse[2] = 3;
		const outerSparse: unknown[] = [];
		outerSparse[1] = innerSparse;
		const customJson = [1];
		Object.defineProperty(customJson, 'toJSON', { value: () => [999] });
		// These are direct host values, not unchecked Virune source casts.
		for (const value of [
			[[1, 2], [3]], [], outerSparse, 'not a list', [[1], 'not an inner list'],
			[[1n]], [[{ $tag: 'Some', $values: [1] }]], [customJson],
		]) {
			assert.deepEqual(selfhost.main(value), stable.main(value));
		}
		let reads = 0;
		const accessor: unknown[] = [];
		Object.defineProperty(accessor, 0, { enumerable: true, get: () => { reads++; return 2; } });
		const selfhostValue = selfhost.main([accessor]);
		assert.equal(reads, 1);
		assert.deepEqual(selfhostValue, stable.main([accessor]));
		assert.equal(reads, 2);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

async function loadMvpModule(): Promise<{ readonly root: string; readonly module: SelfhostMvpModule }> {
	const result = await buildProject(mvpRoot, { write: false });
	const errors = result.diagnostics.filter(item => item.severity === 'error');
	assert.deepEqual(errors.map(item => `${item.code}:${item.message}`), []);
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'selfhost-generic-json-'));
	const configuredOutDir = resolve(mvpRoot, 'dist');
	const outputPaths: string[] = [];
	for (const built of result.modules) {
		if (built.output === undefined || built.outputPath === undefined) continue;
		const outputPath = join(root, relative(configuredOutDir, built.outputPath));
		await mkdir(dirname(outputPath), { recursive: true });
		await writeFile(outputPath, built.output.code);
		outputPaths.push(outputPath);
	}
	for (const outputPath of outputPaths.sort()) await execFileAsync(process.execPath, ['--check', outputPath]);
	return {
		root,
		module: await import(`${pathToFileURL(join(root, 'main.js')).href}?test=${Date.now()}`) as SelfhostMvpModule,
	};
}
