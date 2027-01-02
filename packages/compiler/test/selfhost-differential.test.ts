import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import type { KernelInputV1, KernelOutputV1 } from '../src/selfhost/contract.js';
import { writeDifferentialArtifacts } from '../src/selfhost/differential-artifacts.js';
import {
	DifferentialPolicyError,
	runDifferentialCase,
	type DifferentialExecutionV1,
	type DifferentialKernelV1,
} from '../src/selfhost/differential-harness.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';
import { executeKernelOutputWithNode } from '../src/selfhost/node-executor.js';

const input = (): KernelInputV1 => ({
	contractVersion: '1',
	languageVersion: '1.0',
	platform: 'node',
	entryPath: 'src/main.virune',
	sources: [{ path: 'src/main.virune', text: 'pub fn main() -> Int {\n\treturn 7\n}\n' }],
	interopManifest: { version: '1', modules: [] },
	emit: { target: 'es2022', sourceMap: true, sourcesContent: true },
});

const output = (): KernelOutputV1 => ({
	contractVersion: '1',
	languageVersion: '1.0',
	platform: 'node',
	entryPath: 'src/main.virune',
	accepted: true,
	diagnostics: [],
	emittedModules: [
		{ sourcePath: 'src/z.virune', outputPath: '.selfhost-output/src/z.js', code: 'export const z = 2;\n', sourceMap: '{"version":3,"sources":["src/z.virune"]}' },
		{ sourcePath: 'src/main.virune', outputPath: '.selfhost-output/src/main.js', code: 'export function main() { return 7; }\n', sourceMap: '{"sources":["src/main.virune"],"version":3}' },
	],
	dependencies: [
		{ modulePath: 'src/main.virune', sourceKind: 'virune', specifier: './z.virune', resolvedPath: 'src/z.virune', typeOnly: false, public: false },
	],
	exportedSymbols: [
		{ modulePath: 'src/z.virune', name: 'z', declarationKind: 'FunctionDeclaration' },
		{ modulePath: 'src/main.virune', name: 'main', declarationKind: 'FunctionDeclaration' },
	],
	stats: { parsedModules: 2, reusedParsedModules: 0, checkedModules: 2, reusedCheckedModules: 0, emittedModules: 2, reusedEmittedModules: 0, invalidatedModules: 0 },
});

const execution = (returnValue: number, stdout = ''): DifferentialExecutionV1 => ({
	returnValue,
	stdout,
	stderr: '',
	exitCode: 0,
	signal: null,
	panic: null,
	events: stdout === '' ? [] : stdout.trimEnd().split('\n'),
});

test('legacy self-comparison covers compilation and Node runtime with zero differences', async () => {
	const legacy = { name: 'legacy', compile: compileWithLegacyKernel, execute: executeKernelOutputWithNode } satisfies DifferentialKernelV1;
	const report = await runDifferentialCase({ fixtureId: 'legacy-self', input: input(), left: legacy, right: { ...legacy, name: 'legacy-reference' } });
	assert.equal(report.passed, true);
	assert.equal(report.status, 'match');
	assert.deepEqual(report.differences, []);
	assert.equal(report.left.runtime?.exitCode, 0);
	assert.equal(report.left.runtime?.returnValue, 7);
});

test('Legacy kernel preserves source maps only when requested', async () => {
	const value = input();
	const enabled = await compileWithLegacyKernel(value);
	assert.ok(enabled.emittedModules.length > 0);
	for (const module of enabled.emittedModules) {
		assert.notEqual(module.sourceMap, '');
		assert.match(module.code, /sourceMappingURL/u);
	}

	const disabled = await compileWithLegacyKernel({
		...value,
		emit: { ...value.emit, sourceMap: false },
	});
	assert.equal(disabled.emittedModules.length, enabled.emittedModules.length);
	for (const module of disabled.emittedModules) {
		assert.equal(module.sourceMap, '');
		assert.doesNotMatch(module.code, /sourceMappingURL/u);
	}
});

