import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildProject } from '../src/project/project.js';
import { runDifferentialCase } from '../src/selfhost/differential-harness.js';
import {
	createSelfhostMvpKernel,
	legacyMvpKernel,
	type SelfhostMvpModule,
} from '../src/selfhost/mvp-adapter.js';
import { executeKernelOutputWithNode } from '../src/selfhost/node-executor.js';
import type { KernelInputV1, KernelOutputV1 } from '../src/selfhost/contract.js';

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

const arithmeticSource = 'pub fn add(left: Int, right: Int) -> Int {\n\treturn left + right\n}\n\npub fn main() -> Int {\n\tlet value = add(20, 22)\n\treturn value * 2\n}\n';
const diagnosticSource = 'pub fn main() -> Int {\n\treturn missing\n}\n';
const qualifiedAccessSource = 'pub fn main() -> Int {\n\treturn List.length\n}\n';
const listIndexSource = 'pub fn main() -> Int {\n\tlet values: List<Int> = [20, 22, 24]\n\treturn values[1]\n}\n';
const heterogeneousListSource = 'pub fn main() -> Int {\n\tlet values = [1, "two"]\n\treturn 0\n}\n';
const invalidIndexSource = 'pub fn main() -> Int {\n\tlet values = [1, 2]\n\treturn values[true]\n}\n';
const emptyListSource = 'pub fn main() -> Int {\n\tlet values = []\n\treturn 0\n}\n';
const optionalTypeSource = 'fn keep(value: Int?) -> Int? {\n\tlet current: Int? = value\n\treturn current\n}\n\nfn keepList(values: List<Int>?) -> List<Int>? {\n\treturn values\n}\n\npub fn main() -> Int {\n\treturn 1\n}\n';
const reservedIdentifierSource = 'fn function(value: Int) -> Int {\n\treturn value + 1\n}\n\nfn keep(class: Int) -> Int {\n\treturn class\n}\n\nfn local() -> Int {\n\tlet class = 41\n\treturn class\n}\n\nfn loop() -> Int {\n\tfor class in [42] {\n\t\treturn class\n\t}\n\treturn 0\n}\n\npub fn main() -> Int {\n\treturn function(41)\n}\n';

