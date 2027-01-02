import assert from 'node:assert/strict';
import test from 'node:test';
import * as stableCompilerApi from '../src/public-api.js';
import {
	KernelContractError,
	roundTripKernelInput,
	roundTripKernelOutput,
	validateKernelInput,
	type KernelInputV1,
} from '../src/selfhost/contract.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';

const kernelInput = (overrides: Partial<KernelInputV1> = {}): KernelInputV1 => ({
	contractVersion: '1',
	languageVersion: '1.0',
	platform: 'node',
	entryPath: 'src/main.virune',
	sources: [
		{ path: 'src/main.virune', text: 'pub fn main() -> Int {\n\treturn 1\n}\n' },
	],
	interopManifest: { version: '1', modules: [] },
	emit: { target: 'es2022', sourceMap: true, sourcesContent: true },
	...overrides,
});

test('kernel input is canonical, deterministic JSON data', () => {
	const input = validateKernelInput(kernelInput({
		entryPath: '.\\src\\main.virune',
		sources: [
			{ path: 'src\\z.virune', text: 'fn z() -> Int { return 2 }\n' },
			{ path: './src/part/../main.virune', text: 'pub fn main() -> Int { return 1 }\n' },
		],
		interopManifest: {
			version: '1',
			modules: [{ specifier: 'example', metadata: { z: 1, nested: { b: true, a: false }, a: 2 } }],
		},
	}));
	assert.equal(input.entryPath, 'src/main.virune');
	assert.deepEqual(input.sources.map(source => source.path), ['src/main.virune', 'src/z.virune']);
	assert.deepEqual(Object.keys(input.interopManifest.modules[0]!.metadata), ['a', 'nested', 'z']);
	assert.deepEqual(roundTripKernelInput(input), input);
});

test('kernel paths, modules and imports have an ordinal order even for distinct names that collate alike', () => {
	const names = ['ä', 'z', 'A', 'a\u0308', 'a', 'Z'];
	const request = (order: readonly string[]) => kernelInput({
		entryPath: 'src/A.virune',
		sources: order.map(name => ({ path: 'src/' + name + '.virune', text: '' })),
		interopManifest: {
			version: '1',
			modules: order.map(specifier => ({
				specifier,
				metadata: { imports: order.map(importedName => ({ kind: 'named' as const, importedName })) },
			})),
		},
	});
	const before = request(names);
	const initial = JSON.stringify(before);
	const canonical = validateKernelInput(before);
	const expected = ['A', 'Z', 'a', 'a\u0308', 'z', 'ä'];
	assert.deepEqual(canonical.sources.map(item => item.path), expected.map(name => 'src/' + name + '.virune'));
	assert.deepEqual(canonical.interopManifest.modules.map(item => item.specifier), expected);
	assert.deepEqual(canonical.interopManifest.modules[0]!.metadata.imports!.map(item => item.importedName), expected);
	assert.deepEqual(roundTripKernelInput(request([...names].reverse())), canonical);
	assert.equal(JSON.stringify(before), initial);
});

test('Interop Manifest reserved metadata is typed, canonical, and platform-bound', () => {
	const input = validateKernelInput(kernelInput({
		interopManifest: {
			version: '1',
			modules: [{
				specifier: 'example',
				metadata: {
					legacy: true,
					imports: [
						{ kind: 'type-only', importedName: 'Shape' },
						{ kind: 'side-effect' },
						{ kind: 'named', importedName: 'value' },
						{ kind: 'namespace' },
						{ kind: 'default' },
					],
					resolutionWitness: {
						moduleSpecifier: 'example',
						conditions: ['node', 'import'],
						platform: 'node',
						providerVersion: '1',
						runtimeFormat: 'esm',
					},
				},
			}],
		},
	}));
	const metadata = input.interopManifest.modules[0]!.metadata;
	assert.deepEqual(metadata.imports, [
		{ kind: 'default' },
		{ kind: 'named', importedName: 'value' },
		{ kind: 'namespace' },
		{ kind: 'side-effect' },
		{ kind: 'type-only', importedName: 'Shape' },
	]);
	assert.deepEqual(metadata.resolutionWitness?.conditions, ['import', 'node']);
	assert.equal(metadata.resolutionWitness?.runtimeFormat, 'esm');
	assert.equal(metadata.legacy, true);
	assert.deepEqual(roundTripKernelInput(input), input);
});

test('Interop Manifest reserved metadata rejects malformed import and resolution witnesses', () => {
	assert.throws(() => validateKernelInput({
		...kernelInput(),
		interopManifest: { version: '1', modules: [{ specifier: 'example', metadata: { imports: [{ kind: 'named' }] } }] },
	}), /importedName is required for named imports/u);
	assert.throws(() => validateKernelInput({
		...kernelInput(),
		interopManifest: { version: '1', modules: [{ specifier: 'example', metadata: { imports: [{ kind: 'side-effect', importedName: 'value' }] } }] },
	}), /importedName is not allowed for side-effect imports/u);
	assert.throws(() => validateKernelInput({
		...kernelInput(),
		interopManifest: { version: '1', modules: [{ specifier: 'example', metadata: { resolutionWitness: {
			moduleSpecifier: 'other', conditions: [], platform: 'node', providerVersion: '1',
		} } }] },
	}), /must match module specifier "example"/u);
	assert.throws(() => validateKernelInput({
		...kernelInput(),
		interopManifest: { version: '1', modules: [{ specifier: 'example', metadata: { resolutionWitness: {
			moduleSpecifier: 'example', conditions: [], platform: 'browser', providerVersion: '1',
		} } }] },
	}), /must match input platform "node"/u);
	assert.throws(() => validateKernelInput({
		...kernelInput(),
		interopManifest: { version: '1', modules: [{ specifier: 'example', metadata: { resolutionWitness: {
			moduleSpecifier: 'example', conditions: [], platform: 'node', providerVersion: '1', runtimeFormat: 'amd',
		} } }] },
	}), /expected one of esm, commonjs, builtin, bundler, unknown/u);
});