test('legacy compiler preserves carriage returns in string interpolation', async () => {
	for (const [pattern, expected] of [
		['before\r{name}', 'before\r世界'],
		['{name}\r\nafter', '世界\r\nafter'],
		['one\n{name}\ntwo', 'one\n世界\ntwo'],
		['one\\r{name}\\r\ntwo', 'one\\r世界\\r\ntwo'],
		['\r\nno interpolation\r', '\r\nno interpolation\r'],
	] as const) {
		const text = [
			'fn greet(name: String) -> String => ' + JSON.stringify(pattern),
			'pub fn main() -> String => greet("世界")',
			'',
		].join('\n');
		const request = { ...input(), sources: [{ path: 'src/main.virune', text }] };
		const compiled = await compileWithLegacyKernel(request);
		assert.equal(compiled.accepted, true, JSON.stringify(compiled.diagnostics));
		const runtime = await executeKernelOutputWithNode(request, compiled);
		assert.equal(runtime.panic, null, pattern);
		assert.equal(runtime.exitCode, 0, pattern);
		assert.equal(runtime.returnValue, expected, pattern);
	}
});

test('nested OR patterns preserve outer tags, lengths and sibling conditions', async () => {
	const text = `record Pair { left: Int, right: Int }

pub fn main() -> List<Bool> {
	let error: Result<Int, Int> = Err(2)
	let absent: Int? = None
	let empty: List<Int?> = []
	return [
		match error { Ok(1 | 2) => true, _ => false },
		match absent { Some(1 | _) => true, _ => false },
		match (1, 0) { (1 | 2, 3) => true, _ => false },
		match (0, 2) { (3, 1 | 2) => true, _ => false },
		match Pair { left: 1, right: 0 } { Pair { left: 1 | 2, right: 3 } => true, _ => false },
		match [2, 0] { [1 | 2] => true, _ => false },
		match empty { [Some(0) | Some(1)] => true, _ => false },
		match error { Err(1 | 2) => true, _ => false },
		match (1, 3) { (1 | 2, 3) => true, _ => false },
		match [2] { [1 | 2] => true, _ => false },
	]
}
`;
	const request = { ...input(), sources: [{ path: 'src/main.virune', text }] };
	const compiled = await compileWithLegacyKernel(request);
	assert.equal(compiled.accepted, true, JSON.stringify(compiled.diagnostics));
	const runtime = await executeKernelOutputWithNode(request, compiled);
	assert.equal(runtime.panic, null);
	assert.deepEqual(runtime.returnValue, [false, false, false, false, false, false, false, true, true, true]);
});

test('canonical comparison preserves distinct Unicode names and breaks diagnostic ties', async () => {
	const names = ['ä', 'a\u0308'];
	const position = { offset: 0, line: 1, column: 1 };
	const span = { start: position, end: position };
	const kernel = (order: string[], text = 'same'): DifferentialKernelV1 => ({
		name: order[0]!,
		async compile() {
			const data = output();
			return {
				...data,
				emittedModules: order.map(name => ({
					...data.emittedModules[0]!, sourcePath: name + '.virune', outputPath: name + '.js',
				})),
				exportedSymbols: order.map(name => ({ ...data.exportedSymbols[0]!, name })),
				dependencies: order.map(specifier => ({ ...data.dependencies[0]!, specifier })),
				diagnostics: order.map(help => ({
					code: 'T0001', severity: 'warning', message: text, span, help,
					related: order.map(message => ({ message, span })),
					fixes: order.map(title => ({ kind: 'insert', title, text: 'ok' })),
				})),
			};
		},
	});
	const reversed = [...names].reverse();
	const sample = { fixtureId: 'ordinal', input: input(), left: kernel(names) };
	const report = await runDifferentialCase({ ...sample, right: kernel(reversed) });
	assert.deepEqual(report.differences, []);
	assert.equal(report.status, 'match');
	const changed = await runDifferentialCase({ ...sample, right: kernel(reversed, 'changed') });
	assert.equal(changed.passed, false);
	assert.deepEqual(changed.unexplainedDifferences.map(item => item.path), [
		'$.compiler.output.diagnostics[0].message',
		'$.compiler.output.diagnostics[1].message',
	]);
});

