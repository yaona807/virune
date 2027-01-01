import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BASE_RUNTIME_IMPORT_LINE } from '../src/codegen/runtime-imports.js';
import { buildProject } from '../src/project/project.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const mvpRoot = join(repositoryRoot, 'selfhost', 'mvp');
const temporaryRoot = join(repositoryRoot, '.test-tmp');

type ViruneResult<T> = { readonly $tag: 'Ok' | 'Err'; readonly $values: readonly [T] };
type EmitterApi = {
	readonly emitProjectJson: (request: string) => ViruneResult<string>;
};
type EmitterResult = {
	readonly accepted: boolean;
	readonly entryPath: string;
	readonly emittedModules: readonly {
		readonly sourcePath: string;
		readonly outputPath: string;
		readonly code: string;
		readonly sourceMap: string;
	}[];
	readonly dependencies: readonly unknown[];
	readonly exportedSymbols: readonly unknown[];
	readonly diagnostics: readonly {
		readonly code: string;
		readonly message: string;
		readonly sourcePath: string | null;
		readonly outputPath: string | null;
	}[];
};

test('project emitter canonicalizes modules and metadata independently of request order', async () => {
	const loaded = await loadEmitter();
	try {
		const request = {
			entryPath: 'src/main.virune',
			modules: [
				{
					sourcePath: 'src/main.virune',
					outputPath: 'dist/main.js',
					preamble: ['import { value } from "./helper.js";'],
					statements: ['export function main() {', '\treturn value;', '}'],
					sourceMap: '',
				},
				{
					sourcePath: 'src/helper.virune',
					outputPath: 'dist/helper.js',
					preamble: [],
					statements: ['export const value = 1;'],
					sourceMap: '',
				},
			],
			dependencies: [
				{
					modulePath: 'src/main.virune',
					sourceKind: 'virune',
					specifier: './helper.virune',
					resolvedPath: 'src/helper.virune',
					typeOnly: false,
					public: false,
				},
				{
					modulePath: 'src/helper.virune',
					sourceKind: 'javascript',
					specifier: 'node:process',
					resolvedPath: null,
					typeOnly: false,
					public: false,
				},
			],
			exportedSymbols: [
				{ modulePath: 'src/main.virune', name: 'main', declarationKind: 'FunctionDeclaration' },
				{ modulePath: 'src/helper.virune', name: 'value', declarationKind: 'TopLevelValueDeclaration' },
			],
		};
		const first = emit(loaded.module, request);
		const reordered = emit(loaded.module, {
			...request,
			modules: [...request.modules].reverse(),
			dependencies: [...request.dependencies].reverse(),
			exportedSymbols: [...request.exportedSymbols].reverse(),
		});
		assert.deepEqual(first, reordered);
		assert.equal(first.accepted, true);
		assert.deepEqual(first.diagnostics, []);
		assert.deepEqual(
			first.emittedModules.map(item => item.sourcePath),
			['src/helper.virune', 'src/main.virune'],
		);
		assert.equal(
			first.emittedModules[1]?.code,
			[
				'import { value } from "./helper.js";',
				'',
				'export function main() {',
				'\treturn value;',
				'}',
				'',
			].join('\n'),
		);
		assert.deepEqual(first.dependencies, [
			request.dependencies[1],
			request.dependencies[0],
		]);
		assert.deepEqual(first.exportedSymbols, [
			request.exportedSymbols[1],
			request.exportedSymbols[0],
		]);

		// Module paths compare component-by-component. Metadata compares the
		// full delimited key, so a longer prefix can sort before its parent.
		const names = ['a', 'ab', 'aa', 'b', 'ba'];
		const paths = names.map(sourcePath => ({
			sourcePath, outputPath: sourcePath + '.js', preamble: [], statements: [], sourceMap: '',
		}));
		const dependency = (specifier: string) => ({
			modulePath: 'a', sourceKind: 'javascript', specifier, resolvedPath: null, public: false, typeOnly: false,
		});
		const symbol = (name: string) => ({ modulePath: 'a', name, declarationKind: 'FunctionDeclaration' });
		const canonical = emit(loaded.module, {
			entryPath: 'a', modules: paths, dependencies: names.map(dependency), exportedSymbols: names.map(symbol),
		});
		assert.equal(canonical.accepted, true);
		assert.deepEqual(canonical.emittedModules.map(item => item.sourcePath), ['a', 'aa', 'ab', 'b', 'ba']);
		const metadata = ['aa', 'ab', 'a', 'ba', 'b'];
		assert.deepEqual(canonical.dependencies, metadata.map(dependency));
		assert.deepEqual(canonical.exportedSymbols, metadata.map(symbol));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('project emitter uses production runtime and module import framing', async () => {
	const loaded = await loadEmitter();
	try {
		const result = emit(loaded.module, {
			entryPath: 'src/main.virune',
			modules: [
				{
					sourcePath: 'src/main.virune',
					outputPath: 'dist/main.js',
					preamble: [
						BASE_RUNTIME_IMPORT_LINE,
						"import test from 'node:test';",
						'import { value } from "./helper.js";',
						'import "./side-effect.js";',
					],
					statements: ['export function main() { return value; }'],
					sourceMap: '',
				},
			],
			dependencies: [],
			exportedSymbols: [],
		});
		assert.equal(result.accepted, true);
		assert.deepEqual(result.diagnostics, []);
		assert.equal(
			result.emittedModules[0]?.code,
			[
				BASE_RUNTIME_IMPORT_LINE,
				"import test from 'node:test';",
				'',
				'import { value } from "./helper.js";',
				'import "./side-effect.js";',
				'',
				'export function main() { return value; }',
				'',
			].join('\n'),
		);
		const local = "import '../local.js';";
		const external = "import 'node:path';";
		for (const [preamble, expected] of [
			[[], ''],
			[[local], local + '\n\n'],
			[[external], external + '\n\n'],
			[[local, external, local, external], [external, external, '', local, local, '', ''].join('\n')],
		] as const) {
			const framed = emit(loaded.module, {
				entryPath: 'src/main.virune',
				modules: [{ sourcePath: 'src/main.virune', outputPath: 'dist/main.js', preamble, statements: [], sourceMap: '' }],
				dependencies: [], exportedSymbols: [],
			});
			assert.equal(framed.accepted, true);
			assert.equal(framed.emittedModules[0]?.code, expected);
		}
		assert.doesNotMatch(result.emittedModules[0]?.code ?? '', /Generated by Virune self-host/u);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('Project Compiler preamble stays bound to production runtime and JSON import serialization', async () => {
	const source = await readFile(join(mvpRoot, 'src', 'project-compiler-contract.virune'), 'utf8');
	const emitter = await readFile(join(mvpRoot, 'src', 'emitter.virune'), 'utf8');
	assert.ok(emitter.includes(`pub fn runtimeImportLine() -> String {\n\treturn "${BASE_RUNTIME_IMPORT_LINE}"`));
	assert.ok(source.includes('let mut lines: List<String> = [runtimeImportLine()]'));
	assert.ok(source.includes('Json.encode<String>(runtimeImportSpecifier(importValue.specifier))?'));
});

test('project emitter fails closed for duplicate outputs, multiline entries, and missing entry', async () => {
	const loaded = await loadEmitter();
	try {
		const result = emit(loaded.module, {
			entryPath: 'src/missing.virune',
			modules: [
				{
					sourcePath: 'src/a.virune',
					outputPath: 'dist/shared.js',
					preamble: [],
					statements: ['line one\nline two'],
					sourceMap: '',
				},
				{
					sourcePath: 'src/b.virune',
					outputPath: 'dist/shared.js',
					preamble: [],
					statements: [],
					sourceMap: '',
				},
			],
			dependencies: [],
			exportedSymbols: [],
		});
		assert.equal(result.accepted, false);
		assert.deepEqual(result.emittedModules, []);
		assert.deepEqual(result.diagnostics.map(item => item.code), ['SHP4006', 'SHP4004', 'SHP4008']);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('project emitter rejects dangling and duplicate metadata deterministically', async () => {
	const loaded = await loadEmitter();
	try {
		const modules = [
			{
				sourcePath: 'src/main.virune',
				outputPath: 'dist/main.js',
				preamble: [],
				statements: ['export function main() {}'],
				sourceMap: '',
			},
			{
				sourcePath: 'src/helper.virune',
				outputPath: 'dist/helper.js',
				preamble: [],
				statements: ['export const value = 1;'],
				sourceMap: '',
			},
		];
		const validDependency = {
			modulePath: 'src/main.virune',
			sourceKind: 'virune',
			specifier: './helper.virune',
			resolvedPath: 'src/helper.virune',
			typeOnly: false,
			public: false,
		};
		const dependencies = [
			{
				modulePath: 'src/main.virune',
				sourceKind: 'virune',
				specifier: './unresolved.virune',
				resolvedPath: null,
				typeOnly: false,
				public: false,
			},
			validDependency,
			{
				modulePath: 'src/ghost.virune',
				sourceKind: 'javascript',
				specifier: 'node:fs',
				resolvedPath: null,
				typeOnly: false,
				public: false,
			},
			{
				modulePath: 'src/main.virune',
				sourceKind: 'virune',
				specifier: './missing.virune',
				resolvedPath: 'src/missing.virune',
				typeOnly: false,
				public: false,
			},
			validDependency,
		];
		const validExport = {
			modulePath: 'src/main.virune',
			name: 'main',
			declarationKind: 'FunctionDeclaration',
		};
		const exportedSymbols = [
			validExport,
			{ modulePath: 'src/ghost.virune', name: 'ghost', declarationKind: 'FunctionDeclaration' },
			validExport,
		];
		const first = emit(loaded.module, {
			entryPath: 'src/main.virune',
			modules,
			dependencies,
			exportedSymbols,
		});
		const second = emit(loaded.module, {
			entryPath: 'src/main.virune',
			modules: [...modules].reverse(),
			dependencies: [...dependencies].reverse(),
			exportedSymbols: [...exportedSymbols].reverse(),
		});
		assert.equal(first.accepted, false);
		assert.equal(second.accepted, false);
		assert.deepEqual(first, second);
		assert.deepEqual(first.emittedModules, []);
		assert.deepEqual(first.diagnostics.map(item => item.code), [
			'SHP4009',
			'SHP4012',
			'SHP4010',
			'SHP4010',
			'SHP4011',
			'SHP4013',
		]);
		assert.deepEqual(first.diagnostics.map(item => item.sourcePath), [
			'src/ghost.virune',
			'src/main.virune',
			'src/main.virune',
			'src/main.virune',
			'src/ghost.virune',
			'src/main.virune',
		]);

		// These distinct entries have the same serialized key. The original
		// order decides which paths receive the second and third diagnostics.
		const short = { modulePath: 'a', name: 'b|c', declarationKind: 'd' };
		const long = { modulePath: 'a|b', name: 'c', declarationKind: 'd' };
		const ties = emit(loaded.module, {
			entryPath: 'a',
			modules: ['a', 'a|b'].map(sourcePath => ({
				sourcePath, outputPath: sourcePath + '.js', preamble: [], statements: [], sourceMap: '',
			})),
			dependencies: [validDependency, validDependency, validDependency].map(item => ({
				...item, modulePath: 'a', resolvedPath: 'a|b',
			})),
			exportedSymbols: [short, { ...short, name: 'z' }, long, short],
		});
		assert.equal(ties.accepted, false);
		assert.deepEqual(ties.emittedModules, []);
		assert.deepEqual(ties.diagnostics.map(item => [item.code, item.sourcePath]), [
			['SHP4012', 'a'], ['SHP4012', 'a'], ['SHP4013', 'a|b'], ['SHP4013', 'a'],
		]);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

function emit(module: EmitterApi, request: unknown): EmitterResult {
	const encoded = module.emitProjectJson(JSON.stringify(request));
	assert.equal(encoded.$tag, 'Ok');
	return JSON.parse(encoded.$values[0]) as EmitterResult;
}

async function loadEmitter(): Promise<{ readonly root: string; readonly module: EmitterApi }> {
	const result = await buildProject(mvpRoot, {
		write: false,
		additionalEntries: ['src/project-emitter.virune'],
	});
	const errors = result.diagnostics.filter(item => item.severity === 'error');
	assert.deepEqual(errors.map(item => `${item.code}:${item.message}`), []);

	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'selfhost-project-emitter-'));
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
	const moduleUrl = `${pathToFileURL(join(root, 'project-emitter.js')).href}?test=${Date.now()}`;
	return { root, module: await import(moduleUrl) as EmitterApi };
}