test('Stage 0 builds the Virune MVP and Legacy/Self-host accepted semantics and runtime are equivalent', async () => {
	const loaded = await loadMvpModule();
	try {
		const request = input(arithmeticSource);
		const selfhost = createSelfhostMvpKernel(loaded.module);
		const [legacyOutput, selfhostOutput] = await Promise.all([
			legacyMvpKernel.compile(request),
			selfhost.compile(request),
		]);
		assert.equal(legacyOutput.accepted, true, JSON.stringify(legacyOutput.diagnostics, null, 2));
		assert.equal(selfhostOutput.accepted, true, JSON.stringify(selfhostOutput.diagnostics, null, 2));
		assert.deepEqual(semanticCompilerEnvelope(selfhostOutput), semanticCompilerEnvelope(legacyOutput));

		const [legacyRuntime, selfhostRuntime] = await Promise.all([
			executeKernelOutputWithNode(request, legacyOutput),
			executeKernelOutputWithNode(request, selfhostOutput),
		]);
		assert.deepEqual(selfhostRuntime, legacyRuntime);
		assert.equal(legacyRuntime.returnValue, 84);
		assert.equal(selfhostRuntime.returnValue, 84);

		const second = await selfhost.compile(request);
		assert.deepEqual(selfhostOutput, second);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('MVP lexer retains token order, spans and EOF across chunk boundaries and skipped text', async () => {
	const loaded = await loadMvpModule();
	try {
		const { lexMvpJson } = await import(pathToFileURL(join(loaded.root, 'lexer.js')).href) as {
			readonly lexMvpJson: (source: string) => { readonly $tag: string; readonly $values: readonly [string] };
		};
		for (const count of [0, 127, 128, 129, 255, 256, 257, 640]) {
			const names = Array.from({ length: count }, (_, index) => `x${index}`);
			const source = names.join(' ');
			const encoded = lexMvpJson(source);
			assert.equal(encoded.$tag, 'Ok');
			const { tokens, diagnostics } = JSON.parse(encoded.$values[0]) as {
				tokens: { kind: string; text: string; span: { start: { offset: number }; end: { offset: number } } }[];
				diagnostics: unknown[];
			};
			assert.deepEqual(diagnostics, []);
			let start = 0;
			const expected = names.map(name => {
				const offset = start;
				start += name.length + 1;
				return [name, offset, offset + name.length];
			});
			assert.deepEqual(tokens.slice(0, -1).map(token => [token.text, token.span.start.offset, token.span.end.offset]), expected);
			const eof = tokens.at(-1);
			assert.ok(eof);
			assert.equal(eof.text, '');
			assert.equal(eof.span.start.offset, source.length);
			assert.equal(eof.span.end.offset, source.length);
		}

		type Position = { offset: number; line: number; column: number };
		type Span = { start: Position; end: Position };
		const { lexMvp } = await import(pathToFileURL(join(loaded.root, 'model.js')).href) as {
			readonly lexMvp: (source: string) => {
				tokens: { text: string; span: Span }[];
				diagnostics: { code: string; span: Span }[];
			};
		};
		const { tokens, diagnostics } = lexMvp('ab(2.3)->"🎲"//匠\r\n \tx#z\t');
		const point = (p: Position) => [p.offset, p.line, p.column];
		assert.deepEqual(tokens.map(t => [t.text, ...point(t.span.start), ...point(t.span.end)]), [
			['ab', 0, 1, 1, 2, 1, 3],
			['(', 2, 1, 3, 3, 1, 4],
			['2.3', 3, 1, 4, 6, 1, 7],
			[')', 6, 1, 7, 7, 1, 8],
			['->', 7, 1, 8, 9, 1, 10],
			['"🎲"', 9, 1, 10, 12, 1, 13],
			['\n', 16, 1, 17, 17, 2, 1],
			['x', 19, 2, 3, 20, 2, 4],
			['z', 21, 2, 5, 22, 2, 6],
			['', 23, 2, 7, 23, 2, 7],
		]);
		assert.deepEqual(diagnostics.map(d => [d.code, ...point(d.span.start), ...point(d.span.end)]), [
			['L0001', 20, 2, 4, 21, 2, 5],
		]);
		for (let i = 1; i <= 5; i++) assert.equal(tokens[i - 1]!.span.end, tokens[i]!.span.start);

		const words = lexMvp('recorded enum2 pubx _record\npub record R {}\ninternal record Q {}\nenum E {}\n"record"');
		assert.deepEqual(words.diagnostics, []);
		assert.deepEqual(words.tokens.map(t => t.text), [
			'recorded', 'enum2', 'pubx', '_record', '\n', '\n', '\n', '\n', '"record"', '',
		]);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('typed MVP lexing and parsing matches the JSON entry points', async () => {
	const loaded = await loadMvpModule();
	try {
		type LexReply = { readonly $tag: string; readonly $values: readonly [string] };
		type Alias = { readonly name: string; readonly target: string };
		const { lexMvpJson } = await import(pathToFileURL(join(loaded.root, 'lexer.js')).href) as {
			readonly lexMvpJson: (source: string) => LexReply;
		};
		const { parseMvpSourceWithAliasesJson, parseMvpWithAliasesJson } = await import(pathToFileURL(join(loaded.root, 'parser.js')).href) as {
			readonly parseMvpSourceWithAliasesJson: (source: string, aliases: readonly Alias[]) => LexReply;
			readonly parseMvpWithAliasesJson: (encoded: string, aliases: readonly Alias[]) => LexReply;
		};
		const fixtures: readonly [string, readonly Alias[], boolean][] = [
			[arithmeticSource, [], true],
			['// 🙂\r\ntype Value = Int\r\npub fn main() -> Value => 42\r\n', [{ name: 'Value', target: 'Int' }], true],
			['pub fn main() -> String => "not closed\n', [], false],
			['pub fn main() -> Int => #\n', [], false],
			['pub fn main() -> Int =>', [], false],
		];
		for (const [source, aliases, valid] of fixtures) {
			const lexed = lexMvpJson(source);
			assert.equal(lexed.$tag, 'Ok');
			const viaJson = parseMvpWithAliasesJson(lexed.$values[0], aliases);
			const direct = parseMvpSourceWithAliasesJson(source, aliases);
			assert.equal(direct.$tag, 'Ok');
			assert.deepEqual(direct, viaJson, source);
			assert.equal((JSON.parse(direct.$values[0]) as { diagnostics: unknown[] }).diagnostics.length === 0, valid, source);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('Legacy/Self-host rejected output has identical diagnostic code, message, and span', async () => {
	const loaded = await loadMvpModule();
	try {
		const report = await runDifferentialCase({
			fixtureId: 'mvp-unknown-name',
			input: input(diagnosticSource),
			left: legacyMvpKernel,
			right: createSelfhostMvpKernel(loaded.module),
		});
		assert.equal(report.status, 'match', JSON.stringify(report.differences, null, 2));
		assert.equal(report.passed, true);
		assert.deepEqual(report.differences, []);
		assert.equal(report.right.compiler.output?.diagnostics[0]?.code, 'L1010');

		const wrongArity = await runDifferentialCase({
			fixtureId: 'mvp-wrong-function-arity',
			input: input('fn id(x: Int) -> Int {\n\treturn x\n}\n\npub fn main() -> Int {\n\treturn id()\n}\n'),
			left: legacyMvpKernel,
			right: createSelfhostMvpKernel(loaded.module),
		});
		assert.equal(wrongArity.status, 'match', JSON.stringify(wrongArity.differences, null, 2));
		assert.equal(wrongArity.right.compiler.output?.diagnostics[0]?.code, 'L2013');
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('qualified access reaches semantic resolution instead of lexer or parser rejection', async () => {
	const loaded = await loadMvpModule();
	try {
		const output = await createSelfhostMvpKernel(loaded.module).compile(input(qualifiedAccessSource));
		assert.equal(output.accepted, false);
		assert.equal(output.diagnostics[0]?.code, 'L1010');
		assert.equal(output.diagnostics[0]?.message, 'Unknown name List.length');
		assert.ok(output.diagnostics.every(item => item.code !== 'L0001' && item.code !== 'L0002'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('List literals and index access lower through checker, emitter, and Node execution', async () => {
	const loaded = await loadMvpModule();
	try {
		const request = input(listIndexSource);
		const output = await createSelfhostMvpKernel(loaded.module).compile(request);
		assert.equal(output.accepted, true, JSON.stringify(output.diagnostics, null, 2));
		assert.deepEqual(output.diagnostics, []);
		const runtime = await executeKernelOutputWithNode(request, output);
		assert.equal(runtime.returnValue, 22);
		assert.equal(runtime.panic, null);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('standalone payload operations preserve variants and only call the mapper on success', async () => {
	const loaded = await loadMvpModule();
	try {
		const request = input(`fn increment(n: Int) -> Int => n + 1
fn positive(n: Int) -> Bool => n > 0
fn compute(x: Int?, r: Result<Int, String>) -> Int {
	let selected = Option.filter(Option.map(x, increment), positive)
	return Option.unwrapOr(selected, 0) + Result.unwrapOr(Result.map(r, increment), 0)
}
pub fn main() -> Int => compute(Some(20), Ok(20)) + compute(None, Err("skip"))
`);
		const output = await createSelfhostMvpKernel(loaded.module).compile(request);
		assert.equal(output.accepted, true, JSON.stringify(output.diagnostics));
		const runtime = await executeKernelOutputWithNode(request, output);
		assert.equal(runtime.panic, null);
		assert.equal(runtime.returnValue, 42);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('standalone mapping canonicalizes Option absence and preserves the Result error', async () => {
	const loaded = await loadMvpModule();
	try {
		const kernel = createSelfhostMvpKernel(loaded.module);
		for (const [family, type, value, expected] of [
			['Option', 'Int?', '7', { $tag: 'None', $values: [] }],
			['Option', 'Int?', 'Some(7)', { $tag: 'Some', $values: [7] }],
			['Option', 'Int?', 'None', { $tag: 'None', $values: [] }],
			['Result', 'Result<Int, String>', 'Ok(7)', { $tag: 'Ok', $values: [7] }],
			['Result', 'Result<Int, String>', 'Err("kept")', { $tag: 'Err', $values: ['kept'] }],
		] as const) {
			const request = input(`fn id(n: Int) -> Int => n\nfn run(x: ${type}) -> ${type} => ${family}.map(x, id)\npub fn main() -> ${type} => run(${value})\n`);
			for (const output of [await legacyMvpKernel.compile(request), await kernel.compile(request)]) {
				assert.equal(output.accepted, true, JSON.stringify(output.diagnostics));
				const runtime = await executeKernelOutputWithNode(request, output);
				assert.equal(runtime.panic, null, value);
				assert.deepEqual(runtime.returnValue, expected, value);
			}
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('List literals reject heterogeneous element types', async () => {
	const loaded = await loadMvpModule();
	try {
		const output = await createSelfhostMvpKernel(loaded.module).compile(input(heterogeneousListSource));
		assert.equal(output.accepted, false);
		assert.equal(output.diagnostics[0]?.code, 'L2043');
		assert.equal(output.diagnostics[0]?.message, 'String cannot be used as Int');
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('index access requires an Int index', async () => {
	const loaded = await loadMvpModule();
	try {
		const output = await createSelfhostMvpKernel(loaded.module).compile(input(invalidIndexSource));
		assert.equal(output.accepted, false);
		assert.equal(output.diagnostics[0]?.code, 'L2043');
		assert.equal(output.diagnostics[0]?.message, 'Bool cannot be used as Int');
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('empty List literals require an inferable element type', async () => {
	const loaded = await loadMvpModule();
	try {
		const output = await createSelfhostMvpKernel(loaded.module).compile(input(emptyListSource));
		assert.equal(output.accepted, false);
		assert.equal(output.diagnostics[0]?.code, 'L2020');
		assert.equal(output.diagnostics[0]?.message, 'Cannot infer the element type of an empty List');
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('optional type suffixes lower through signatures, local annotations, and HIR', async () => {
	const loaded = await loadMvpModule();
	try {
		const request = input(optionalTypeSource);
		const output = await createSelfhostMvpKernel(loaded.module).compile(request);
		assert.equal(output.accepted, true, JSON.stringify(output.diagnostics, null, 2));
		assert.deepEqual(output.diagnostics, []);
		const emittedCode = output.emittedModules.map(module => module.code).join('\n');
		assert.ok(emittedCode.includes('function keep('));
		assert.ok(emittedCode.includes('function keepList('));
		const runtime = await executeKernelOutputWithNode(request, output);
		assert.equal(runtime.returnValue, 1);
		assert.equal(runtime.panic, null);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('JavaScript reserved identifiers are escaped consistently and remain executable', async () => {
	const loaded = await loadMvpModule();
	try {
		const request = input(reservedIdentifierSource);
		const selfhost = createSelfhostMvpKernel(loaded.module);
		const [legacyOutput, selfhostOutput] = await Promise.all([
			legacyMvpKernel.compile(request),
			selfhost.compile(request),
		]);
		assert.equal(legacyOutput.accepted, true, JSON.stringify(legacyOutput.diagnostics, null, 2));
		assert.equal(selfhostOutput.accepted, true, JSON.stringify(selfhostOutput.diagnostics, null, 2));
		assert.deepEqual(semanticCompilerEnvelope(selfhostOutput), semanticCompilerEnvelope(legacyOutput));
		const emittedCode = selfhostOutput.emittedModules.map(module => module.code).join('\n');
		assert.match(emittedCode, /function \$v_function\(value,/u);
		assert.match(emittedCode, /function keep\(\$v_class,/u);
		assert.match(emittedCode, /const \$v_class = 41/u);
		assert.match(emittedCode, /for \(const \$v_class of \[42\]\)/u);
		assert.match(emittedCode, /return \$v_function\(41, \$ctx\)/u);
		assert.doesNotMatch(emittedCode, /\bfunction function\b|\bfunction keep\(class\b|\bconst class\b/u);
		const [legacyRuntime, selfhostRuntime] = await Promise.all([
			executeKernelOutputWithNode(request, legacyOutput),
			executeKernelOutputWithNode(request, selfhostOutput),
		]);
		assert.deepEqual(selfhostRuntime, legacyRuntime);
		assert.equal(selfhostRuntime.returnValue, 42);
		assert.equal(selfhostRuntime.panic, null);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

function semanticCompilerEnvelope(output: KernelOutputV1) {
	return {
		contractVersion: output.contractVersion,
		languageVersion: output.languageVersion,
		platform: output.platform,
		entryPath: output.entryPath,
		accepted: output.accepted,
		diagnostics: output.diagnostics,
		emittedModules: output.emittedModules.map(module => ({
			sourcePath: module.sourcePath,
			outputPath: module.outputPath,
		})),
		dependencies: output.dependencies,
		exportedSymbols: output.exportedSymbols,
		stats: output.stats,
	};
}

let mvpBuild: ReturnType<typeof buildProject> | undefined;

async function loadMvpModule(): Promise<{ readonly root: string; readonly module: SelfhostMvpModule }> {
	// The fixture inputs are fixed; each test still writes, checks, and imports its own copy.
	const result = await (mvpBuild ??= buildProject(mvpRoot, { write: false }));
	const errors = result.diagnostics.filter(item => item.severity === 'error');
	assert.deepEqual(errors.map(item => `${item.code}:${item.message}`), []);

	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'selfhost-mvp-'));
	const configuredOutDir = resolve(mvpRoot, 'dist');
	const outputPaths: string[] = [];
	for (const built of result.modules) {
		if (built.output === undefined || built.outputPath === undefined) continue;
		const outputPath = join(root, relative(configuredOutDir, built.outputPath));
		await mkdir(dirname(outputPath), { recursive: true });
		await writeFile(outputPath, built.output.code);
		outputPaths.push(outputPath);
	}
	for (const outputPath of outputPaths.sort()) {
		try {
			await execFileAsync(process.execPath, ['--check', outputPath]);
		} catch (error) {
			const details = error instanceof Error && 'stderr' in error ? String(error.stderr) : String(error);
			throw new Error(`Generated MVP module ${relative(root, outputPath)} failed syntax validation:\n${details}`);
		}
	}
	const moduleUrl = `${pathToFileURL(join(root, 'main.js')).href}?test=${Date.now()}`;
	return { root, module: await import(moduleUrl) as SelfhostMvpModule };
}

test('standalone String calls and values use the standard text runtime', async () => {
	const loaded = await loadMvpModule();
	try {
		const compiler = createSelfhostMvpKernel(loaded.module);
		for (const expression of [
			'String.endsWith("a🌿", "🌿")',
			'String.join(String.split("a-b-c", "-"), ",") == "a,b,c"',
			'String.toUpperCase(String.trim("  Straße  ")) == "STRASSE"',
			'String.replace("aba", "a", "x") == "xbx"',
			'match String.at("🌱ab", 1) { Some(x) => x == "a", None => false }',
			'match String.at("🌱", 1) { Some(_) => false, None => true }',
		]) {
			const request = input(`pub fn main() -> Bool => ${expression}\n`);
			const actual = await compiler.compile(request);
			assert.equal(actual.accepted, true, JSON.stringify(actual.diagnostics));
			assert.equal((await executeKernelOutputWithNode(request, actual)).returnValue, true, expression);
		}
		const ref = input('pub fn main() -> Bool {\n let suffix = String.endsWith\n return suffix("abc", "c")\n}\n');
		const output = await compiler.compile(ref);
		assert.deepEqual(output.diagnostics, []);
		assert.equal((await executeKernelOutputWithNode(ref, output)).returnValue, true);
		const invalid = await compiler.compile(input('pub fn main() -> Bool => String.endsWith(42, "a")\n'));
		assert.equal(invalid.accepted, false);
		assert.deepEqual(invalid.diagnostics.map(d => d.code), ['L2043']);
		assert.deepEqual(invalid.emittedModules, []);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('standalone Unicode calls preserve normalization forms and extended grapheme boundaries', async () => {
	const loaded = await loadMvpModule();
	try {
		const compiler = createSelfhostMvpKernel(loaded.module);
		for (const [expression, expected] of [
			['String.length(String.normalizeNfc("é"))', 1],
			['String.length(String.normalizeNfd("é"))', 2],
			['String.length(String.normalizeNfkc("ﬁ"))', 2],
			['String.length(String.normalizeNfkd("éﬁ"))', 4],
			['String.graphemeLength("🇯🇵é")', 2],
			['List.length(String.graphemes("👩‍💻"))', 1],
		] as const) {
			const request = input(`pub fn main() -> Int {\n\treturn ${expression}\n}\n`);
			const output = await compiler.compile(request);
			assert.equal(output.accepted, true, JSON.stringify(output.diagnostics));
			const runtime = await executeKernelOutputWithNode(request, output);
			assert.equal(runtime.panic, null);
			assert.equal(runtime.returnValue, expected);
		}
		const collision = await compiler.compile(input('fn String(a: Int) -> Int => a\npub fn main() -> Int => String.graphemeLength("a")\n'));
		assert.equal(collision.accepted, false);
		assert.deepEqual(collision.diagnostics.map(d => d.code), ['L1005']);
		const mixed = await compiler.compile(input('fn Int() -> Int => 7\nfn Url() -> Int => 1\nfn String(a: Int) -> Int => a\npub fn main() -> Int => String.graphemeLength("a")\n'));
		assert.equal(mixed.accepted, false);
		assert.deepEqual(mixed.diagnostics.map(d => [d.code, d.message]).sort(), [
			['L1005', 'Name Int is already defined'],
			['L1005', 'Name String is already defined'],
			['L1005', 'Name Url is already defined'],
		]);
		assert.deepEqual(mixed.emittedModules, []);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});