test('the Node executor selects the first entry by the same normalized path as the comparison', async () => {
	const request = input();
	const data = output();
	const main = data.emittedModules[1]!;
	const alias = { ...main, sourcePath: './src/main.virune' };
	const other = { ...main, outputPath: 'dist/second.js', code: 'export function main() { return 8; }\n' };
	const kernel = (name: string, emittedModules: KernelOutputV1['emittedModules']): DifferentialKernelV1 => ({
		name, async compile() { return { ...data, emittedModules }; }, execute: executeKernelOutputWithNode,
	});
	const report = await runDifferentialCase({
		fixtureId: 'normalized-entry', input: request,
		left: kernel('canonical', [main, { ...other, sourcePath: alias.sourcePath }]),
		right: kernel('alias', [alias, other]),
	});
	assert.equal(report.left.runtime?.returnValue, 7);
	assert.equal(report.right.runtime?.returnValue, 7);
	assert.equal(report.status, 'match');
	const single = await executeKernelOutputWithNode(request, { ...data, emittedModules: [alias] });
	assert.equal(single.returnValue, 7);
	const missing = await executeKernelOutputWithNode(request, { ...data, emittedModules: [data.emittedModules[0]!] });
	assert.equal(missing.panic?.name, 'EntryOutputMissing');
});

test('normalization preserves write order at shared destinations and the first matching entry', async () => {
	for (const [sourcePath, outputPath, before, after] of [
		['src/main.virune', 'dist/main.js', 2, 1],
		['src/other.virune', 'dist/./main.js', 2, 1],
		['src/main.virune', 'dist/second.js', 1, 2],
	] as const) {
		const request = input();
		const first = { sourcePath: request.entryPath, outputPath: 'dist/main.js', code: 'export function main() { return 1; }\n', sourceMap: '' };
		const second = { sourcePath, outputPath, code: 'export function main() { return 2; }\n', sourceMap: '' };
		const left = { ...output(), emittedModules: [first, second] };
		const right = { ...output(), emittedModules: [second, first] };
		assert.equal((await executeKernelOutputWithNode(request, left)).returnValue, before);
		assert.equal((await executeKernelOutputWithNode(request, right)).returnValue, after);
		const report = await runDifferentialCase({
			fixtureId: 'ordered-emission', input: request,
			left: { name: 'original', async compile() { return left; } },
			right: { name: 'reversed', async compile() { return right; } },
		});
		assert.equal(report.status, 'failed', outputPath);
		assert.deepEqual(report.differences.filter(d => d.path.endsWith('.code')).map(d => d.path), [
			'$.compiler.output.emittedModules[0].code',
			'$.compiler.output.emittedModules[1].code',
		]);
	}
});

test('a source map and an explicit output sharing a destination retain their write order', async () => {
	const data = output();
	const [other, entry] = data.emittedModules;
	const modules = [entry!, { ...other!, outputPath: entry!.outputPath + '.map' }];
	const kernel = (name: string, emittedModules: KernelOutputV1['emittedModules']): DifferentialKernelV1 => ({
		name, async compile() { return { ...data, emittedModules }; },
	});
	const report = await runDifferentialCase({
		fixtureId: 'map-write-order', input: input(),
		left: kernel('original', modules), right: kernel('reversed', [...modules].reverse()),
	});
	assert.equal(report.status, 'failed');
	assert.ok(report.differences.some(d => d.path.startsWith('$.compiler.output.emittedModules[')));
});

test('canonical ordering and source-map key order do not create differences', async () => {
	const left = { name: 'left', async compile() { return output(); } } satisfies DifferentialKernelV1;
	const right = {
		name: 'right',
		async compile() {
			const value = output();
			return {
				...value,
				emittedModules: [...value.emittedModules].reverse(),
				dependencies: [...value.dependencies].reverse(),
				exportedSymbols: [...value.exportedSymbols].reverse(),
			};
		},
	} satisfies DifferentialKernelV1;
	const report = await runDifferentialCase({ fixtureId: 'canonical', input: input(), left, right });
	assert.equal(report.passed, true);
	assert.deepEqual(report.differences, []);
});