test('kernel boundary rejects version drift, host objects, callbacks, and escaping paths', () => {
	assert.throws(() => validateKernelInput({ ...kernelInput(), contractVersion: '2' }), KernelContractError);
	assert.throws(() => validateKernelInput({ ...kernelInput(), entryPath: '../main.virune' }), /must not escape/u);
	assert.throws(() => validateKernelInput({ ...kernelInput(), interopManifest: new Error('host object') }), /class instances/u);
	assert.throws(() => validateKernelInput({
		...kernelInput(),
		interopManifest: { version: '1', modules: [{ specifier: 'example', metadata: { callback: () => 1 } }] },
	}), /JSON data/u);
	assert.throws(() => validateKernelInput({
		...kernelInput(),
		interopManifest: { version: '1', modules: [{ specifier: 'example', metadata: { values: new Map() } }] },
	}), /class instances/u);
});

test('legacy adapter compiles a canonical multi-module project without changing the stable facade', async () => {
	const output = await compileWithLegacyKernel(kernelInput({
		entryPath: 'src/main.virune',
		sources: [
			{
				path: 'src/value.virune',
				text: 'pub fn value() -> Int {\n\treturn 42\n}\n',
			},
			{
				path: 'src/main.virune',
				text: 'import { value } from "./value.virune"\n\npub fn main() -> Int {\n\treturn value()\n}\n',
			},
		],
	}));
	assert.equal(output.accepted, true);
	assert.deepEqual(output.diagnostics, []);
	assert.deepEqual(output.emittedModules.map(module => module.sourcePath), ['src/main.virune', 'src/value.virune']);
	assert.ok(output.emittedModules.every(module => module.outputPath.startsWith('.selfhost-output/')));
	assert.ok(output.dependencies.some(dependency => dependency.modulePath === 'src/main.virune' && dependency.resolvedPath === 'src/value.virune'));
	assert.ok(output.exportedSymbols.some(symbol => symbol.modulePath === 'src/main.virune' && symbol.name === 'main'));
	assert.ok(output.exportedSymbols.some(symbol => symbol.modulePath === 'src/value.virune' && symbol.name === 'value'));
	assert.equal(output.stats.parsedModules, 2);
	assert.deepEqual(roundTripKernelOutput(output), output);
	assert.equal('compileWithLegacyKernel' in stableCompilerApi, false);
});

test('legacy output uses the project boundary ordinal order for paths and exports', async () => {
	const output = await compileWithLegacyKernel(kernelInput({
		entryPath: 'src/main.virune',
		sources: [
			{ path: 'src/%.virune', text: 'pub fn first() -> Int => 20\n' },
			{ path: 'src/$.virune', text: 'pub fn second() -> Int => 22\n' },
			{ path: 'src/main.virune', text: [
				'import { first } from "./%.virune"',
				'import { second } from "./$.virune"',
				'pub record Token { value: Int }',
				'pub fn main() -> Int => first() + second()',
				'',
			].join('\n') },
		],
	}));
	assert.equal(output.accepted, true, JSON.stringify(output.diagnostics));
	assert.deepEqual(output.exportedSymbols.filter(s => s.modulePath === 'src/main.virune').map(s => s.name), ['Token', 'main']);
	assert.deepEqual(output.emittedModules.map(m => m.sourcePath), ['src/$.virune', 'src/%.virune', 'src/main.virune']);
	assert.deepEqual(output.dependencies.map(d => d.specifier), ['./$.virune', './%.virune']);
	assert.deepEqual(roundTripKernelOutput(output), output);
});

test('legacy adapter refuses to silently ignore a non-empty Interop Manifest', async () => {
	await assert.rejects(
		compileWithLegacyKernel(kernelInput({
			interopManifest: { version: '1', modules: [{ specifier: 'example', metadata: {} }] },
		})),
		/non-empty Interop Manifest execution is deferred/u,
	);
});

test('legacy adapter orders nested field errors by full span before message text', async () => {
	const text = 'pub fn main() -> Int => missing.value.count\n';
	const output = await compileWithLegacyKernel(kernelInput({
		entryPath: 'src/main.virune',
		sources: [{ path: 'src/main.virune', text }],
	}));
	const fields = output.diagnostics.filter(item => item.code === 'L2014');
	assert.deepEqual(fields.map(item => item.message), [
		'Type <invalid> has no field value',
		'Type <invalid> has no field count',
	]);
	assert.ok(fields[0] && fields[1]);
	assert.ok(fields[0].span.start.offset === fields[1].span.start.offset);
	assert.ok(fields[0].span.end.offset < fields[1].span.end.offset);
});