test('diagnostic, emitted output, and runtime differences identify exact fields', async () => {
	const diagnostic = {
		code: 'T0001', severity: 'error' as const, message: 'left', sourcePath: 'src/main.virune',
		span: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 1, line: 1, column: 2 } },
	};
	const left = {
		name: 'left',
		async compile() { return { ...output(), diagnostics: [diagnostic] }; },
		async execute() { return execution(7, 'first\nsecond\n'); },
	} satisfies DifferentialKernelV1;
	const right = {
		name: 'right',
		async compile() {
			const value = output();
			return {
				...value,
				diagnostics: [{ ...diagnostic, code: 'T9999' }],
				emittedModules: value.emittedModules.map((module, index) => index === 0 ? { ...module, code: `${module.code}// changed\n` } : module),
			};
		},
		async execute() { return execution(8, 'second\nfirst\n'); },
	} satisfies DifferentialKernelV1;
	const report = await runDifferentialCase({ fixtureId: 'intentional', input: input(), left, right });
	assert.equal(report.passed, false);
	const paths = report.unexplainedDifferences.map(item => item.path);
	assert.ok(paths.includes('$.compiler.output.diagnostics[0].code'));
	assert.ok(paths.includes('$.compiler.output.emittedModules[1].code'));
	assert.ok(paths.includes('$.runtime.returnValue'));
	assert.ok(paths.includes('$.runtime.stdout'));
	assert.ok(paths.includes('$.runtime.events[0]'));
});

test('expected divergence requires reason and expiry, and stale entries fail closed', async () => {
	const left = { name: 'left', async compile() { return output(); }, async execute() { return execution(7); } } satisfies DifferentialKernelV1;
	const right = { name: 'right', async compile() { return output(); }, async execute() { return execution(8); } } satisfies DifferentialKernelV1;
	const accepted = await runDifferentialCase({
		fixtureId: 'expected', input: input(), left, right, today: '2026-07-30',
		expectedDivergences: [{ path: '$.runtime.returnValue', reason: 'MVP runtime value encoding differs', expiresOn: '2026-08-30' }],
	});
	assert.equal(accepted.passed, true);
	assert.equal(accepted.status, 'expected-divergence');
	const stale = await runDifferentialCase({
		fixtureId: 'stale', input: input(), left, right: left, today: '2026-07-30',
		expectedDivergences: [{ path: '$.runtime.returnValue', reason: 'must be removed when fixed', expiresOn: '2026-08-30' }],
	});
	assert.equal(stale.passed, false);
	assert.equal(stale.staleExpectedDivergences.length, 1);
	await assert.rejects(
		runDifferentialCase({
			fixtureId: 'expired', input: input(), left, right, today: '2026-07-30',
			expectedDivergences: [{ path: '$.runtime.returnValue', reason: 'expired', expiresOn: '2026-07-29' }],
		}),
		DifferentialPolicyError,
	);
});

test('machine-readable and Markdown artifacts identify fixture and field', async () => {
	const left = { name: 'left', async compile() { return output(); }, async execute() { return execution(7); } } satisfies DifferentialKernelV1;
	const right = { name: 'right', async compile() { return output(); }, async execute() { return execution(8); } } satisfies DifferentialKernelV1;
	const report = await runDifferentialCase({ fixtureId: 'artifact', input: input(), left, right });
	const directory = await mkdtemp(resolve(tmpdir(), 'virune-differential-artifact-'));
	try {
		const paths = await writeDifferentialArtifacts(report, directory);
		const json = JSON.parse(await readFile(paths.jsonPath, 'utf8')) as { readonly fixtureId: string; readonly differences: readonly { readonly path: string }[] };
		const summary = await readFile(paths.summaryPath, 'utf8');
		assert.equal(json.fixtureId, 'artifact');
		assert.ok(json.differences.some(item => item.path === '$.runtime.returnValue'));
		assert.match(summary, /artifact/u);
		assert.match(summary, /\$\.runtime\.returnValue/u);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
