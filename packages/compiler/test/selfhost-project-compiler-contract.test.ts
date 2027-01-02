import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeRecord, ViruneMap, viruneEquals } from '@virune/runtime/v2/index.js';
import { BASE_RUNTIME_IMPORT_LINE } from '../src/codegen/runtime-imports.js';
import { buildProject } from '../src/project/project.js';
import { snapshotProjectBuild } from '../src/selfhost/bootstrap-artifact-snapshot.js';
import {
	loadBootstrapCompilerCandidate,
	materializeBootstrapCompilerCandidate,
} from '../src/selfhost/bootstrap-execution-probe.js';
import { createFrontendParseSession } from '../src/selfhost/frontend-parse-session.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';
import { executeKernelOutputWithNode } from '../src/selfhost/node-executor.js';
import { compileWithSelfhostMvp } from '../src/selfhost/mvp-adapter.js';
import { projectCompilerResultToKernelOutput as stageKernelOutput } from '../src/selfhost/stage-compiler-facade.js';
import { createSelfhostProjectKernel, projectCompilerResultToKernelOutput } from '../src/selfhost/project-differential-adapter.js';
import { stageArtifact } from '../src/selfhost/bootstrap-stage-executor.js';
import { materializeBootstrapStageCompiler } from '../src/selfhost/bootstrap-stage-loader.js';
import { kernelInputFromProjectBuild } from '../src/selfhost/bootstrap-stage-runner.js';
import {
	compileWithProjectCompilerBoundary,
	createProjectFrontendSession,
	createCheckedProjectSession,
	hasSelfhostProjectCompilerExports,
	readProjectCompilerCapability,
} from '../src/selfhost/project-compiler-adapter.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const mvpRoot = join(repositoryRoot, 'selfhost', 'mvp');
const temporaryRoot = join(repositoryRoot, '.test-tmp');
const snapshotOptions = {
	stage: 'stage0' as const,
	compilerVersion: '1.0.0',
	runtimeAbi: '1',
	interopAbi: '1',
	seedSha256: 'e'.repeat(64),
};

type ProjectInput = ReturnType<typeof kernelInputFromProjectBuild>;
type GeneratedCompiler = Awaited<ReturnType<typeof loadBootstrapCompilerCandidate>>;

async function buildCompilerFixture() {
	const build = await buildProject(mvpRoot, { write: false });
	return { build, artifact: snapshotProjectBuild(build, snapshotOptions) };
}

let compilerFixture: ReturnType<typeof buildCompilerFixture> | undefined;

async function withGeneratedCompiler<T>(
	run: (module: GeneratedCompiler, input: ProjectInput) => T | Promise<T>,
): Promise<T> {
	await mkdir(temporaryRoot, { recursive: true });
	// Reuse the build of the same sources, but load a fresh compiler for each test.
	const { build, artifact } = await (compilerFixture ??= buildCompilerFixture());
	const root = await materializeBootstrapCompilerCandidate(artifact, temporaryRoot);
	try {
		const module = await loadBootstrapCompilerCandidate(root, 'dist/main.js');
		return await run(module, kernelInputFromProjectBuild(build));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function focusedProjectInput(input: ProjectInput): ProjectInput {
	return {
		...input,
		entryPath: 'src/main.virune',
		sources: [
			{ path: 'src/helper.virune', text: '' },
			{ path: 'src/main.virune', text: '' },
		],
	};
}

function compilerReturning(module: GeneratedCompiler, result: unknown) {
	return {
		...module,
		compileProjectMvp: (_request: string) => ({
			$tag: 'Ok' as const,
			$values: [JSON.stringify(result)] as const,
		}),
	};
}

test('project documentation diagnostics keep UTF-16 comment ranges and the declaring source', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const dep = 'src/value.virune';
		const main = 'import { value } from "./value.virune"\npub fn main() -> Int => value()\n';
		const value = 'pub fn value() -> Int => 42\n';
		const compiler = createSelfhostProjectKernel(module);
		for (const [entry, helper, codes] of [
			['/// import 🌎\n' + main, value, ['L0012']],
			[main, '// 🌱\n  //! late 🌎\n  //! second\n' + value, ['L0011']],
			[main, '//! first\n\n//! second 🌱\n' + value, ['L0013']],
			[main, '/// A🌎\n\n/// B\n' + value, ['L0013']],
			[main, '/// A🌎\n\n/// B\n// detached\n' + value, ['L0010', 'L0010']],
			[main, value + '/// missing 🌱\n', ['L0010']],
			[main, value.trimEnd() + ' /// inline 🌱\n', ['L0010']],
			[main, 'fn f() -> Int {\n /// local\n return 42\n}\n' + value, ['L0012']],
			['/// import 🌱\n' + main, '// plain\n//! late\n' + value + '/// end\n', ['L0012', 'L0011', 'L0010']],
			[main, '//! 🌎\n/// 🌱\n\n' + value, []],
		] as const) {
			const sources = [
				{ path: dep, text: helper.replaceAll('\n', '\r\n') },
				{ path: entryPath, text: entry.replaceAll('\n', '\r\n') },
			];
			const request = { ...input, entryPath, sources };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), codes, helper);
			const actual = await compiler.compile(request);
			assert.deepEqual(actual.diagnostics, stable.diagnostics, helper);
			assert.equal(actual.accepted, stable.accepted);
			assert.deepEqual(actual.emittedModules, stable.accepted ? stable.emittedModules : []);
		}
	});
});

test('project kernel call arity diagnostics match Legacy through nested calls', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const call of ['read()', 'read(1, 2)', 'read(read())', 'read("🚀", 2)']) {
			const declaration = call.includes('🚀')
				? '// 🚀\nfn read(n: String) -> Int => 1'
				: 'fn read(n: Int) -> Int => n';
			const text = declaration + '\npub fn main() -> Int => ' + call + '\n';
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const raw = compileWithProjectCompilerBoundary(module, project);
			const kernel = projectCompilerResultToKernelOutput(raw);
			assert.equal(stable.diagnostics[0]?.code, 'L2013');
			assert.equal(kernel.accepted, false);
			const { start, end } = raw.diagnostics[0]!.span;
			assert.equal(text.slice(start.offset, end.offset), call === 'read(read())' ? 'read()' : call);
			assert.deepEqual(kernel.diagnostics, stable.diagnostics);
			assert.deepEqual(stageKernelOutput(raw).diagnostics, stable.diagnostics);
		}
	});
});

test('generated compiler exposes deterministic integrated full-language capability', async () => {
	await withGeneratedCompiler((module) => {
		assert.equal(hasSelfhostProjectCompilerExports(module), true);
		const first = readProjectCompilerCapability(module);
		const second = readProjectCompilerCapability(module);
		assert.deepEqual(first, second);
		assert.deepEqual(first, {
			contractVersion: '1',
			ready: true,
			requestSchema: 'virune.selfhost.project-compiler.request.v1',
			resultSchema: 'virune.selfhost.project-compiler.result.v2',
			blockers: [],
		});
	});
});

test('call statements preserve emitted calls and require explicit discard for must-use results', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [declaration, statement, expected] of [
			['fn step() -> Unit => Unit', 'step()', true],
			['fn step() -> Int => 1', 'step()', true],
			['fn step() -> Result<Int, String>? => None', 'step()', true],
			['fn step() -> Option<Result<Int, String>> => None', 'step()', true],
			['fn step() -> Future<Int>? => None', 'step()', false],
			['fn step() -> Result<Int, String> => Ok(1)', 'step()', false],
			['async fn step() -> Int => 1', 'step()', false],
			['fn step() -> Result<Int, String> => Ok(1)', 'discard step()', true],
			['fn step(x: Int) -> Int => x', 'step(true)', false],
		] as const) {
			const text = `${declaration}\npub fn main() -> Int {\n ${statement}\n return 42\n}\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const result = await kernel.compile(request);
			assert.equal(legacy.accepted, expected, text);
			assert.equal(result.accepted, expected, text);
			assert.deepEqual(result.diagnostics, legacy.diagnostics, text);
			assert.deepEqual(result.emittedModules.map(item => item.code), legacy.emittedModules.map(item => item.code), text);
		}
	});
});

test('declaration and local annotation lookup distinguish source names from inferred Future values', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [text, accepted] of [
			['record Entry { job: List<Future<Int>> }\nfn read(x: Entry) -> Int => 1', false],
			['type Work = Future<Int>?\nfn read(x: Work) -> Int => 1', false],
			['fn read() -> Int {\n let x: Future<Int>? = None\n return 1\n}', false],
			['fn read() -> Int {\n let x: List<Missing> = []\n return 1\n}', false],
			['fn read() -> Int {\n if true {\n let x: Option<Missing> = None\n }\n return 1\n}', false],
			['type Future = Int\nfn read(x: Future) -> Future => x', true],
			['record Future<T> { id: T }\nfn read(x: Future<Int>) -> Int => x.id', true],
			['fn read(v: Ticket) -> Int {\n let x: Ticket = v\n return 1\n}\nrecord Ticket { id: Int }', true],
		] as const) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text: text + '\n' }] };
			const legacy = await compileWithLegacyKernel(request);
			const result = await kernel.compile(request);
			assert.equal(legacy.accepted, accepted, text);
			assert.equal(result.accepted, accepted, text);
			assert.deepEqual(result.diagnostics, legacy.diagnostics, text);
			if (!accepted) assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('call statements use declared attributes and preserve invocation semantics', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const job = 'record Job<T> { id: T }\nfn step() -> Job<Int> => Job { id: 1 }';
		for (const [declaration, statement, accepted] of [
			[job, 'step()', true],
			['@mustUse\n' + job, 'step()', false],
			['@mustUse\n' + job, 'discard step()', true],
			['@mustUse\nrecord Job { id: Int }\nfn step() -> Job? => None', 'step()', true],
			['record Future { id: Int }\nfn step() -> Future => Future { id: 2 }', 'step()', true],
			['fn step() -> Int => 42', '(step)()', true],
			['', 'Map.empty<Int, String>()', true],
			['', 'Set.empty<Int>()', true],
			['', 'String.length("名")', true],
			['@mustUse\nfn step() -> Int => 1', 'step()', false],
			['@mustUse(1)\nrecord Job { id: Int }', 'String.length("名")', false],
			['@mustUse\n@mustUse\nrecord Job { id: Int }', 'String.length("名")', false],
		] as const) {
			const text = `// 😀\n${declaration}\npub fn main() -> Int {\n ${statement}\n return 42\n}\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const result = await kernel.compile(request);
			assert.equal(legacy.accepted, accepted, text);
			assert.equal(result.accepted, accepted, text);
			assert.deepEqual(result.diagnostics, legacy.diagnostics, text);
			if (accepted) {
				assert.equal((await executeKernelOutputWithNode(request, result)).returnValue, 42, text);
			} else {
				assert.deepEqual(result.emittedModules, []);
			}
		}
	});
});

test('call statements keep declared types distinct from async results across signatures and wrappers', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const future = 'record Future<T> { id: T }';
		for (const [declaration, type, statement, code] of [
			[future, 'Future<Int>', 'step(x)', undefined],
			[future, 'Future<Int>', 'let callback = step\n callback(x)', undefined],
			[future, 'Future<Int>', '(step)(x)', undefined],
			['@mustUse\n' + future, 'Future<Int>', 'let callback = step\n callback(x)', 'L2097'],
			[future, 'Future<Int>', 'work()', 'L2097'],
			[future, 'Future<Int>', 'let callback = work\n callback()', 'L2097'],
			[future, 'Future<Int>', 'let v = Some(x)\n return match v {\n Some(item) => await item\n None => 2\n }', 'L2023'],
			[future, 'Future<Int>', 'let v = Some(work())\n return match v {\n Some(item) => await item\n None => 2\n }', undefined],
			['', 'MutableBytes', 'step(x)', 'L2097'],
			['', 'MutableBytes', 'let callback = step\n callback(x)', 'L2097'],
			['', 'MutableBytes', 'discard step(x)', undefined],
			['', 'Bytes', 'step(x)', undefined],
		] as const) {
			const body = statement.includes('return ') ? statement : statement + '\n return 1';
			const text = [
				'// 😀', declaration, 'fn step(x: ' + type + ') -> ' + type + ' => x',
				'async fn work() -> Int => 1', 'async fn runIt(x: ' + type + ') -> Int {',
				' ' + body, '}', 'pub fn main() -> Int => 1', '',
			].join('\n');
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const result = await kernel.compile(request);
			assert.equal(legacy.accepted, code === undefined, text);
			assert.equal(legacy.diagnostics[0]?.code, code, text);
			assert.equal(result.accepted, legacy.accepted, text);
			assert.deepEqual(result.diagnostics, legacy.diagnostics, text);
			if (code !== undefined) assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('changing only the imported must-use attribute rechecks the caller under its visible type name', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const [annotated, discard, expectedChecks] of [
			[false, false, 2], [false, false, 0], [true, false, 2],
			[true, false, 0], [true, true, 1], [false, false, 2],
		] as const) {
			const prefix = annotated ? '@mustUse\n' : '';
			const provider = prefix + 'pub record Job { id: Int }\npub fn make() -> Job => Job { id: 42 }\n';
			const statement = discard ? 'discard make()' : 'make()';
			const text = `import { Job as Work, make } from "./helper.virune"\npub fn main() -> Int {\n ${statement}\n return 1\n}\n`;
			const request = { ...input, entryPath, sources: [
				{ path: 'src/helper.virune', text: provider }, { path: entryPath, text },
			] };
			const legacy = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const cached = session.compile(request);
			assert.equal(legacy.accepted, !annotated || discard);
			assert.equal(cached.accepted, legacy.accepted);
			assert.deepEqual(projectCompilerResultToKernelOutput(cached).diagnostics, legacy.diagnostics);
			assert.deepEqual({ ...cached, stats: fresh.stats }, fresh);
			assert.equal(cached.stats.checkedModules, expectedChecks);
			assert.equal(cached.stats.reusedCheckedModules, 2 - expectedChecks);
		}
	});
});

test('unresolved callees report name spans and check independent arguments in the current scope', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const body of [
			'missing (arg, other)\n return 42',
			'discard missing(unknown())\n return 42',
			'let y = missing(\n arg,\n 2\n)\n return 42',
			'return step(missing())',
			'arg(other)\n return 42',
			'(arg)(other, missing(unknown))\n return 42',
			'discard (absent)(other)\n return 42',
			'return ((absent))((arg)(), other)',
			'if true {\n missing(arg)\n }\n return 42',
		]) {
			const text = `fn step(x: Int) -> Int => x\npub fn main() -> Int {\n let arg = 1\n ${body}\n}\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const result = await kernel.compile(request);
			assert.equal(legacy.accepted, false, text);
			assert.equal(result.accepted, false, text);
			assert.deepEqual(result.diagnostics, legacy.diagnostics, text);
		}
	});
});

test('multi-line function bodies retain exact output across line batches', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const count of [0, 63, 64, 65, 130]) {
			const statements = Array.from({ length: count }, (_, i) => `let line${i} = ${i}\n`).join('');
			const text = `pub fn main() -> Int {\n${statements}return 42\n}\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.equal(legacy.accepted, true, JSON.stringify(legacy.diagnostics));
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			assert.deepEqual(result.emittedModules.map(item => item.code), legacy.emittedModules.map(item => item.code));
		}
	});
});

test('valid empty project flows through parse, link, semantics, lowering, and deterministic emission', async () => {
	await withGeneratedCompiler((module, input) => {
		const projectInput = focusedProjectInput(input);
		const first = compileWithProjectCompilerBoundary(module, projectInput);
		const second = compileWithProjectCompilerBoundary(module, projectInput);
		assert.deepEqual(first, second);
		assert.equal(first.accepted, true);
		assert.deepEqual(first.diagnostics, []);
		assert.deepEqual(first.dependencies, []);
		assert.deepEqual(first.exportedSymbols, []);
		assert.deepEqual(first.emittedModules.map(item => item.outputPath), [
			'.selfhost-output/src/helper.js',
			'.selfhost-output/src/main.js',
		]);
		assert.ok(first.emittedModules.every(item => item.code.startsWith(`${BASE_RUNTIME_IMPORT_LINE}\n`)));
		assert.ok(first.emittedModules.every(item => !/Generated by Virune self-host/u.test(item.code)));
		assert.deepEqual(first.stats, {
			parsedModules: 2,
			reusedParsedModules: 0,
			checkedModules: 2,
			reusedCheckedModules: 0,
			emittedModules: 2,
			reusedEmittedModules: 0,
			invalidatedModules: 0,
		});
	});
});

test('Pure Core MVP modules emit canonical exports in project order', async () => {
	await withGeneratedCompiler((module, input) => {
		const projectInput: ProjectInput = {
			...focusedProjectInput(input),
			sources: [
				{
					path: 'src/helper.virune',
					text: 'pub fn helper() -> Int {\n\treturn 1\n}\n',
				},
				{
					path: 'src/main.virune',
					text: 'pub fn main() -> Int {\n\treturn 2\n}\n',
				},
			],
		};
		const result = compileWithProjectCompilerBoundary(module, projectInput);
		assert.equal(result.accepted, true);
		assert.deepEqual(result.diagnostics, []);
		assert.deepEqual(result.exportedSymbols, [
			{ modulePath: 'src/helper.virune', name: 'helper', declarationKind: 'FunctionDeclaration' },
			{ modulePath: 'src/main.virune', name: 'main', declarationKind: 'FunctionDeclaration' },
		]);
		assert.equal(result.emittedModules.length, 2);
		assert.match(result.emittedModules[0]?.code ?? '', /export function helper/u);
		assert.match(result.emittedModules[1]?.code ?? '', /export function main/u);
	});
});

test('unsafe module and extern placement is checked at each unsafe keyword before lowering', async () => {
	await withGeneratedCompiler(async (compiler, input) => {
		const directive = 'unsafe module\n';
		const external = 'unsafe extern js "./ffi.js" {}\n';
		const body = 'pub fn main() -> Int => 42\n';
		for (const [entryPath, source, expected] of [
			['main.virune', directive, ['L4009']],
			['src/main.virune', directive + body, ['L4009']],
			['src/main.virune', external + body, ['L4007', 'L4008']],
			['src/main.virune', directive + external, ['L4009', 'L4008']],
			['src/main.virune', directive + external + external.replace('ffi.js', 'other.js'), ['L4009', 'L4008', 'L4008']],
			['src/main.virune', 'unsafe    module\n  unsafe   extern js "example" {\n fn load() -> Int = "load"\n}\n', ['L4009', 'L4008']],
			['ffi/main.virune', external, ['L4007']],
			['ffi/nested/main.virune', external, ['L4007']],
			['ffi-extra/main.virune', external, ['L4007', 'L4008']],
			['src/ffi/main.virune', external, ['L4007', 'L4008']],
			['ffi/main.virune', body, []],
			['src/main.virune', body, []],
		] as const) {
			const text = ('// 🌱\n' + source).replaceAll('\n', '\r\n');
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), expected, entryPath + text);
			for (const { span } of stable.diagnostics) {
				assert.equal(text.slice(span.start.offset, span.end.offset + 1), 'unsafe', entryPath + text);
			}
			const raw = compileWithProjectCompilerBoundary(compiler, request);
			for (const { span } of raw.diagnostics) {
				assert.equal(text.slice(span.start.offset, span.end.offset), 'unsafe', entryPath + text);
			}
			const actual = projectCompilerResultToKernelOutput(raw);
			assert.deepEqual(actual.diagnostics, stable.diagnostics, entryPath + text);
			assert.equal(actual.accepted, expected.length === 0, text);
			if (!actual.accepted) assert.deepEqual(actual.emittedModules, [], text);
		}
		// Valid placement must not be rejected by this check. General extern
		// lowering is a separate capability of the project compiler.
		const entryPath = 'ffi/nested/main.virune';
		for (const text of [directive + body, directive + external + body, external.slice('unsafe '.length) + body]) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			assert.equal((await compileWithLegacyKernel(request)).accepted, true, text);
			const actual = compileWithProjectCompilerBoundary(compiler, request);
			assert.deepEqual(actual.diagnostics.filter(d => ['L4007', 'L4008', 'L4009'].includes(d.code)), [], text);
		}
	});
});

test('unsafe placement diagnostics follow the declaring module and retain independent errors', async () => {
	await withGeneratedCompiler(async (compiler, input) => {
		const entryPath = 'src/main.virune';
		const helper = 'src/service.virune';
		const sources = [
			{ path: helper, text: '// 🌿\nunsafe module\nunsafe extern js "ffi" {}\npub fn answer() -> Int => 42\n' },
			{ path: entryPath, text: 'import { answer } from "./service.virune"\nunsafe extern js "another" {}\npub fn main() -> Int => answer()\n' },
		];
		const request = { ...input, entryPath, sources };
		const stable = await compileWithLegacyKernel(request);
		assert.deepEqual(stable.diagnostics.map(d => [d.sourcePath, d.code]), [
			[entryPath, 'L4007'], [entryPath, 'L4008'], [helper, 'L4009'], [helper, 'L4008'],
		]);
		for (const order of [sources, [...sources].reverse()]) {
			const actual = await createSelfhostProjectKernel(compiler).compile({ ...request, sources: order });
			assert.deepEqual(actual.diagnostics, stable.diagnostics);
			assert.deepEqual(actual.emittedModules, []);
		}
	});
});

test('a bare CR cannot hide the next declaration in a comment during lowering', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('c'.repeat(64), compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV4, { reuseModuleBodies: true, deltaReply: true },
		);
		const entryPath = 'src/main.virune';
		const body = 'pub fn main() -> Int => 42';
		for (const [text, accepted] of [
			['// 😀\r\n' + body, true],
			['// 😀\r' + body, false],
			['// 😀\r\r' + body, false],
			['// 😀\r\r\n' + body, false],
			['// 😀\n' + body, true],
			['// 😀\r\npub fn main() -> Int => (20 +\r22)', false],
			['record X { a: Int\r b: Int }\n' + body, false],
			['record X { a: Int,\r\n b: Int }\n' + body, true],
			['enum X { A,\r B }\n' + body, false],
			['enum X { A,\r\n B }\n' + body, true],
			['@jsExport\r' + body, false],
			['@jsExport\r\n' + body, true],
			[body + '\r\t', false],
			// Legacy appends an LF at EOF, completing this last CRLF.
			[body + '\r', true],
			['// 😀\r\n' + body, true],
		] as const) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const cached = session.compile(request);
			const standalone = await compileWithSelfhostMvp(module, request);
			assert.equal(legacy.accepted, accepted);
			assert.equal(fresh.accepted, accepted);
			assert.deepEqual({ ...cached, stats: fresh.stats }, fresh);
			assert.deepEqual(projectCompilerResultToKernelOutput(cached).diagnostics, legacy.diagnostics);
			assert.equal(standalone.accepted, accepted);
			if (accepted) {
				assert.match(cached.emittedModules[0]!.code, /export function main\(/u);
				assert.match(standalone.emittedModules[0]!.code, /export function main\(/u);
			} else {
				assert.equal(cached.diagnostics[0]?.code, 'L0001');
				assert.equal(standalone.diagnostics[0]?.code, 'L0001');
				assert.deepEqual(cached.emittedModules, []);
				assert.deepEqual(standalone.emittedModules, []);
			}
		}
	});
});

test('malformed project source returns path-aware frontend diagnostics before project linking', async () => {
	await withGeneratedCompiler((module, input) => {
		const projectInput = focusedProjectInput(input);
		const malformedInput: ProjectInput = {
			...projectInput,
			sources: projectInput.sources.map(source => source.path === projectInput.entryPath
				? { ...source, text: 'pub fn broken(' }
				: source),
		};
		const result = compileWithProjectCompilerBoundary(module, malformedInput);
		assert.equal(result.accepted, false);
		assert.equal(result.stats.parsedModules, projectInput.sources.length);
		assert.equal(result.stats.checkedModules, 0);
		assert.equal(result.stats.emittedModules, 0);
		assert.ok(result.diagnostics.length > 0);
		const entryDiagnostic = result.diagnostics.find(item => item.sourcePath === projectInput.entryPath);
		assert.ok(entryDiagnostic);
		assert.match(entryDiagnostic.code, /^L/u);
		assert.equal(entryDiagnostic.severity, 'error');
		assert.ok(entryDiagnostic.span.start.line >= 1);
		assert.ok(entryDiagnostic.span.end.offset >= entryDiagnostic.span.start.offset);
	});
});

test('invalid type modifiers are reported before alias lowering and linking', async () => {
	await withGeneratedCompiler((module, input) => {
		const entryPath = 'src/main.virune';
		const text = 'pub internal type Count = Int\nasync record Box { value: Count }\npub fn main() -> Int => 42\n';
		const result = compileWithProjectCompilerBoundary(module, { ...input, entryPath, sources: [{ path: entryPath, text }] });
		assert.equal(result.accepted, false);
		assert.deepEqual(result.diagnostics.map(d => [d.sourcePath, d.code, d.message, d.span.start.offset]), [
			[entryPath, 'L0002', 'Unexpected token pub', 0],
			[entryPath, 'L0002', 'Unexpected token async', text.indexOf('async')],
		]);
		assert.deepEqual(result.exportedSymbols, []);
		assert.deepEqual(result.emittedModules, []);
		assert.equal(result.stats.checkedModules, 0);
	});
});

test('project preview aligns missing block closers at physical EOF', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (text: string): ProjectInput => ({
			...input, entryPath, sources: [{ path: entryPath, text }],
		});
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV1,
		);
		for (const text of [
			'pub fn main() -> Int {',
			'pub fn main() -> Int {\n\treturn 42',
			'//! 日本語😀\r\npub fn main() -> Int {\r\n\treturn 42\r\n',
			'pub fn main() -> Int {\n\treturn 42 // 😀',
		]) {
			const broken = request(text);
			const stable = await compileWithLegacyKernel(broken);
			const lineEnd = text.lastIndexOf('\n');
			const eof = { offset: text.length, line: text.split('\n').length, column: text.length - lineEnd };
			assert.deepEqual(stable.diagnostics.map(item => [item.code, item.message, item.span]), [
				['L0002', 'Expected RBrace, received end of file', { start: eof, end: eof }],
			]);
			for (const result of [
				await kernel.compile(broken),
				projectCompilerResultToKernelOutput(session.compile(broken)),
				projectCompilerResultToKernelOutput(session.compile(broken)),
			]) {
				assert.equal(result.accepted, false);
				assert.deepEqual(result.diagnostics, stable.diagnostics);
				assert.deepEqual(result.emittedModules, []);
			}
		}
		const repaired = request('pub fn main() -> Int {\n\treturn 42 // 😀\n}\n');
		const result = session.compile(repaired);
		assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
		assert.equal((await executeKernelOutputWithNode(repaired, await kernel.compile(repaired))).returnValue, 42);
	});
});

test('data annotations use the same provider bindings as function signatures', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('imported-annotations', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const template of ['record Box<T> { value: TYPE }', 'enum Box<T> { Item(T, TYPE) }']) {
			for (const [binding, type, accepted] of [
				['type { Token as Local }', 'List<Local?>', true],
				['type { Token as Local }', 'List<Token?>', false],
				['{ Token as Local }', 'Missing', false],
				['{ make }', 'make', false],
				['{ make }', 'T', true],
				['{ make }', 'Later', true],
				['type { Token as Local }', 'List<Local?>', true],
			] as const) {
				const text = '//! 🎲\r\nimport ' + binding + ' from "./model.virune"\n'
					+ template.replace('TYPE', type) + '\nrecord Later { id: Int }\npub fn main() -> Int => 42\n';
				const request = { ...input, entryPath, sources: [
					{ path: entryPath, text },
					{ path: 'src/model.virune', text: 'pub record Token { value: Int }\npub fn make() -> Int => 7\n' },
				] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = await kernel.compile(request);
				const checked = projectCompilerResultToKernelOutput(session.compile(request));
				assert.equal(stable.accepted, accepted, text);
				for (const result of [fresh, checked]) {
					assert.equal(result.accepted, accepted, text);
					assert.deepEqual(result.diagnostics, stable.diagnostics, text);
					if (!accepted) assert.deepEqual(result.emittedModules, []);
				}
				assert.deepEqual(checked.emittedModules, fresh.emittedModules);
			}
		}
	});
});

test('function types check effect names even in unused declarations', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const declaration of [
			'type Handler = fn(Int) -> Int uses Unknown',
			'fn ignore(handler: fn(Int) -> Int uses Unknown) -> Int => 42',
			'record Container { callback: async fn() -> Int uses Console, Unknown }',
			'record Container { callback: fn(fn() -> Int uses Unknown) -> Int }',
			'record Container { callback: fn() -> Int uses Console }',
			'record Container { callback: fn() -> Int uses * }',
			'record Container { callback: List<fn() -> Int uses *> }',
			'enum Container { Wrap(fn() -> Int uses *) }',
			'enum Container { Wrap(Int, List<fn() -> Int uses *>) }',
			'enum Container { Wrap(List<fn() -> Int uses *>, List<fn() -> Int uses *>) }',
			'enum Container { Wrap(fn() -> Int uses Console) }',
		]) {
			const text = '//! 🎲\r\n' + declaration + '\npub fn main() -> Int => 42\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			const expected = declaration.includes('Unknown') ? ['L2085'] : declaration.includes('uses *') ? ['L2113'] : [];
			assert.equal(stable.accepted, expected.length === 0, declaration);
			assert.equal(candidate.accepted, stable.accepted, declaration);
			assert.deepEqual(candidate.diagnostics, stable.diagnostics, declaration);
			if (!stable.accepted) {
				assert.deepEqual(candidate.diagnostics.map(item => item.code), expected);
				assert.deepEqual(candidate.emittedModules, []);
			}
		}
	});
});

test('standalone MVP rejects imports after functions and erased record declarations', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const before of ['fn before() -> Int => 1', 'record Before { id: Int }', 'enum Mode { On, Off }']) {
			const text = ['// 😀', before, 'import { get } from "./helper.virune"', 'pub fn main() -> Int => 7', ''].join('\r\n');
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const actual = await compileWithSelfhostMvp(module, request);
			assert.equal(stable.diagnostics[0]?.code, 'L0002');
			assert.equal(actual.accepted, false, text);
			assert.deepEqual(actual.diagnostics, stable.diagnostics, text);
			assert.deepEqual(actual.emittedModules, []);
		}
		const comment = '// fn after import\nimport { get } from "./helper.virune"\npub fn main() -> String => "import"\n';
		const control = await compileWithSelfhostMvp(module, { ...input, entryPath, sources: [{ path: entryPath, text: comment }] });
		assert.equal(control.accepted, true);
	});
});

test('project preview rejects imports after declarations and accepts a reordered module', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('import-order', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV4, { reuseModuleBodies: true, deltaReply: true },
		);
		for (const [clause, declaration] of [
			['import { get } from "./helper.virune"', 'fn before() -> Int => get()'],
			['import type { A as Label } from "./helper.virune"', 'fn before() -> Int => 7'],
			['pub import type { A } from "./helper.virune"', 'fn before() -> Int => 7'],
		] as const) {
			for (const late of [false, true, true, false]) {
				const lines = late ? [declaration, clause] : [clause, declaration];
				const text = ['// 😀', ...lines, 'pub fn main() -> Int => before()', ''].join('\r\n');
				const sources = [
					{ path: 'src/helper.virune', text: 'pub record A { id: Int }\npub fn get() -> Int => 8\n' },
					{ path: entryPath, text },
				];
				const request = { ...input, entryPath, sources };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				const cached = session.compile(request);
				assert.equal(stable.accepted, !late, text);
				assert.equal(fresh.accepted, stable.accepted, text);
				assert.deepEqual({ ...cached, stats: fresh.stats }, fresh, text);
				if (late) {
					assert.equal(fresh.diagnostics[0]?.code, 'L0002');
					assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics[0], stable.diagnostics[0], text);
					assert.deepEqual(fresh.emittedModules, []);
				} else {
					assert.ok(fresh.emittedModules.some(item => item.sourcePath === entryPath));
				}
			}
		}
	});
});

test('project preview aligns the missing parameter closer before a return arrow', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (text: string): ProjectInput => ({
			...input, entryPath, sources: [{ path: entryPath, text }],
		});
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV1,
		);
		for (const tail of ['?', 'extra', 'next: Int', '==', '"😀"', '[Int]']) {
			const broken = request('//! 🎲\r\nfn take(v: Int?' + tail + ') -> Int => 42\npub fn main() -> Int => 42\n');
			const stable = await compileWithLegacyKernel(broken);
			assert.equal(stable.accepted, false);
			assert.equal(stable.diagnostics.length, 1);
			for (const result of [await kernel.compile(broken), projectCompilerResultToKernelOutput(session.compile(broken))]) {
				assert.equal(result.accepted, false);
				assert.deepEqual(result.diagnostics, stable.diagnostics);
				assert.deepEqual(result.emittedModules, []);
			}
		}
		for (const text of [
			'pub fn main( -> Int {\n',
			'//! 日本語😀\r\npub fn main( -> Int {\r\n',
			'//! \uD801\r\npub fn main( -> Int {\r\n',
			'//! \uDC00\r\npub fn main( -> Int {\r\n',
			'//! \uE000\r\npub fn main( -> Int {\r\n',
		]) {
			const broken = request(text);
			const stable = await compileWithLegacyKernel(broken);
			const offset = text.indexOf('->');
			const preceding = text.slice(0, offset);
			const line = preceding.split('\n').length;
			const column = offset - preceding.lastIndexOf('\n');
			assert.deepEqual(stable.diagnostics[0], {
				code: 'L0002', severity: 'error', message: 'Expected RParen, received ->', sourcePath: entryPath,
				span: { start: { offset, line, column }, end: { offset: offset + 1, line, column: column + 1 } },
			});
			for (const result of [
				await kernel.compile(broken),
				projectCompilerResultToKernelOutput(session.compile(broken)),
				projectCompilerResultToKernelOutput(session.compile(broken)),
			]) {
				assert.equal(result.accepted, false);
				assert.deepEqual(result.diagnostics, stable.diagnostics);
				assert.deepEqual(result.emittedModules, []);
			}
		}
		const fixed = request('pub fn main() -> Int => 42\n');
		const result = projectCompilerResultToKernelOutput(session.compile(fixed));
		assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
		assert.equal((await executeKernelOutputWithNode(fixed, result)).returnValue, 42);
	});
});

test('project preview preserves the JS-facing Option shape and Virune-facing value', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (text: string): ProjectInput => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV1,
		);
		const unannotated = 'pub fn main() -> Int? => Some(42)\n';
		for (const [text, value] of [
			[unannotated, { $tag: 'Some', $values: [42] }],
			['@jsExport\n' + unannotated, 42],
			['@jsExport ' + unannotated, 42],
			['@jsExport()\t' + unannotated, 42],
			['@jsExport(// )\r\n) ' + unannotated, 42],
			['@jsExport pub fn value() -> Int? => Some(42)\npub fn main() -> Int? => value()\n', { $tag: 'Some', $values: [42] }],
			['@jsExport\npub fn main() -> Int? => None\n', { $type: 'undefined' }],
			['@jsExport\npub fn value() -> Int? => Some(42)\npub fn main() -> Int? => value()\n', { $tag: 'Some', $values: [42] }],
			[unannotated, { $tag: 'Some', $values: [42] }],
		] as const) {
			const project = request(text);
			const stable = await compileWithLegacyKernel(project);
			const fresh = await kernel.compile(project);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, true, JSON.stringify(fresh.diagnostics));
			for (const result of [fresh, projectCompilerResultToKernelOutput(session.compile(project)), projectCompilerResultToKernelOutput(session.compile(project))]) {
				assert.deepEqual(result.emittedModules, fresh.emittedModules);
				assert.deepEqual((await executeKernelOutputWithNode(project, result)).returnValue, value);
			}
			assert.deepEqual((await executeKernelOutputWithNode(project, stable)).returnValue, value);
		}
	});
});

test('private expression functions infer results before forward references are checked', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const [body, value] of [
			['fn answer() => 42', 42],
			['fn answer() => add(41)\nfn add(n: Int) => n + 1', 42],
			['fn answer() => choose(true)\nfn choose(b: Bool) => if b then 42 else 0', 42],
			['fn answer() => match List.first(numbers()) { Some(n) => n, None => 0 }\nfn numbers() => [42]', 42],
		] as const) {
			for (const type of ['Int', 'Bool']) {
				const main = 'pub fn main() -> ' + type + ' => answer()';
				for (const lines of [[main, body], [body, main]]) {
					const text = lines.join('\n') + '\n';
					const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
					const result = await kernel.compile(project);
					assert.equal(result.accepted, type === 'Int', text + JSON.stringify(result.diagnostics));
					if (result.accepted) {
						assert.deepEqual(result.diagnostics, []);
						assert.equal((await executeKernelOutputWithNode(project, result)).returnValue, value);
					} else {
						assert.deepEqual(result.diagnostics.map(d => d.code), ['L2043'], text);
						assert.deepEqual(result.emittedModules, []);
					}
				}
			}
		}
	});
});

test('private result inference rejects erroneous expressions and unresolved dependencies', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const [text, code] of [
			['fn f() => g()\nfn g() => f()\npub fn main() -> Int => f()', 'SHP3313'],
			['fn f() => f()\npub fn main() -> Int => f()', 'SHP3313'],
			['fn read() => f()\nfn f() => g()\nfn g() => f()\npub fn main() -> Int => read()', 'SHP3313'],
			['fn read() => f()\nfn f() => missing\npub fn main() -> Int => read()', 'L1010'],
			['fn f() => missing\npub fn main() -> Int => f()', 'L1010'],
			['fn f() => true\npub fn main() -> Int => f()', 'L2043'],
			['pub fn main() => 42', 'L2001'],
			['async fn f() => 42\npub fn main() -> Int => 42', 'L2002'],
		] as const) {
			const result = await kernel.compile({ ...input, entryPath, sources: [{ path: entryPath, text: text + '\n' }] });
			assert.equal(result.accepted, false, text);
			assert.deepEqual(result.diagnostics.map(d => d.code), [code], text);
			assert.deepEqual(result.emittedModules, []);
		}
		const text = 'fn f() => f()\nfn g() => g()\npub fn main() -> Int => g()\n';
		const failed = await kernel.compile({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		assert.equal(failed.accepted, false);
		assert.deepEqual(failed.diagnostics.map(d => d.code), ['SHP3313', 'SHP3313']);
		assert.deepEqual(failed.diagnostics.map(d => d.span?.start.offset), [0, text.indexOf('fn g')]);
		assert.deepEqual(failed.emittedModules, []);
	});
});

test('private result inference validates the checked return against the expression on cache updates', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const entryPath = 'src/main.virune';
		const project = (signature: string, body: string) => ({
			...input, entryPath, sources: [{ path: entryPath, text: 'fn read()' + signature + ' => ' + body + '\npub fn main() -> Int => read()\n' }],
		});
		let change: 'checked' | 'parsed' | 'expression' | undefined;
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			request => {
				const reply = exports.compileProjectCheckedV3(request);
				if (!change) return reply;
				const encoded = reply.$values[0];
				assert.equal(reply.$tag, 'Ok');
				if (typeof encoded !== 'string') throw new Error('Missing checked V3 reply');
				const decoded = JSON.parse(encoded);
				const { checks, loweringParses } = decoded;
				const checked = JSON.parse(checks[0].checkedJson);
				const parsed = JSON.parse(loweringParses[0].parsedJson);
				const fn = checked.hirModule.functions[0];
				const wrong = { tag: 'BoolType', values: [] };
				if (change === 'checked') fn.returnType = wrong;
				if (change === 'expression') fn.expressions.at(-1).valueType = wrong;
				if (change === 'parsed') parsed.parsedModule.functions[0].returnType = { tag: 'ErrorType', values: [] };
				checks[0].checkedJson = JSON.stringify(checked);
				loweringParses[0].parsedJson = JSON.stringify(parsed);
				return { $tag: 'Ok', $values: [JSON.stringify(decoded)] };
			},
			{ reuseModuleBodies: true, reuseLoweringParses: true },
		);
		for (const body of ['41 + 1', 'false', '42', '42']) {
			const source = project('', body);
			const fresh = compileWithProjectCompilerBoundary(module, source);
			const cached = session.compile(source);
			assert.equal(cached.accepted, body !== 'false');
			assert.deepEqual(cached.diagnostics, fresh.diagnostics);
			assert.deepEqual(cached.emittedModules, fresh.emittedModules);
		}
		for (const mode of ['checked', 'expression', 'parsed'] as const) {
			change = mode;
			assert.throws(() => session.compile(project(mode === 'parsed' ? ' -> Int' : '', '43')), /return type|function declarations/u);
		}
		change = undefined;
		assert.equal(session.compile(project('', '43')).accepted, true);
	});
});

test('private result inference follows imported signature edits in a delta session', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV4,
			{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		const entryPath = 'src/main.virune';
		const text = 'import { seed } from "./helper.virune"\nfn read() => seed()\npub fn main() -> Int => read()\n';
		for (const [type, value, reused] of [['Int', 42, 0], ['Int', 44, 1], ['Bool', true, 0], ['Int', 42, 0]] as const) {
			const helper = { path: 'src/helper.virune', text: 'pub fn seed() -> ' + type + ' => ' + value + '\n' };
			const project = { ...input, entryPath, sources: [helper, { path: entryPath, text }] };
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const cached = session.compile(project);
			assert.equal(cached.stats.reusedCheckedModules, reused);
			assert.deepEqual(cached.emittedModules, fresh.emittedModules);
			assert.deepEqual(cached.diagnostics, fresh.diagnostics);
			const output = projectCompilerResultToKernelOutput(cached);
			assert.equal(output.accepted, type === 'Int');
			if (output.accepted) assert.equal((await executeKernelOutputWithNode(project, output)).returnValue, value);
			else assert.deepEqual(output.diagnostics.map(item => item.code), ['L2043']);
		}
	});
});

test('private result inference keeps ordinary values distinct from explicit Option branches', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('mixed-branches', exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV4,
			{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		for (const match of [false, true]) {
			for (const reverse of [false, true]) {
				for (const flag of [true, false]) {
					for (const valid of [false, true]) {
						const values = [valid ? 'Some(42)' : '42', 'Some(7)'];
						const [yes, no] = reverse ? values.reverse() : values;
						const body = match ? 'match b { true => ' + yes + ', false => ' + no + ' }'
							: 'if b then ' + yes + ' else ' + no;
						const text = 'fn f(b: Bool) => ' + body + '\npub fn main() -> Int => Option.unwrapOr(f(' + flag + '), 0)\n';
						const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
						const result = await kernel.compile(project);
						const reused = projectCompilerResultToKernelOutput(session.compile(project));
						assert.equal(result.accepted, valid, text + JSON.stringify(result.diagnostics));
						assert.equal(reused.accepted, valid);
						assert.deepEqual(reused.diagnostics, result.diagnostics);
						assert.deepEqual(reused.emittedModules, result.emittedModules);
						if (valid) {
							assert.equal((await executeKernelOutputWithNode(project, result)).returnValue, flag !== reverse ? 42 : 7);
						} else {
							assert.deepEqual(result.diagnostics.map(d => d.code), [match ? 'L2042' : 'L2043']);
							assert.deepEqual(result.emittedModules, []);
						}
					}
				}
			}
		}
	});
});

test('private result inference requires explicit Option values through collection and payload calls', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('optional-arguments', exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV4,
			{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		for (const lifted of [true, false]) {
			const value = lifted ? 'Some(42)' : '42';
			const take = 'fn take(v: Int?) -> Int => Option.unwrapOr(v, 0)';
			const item = lifted ? 'Int?' : 'Int';
			const source = 'fn source() -> Result<' + item + ', String> => Ok(' + value + ')';
			for (const [helper, body, result] of [
				[take, 'List.map([' + value + '], take)', 'Option.unwrapOr(List.first(f()), 0)'],
				[take, 'Option.map(Some(' + value + '), take)', 'Option.unwrapOr(f(), 0)'],
				[source + '\n' + take, 'Result.map(source(), take)', 'Result.unwrapOr(f(), 0)'],
				['fn keep(x: Int?) -> Bool => Option.unwrapOr(x, 0) == 42', 'List.filter([' + value + '], keep)', 'if List.length(f()) == 1 then 42 else 0'],
				['', 'List.append([Some(7)], ' + value + ')', 'Option.unwrapOr(Option.unwrapOr(List.last(f()), Some(0)), 0)'],
				['fn step(z: Int?, x: Int) -> ' + item + ' => ' + value, 'List.fold([1], Some(0), step)', 'Option.unwrapOr(f(), 0)'],
			]) {
				const text = [helper, 'fn f() => ' + body, 'pub fn main() -> Int => ' + result, ''].join('\n');
				const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const output = await kernel.compile(project);
				const reused = projectCompilerResultToKernelOutput(session.compile(project));
				assert.deepEqual(reused.diagnostics, output.diagnostics);
				assert.deepEqual(reused.emittedModules, output.emittedModules);
				assert.equal(reused.accepted, output.accepted);
				assert.equal(output.accepted, lifted, text + JSON.stringify(output.diagnostics));
				if (lifted) {
					assert.equal((await executeKernelOutputWithNode(project, output)).returnValue, 42);
				} else {
					assert.deepEqual(output.diagnostics.map(d => d.code), ['L2043']);
					assert.deepEqual(output.emittedModules, []);
				}
			}
		}
	});
});

test('private result inference checks optional destinations in callers with written signatures', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('optional-results', exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV4,
			{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		for (const result of ['Some(42)', '42', 'Some(42)']) {
			const valid = result === 'Some(42)';
			const head = 'fn read(x: Int?) -> Int => Option.unwrapOr(x, 0)\nfn plain() => ' + result + '\n';
			for (const body of [
				'=> read(plain())',
				'{\n let x = plain()\n return read(x)\n}',
				'=> Option.unwrapOr(if true then plain() else Some(7), 0)',
				'=> Option.unwrapOr(List.first(List.map([plain()], read)), 0)',
				'=> Option.unwrapOr(forward(), 0)\nfn forward() -> Int? => plain()',
			]) {
				const text = head + 'pub fn main() -> Int ' + body + '\n';
				const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const fresh = await kernel.compile(project);
				const reused = projectCompilerResultToKernelOutput(session.compile(project));
				assert.equal(fresh.accepted, valid, text + JSON.stringify(fresh.diagnostics));
				assert.equal(reused.accepted, valid);
				assert.deepEqual(reused.diagnostics, fresh.diagnostics);
				assert.deepEqual(reused.emittedModules, fresh.emittedModules);
				if (valid) {
					assert.equal((await executeKernelOutputWithNode(project, fresh)).returnValue, 42);
				} else {
					assert.deepEqual(fresh.diagnostics.map(d => d.code), ['L2043']);
					assert.deepEqual(fresh.emittedModules, []);
				}
			}
		}
	});
});

test('private result inference rechecks typed importers when a provider starts inferring a private result', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('optional-results', exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV4,
			{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		const text = 'import { get } from "./bridge.virune"\nfn read(x: Int?) -> Int => Option.unwrapOr(x, 0)\npub fn main() -> Int => read(get())\n';
		for (const [inferred, wrapped] of [[false, false], [true, false], [true, true], [true, false], [false, false]] as const) {
			const type = wrapped ? 'Int?' : 'Int';
			const provider = 'fn plain()' + (inferred ? '' : ' -> ' + type) + ' => ' + (wrapped ? 'Some(42)' : '42')
				+ '\npub fn seed() -> ' + type + ' => plain()\n';
			const bridge = 'import { seed } from "./helper.virune"\npub fn get() -> ' + type + ' => seed()\n';
			const project = { ...input, entryPath, sources: [
				{ path: 'src/helper.virune', text: provider },
				{ path: 'src/bridge.virune', text: bridge },
				{ path: entryPath, text },
			] };
			const fresh = await kernel.compile(project);
			const cached = projectCompilerResultToKernelOutput(session.compile(project));
			assert.equal(cached.accepted, fresh.accepted);
			assert.deepEqual(cached.diagnostics, fresh.diagnostics);
			assert.deepEqual(cached.emittedModules, fresh.emittedModules);
			if (inferred && !wrapped) {
				assert.equal(fresh.accepted, false);
				assert.deepEqual(fresh.diagnostics.map(d => [d.code, d.sourcePath]), [['L2043', entryPath]]);
				assert.deepEqual(fresh.emittedModules, []);
			} else if (wrapped) {
				assert.equal(fresh.accepted, true);
				assert.equal((await executeKernelOutputWithNode(project, cached)).returnValue, 42);
			}
		}
	});
});

test('private result inference rechecks callback implementations across value imports', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('optional-results', exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV4,
			{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		for (const [params, value, args, local] of [
			['f: fn(Int?) -> Int', '42', 'read', 'fn read(x: Int?) @ => Option.unwrapOr(x, 0)'],
			['get: fn() -> Int, f: fn(Int?) -> Int', 'get()', 'answer, read', 'fn answer() @ => 42\nfn read(x: Int?) -> Int => Option.unwrapOr(x, 0)'],
			['x: Int, f: fn(Int?) -> Int', 'x', 'answer(), read', 'fn answer() @ => 42\nfn read(x: Int?) -> Int => Option.unwrapOr(x, 0)'],
		] as const) {
			for (const [infer, wrap] of [[false, false], [true, false], [true, true], [true, false], [false, false]] as const) {
				const argument = wrap ? 'Some(' + value + ')' : value;
				const helper = 'pub fn apply(' + params + ') -> Int => f(' + argument + ')\n';
				const text = 'import { apply } from "./helper.virune"\n' + local.replace(' @', infer ? '' : ' -> Int')
					+ '\npub fn main() -> Int => apply(' + args + ')\n';
				const project = { ...input, entryPath, sources: [
					{ path: 'src/helper.virune', text: helper },
					{ path: entryPath, text },
				] };
				const fresh = await kernel.compile(project);
				const cached = projectCompilerResultToKernelOutput(session.compile(project));
				assert.equal(cached.accepted, fresh.accepted);
				assert.deepEqual(cached.diagnostics, fresh.diagnostics);
				assert.deepEqual(cached.emittedModules, fresh.emittedModules);
				if (infer && !wrap) {
					assert.equal(fresh.accepted, false, text);
					assert.deepEqual(fresh.diagnostics.map(d => [d.code, d.sourcePath]), [['L2043', 'src/helper.virune']]);
					assert.deepEqual(fresh.emittedModules, []);
				} else if (wrap) {
					assert.equal(fresh.accepted, true, text);
					assert.equal((await executeKernelOutputWithNode(project, cached)).returnValue, 42);
				}
			}
		}
	});
});

test('private result inference rechecks every call in a recursive group', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const walk = 'fn walk(n: Int) => if n == 0 then step(1) else 42';
		const step = 'fn step(n: Int) => walk(n)';
		for (const group of [[walk, step], [step, walk]]) {
			for (const [result, value] of [['Int', 42], ['Bool', undefined]] as const) {
				const text = group.join('\n') + '\npub fn main() -> ' + result + ' => step(0)\n';
				const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const output = await kernel.compile(project);
				assert.equal(output.accepted, value !== undefined, text + JSON.stringify(output.diagnostics));
				if (output.accepted) assert.equal((await executeKernelOutputWithNode(project, output)).returnValue, value);
				else assert.deepEqual(output.diagnostics.map(d => d.code), ['L2043']);
			}
		}
		const invalid = 'fn step(n: Int) => if walk(n) then 42 else 0';
		for (const group of [[walk, invalid], [invalid, walk]]) {
			for (const result of ['Int', 'Bool']) {
				const text = group.join('\n') + '\npub fn main() -> ' + result + ' => walk(0)\n';
				const failed = await kernel.compile({ ...input, entryPath, sources: [{ path: entryPath, text }] });
				assert.equal(failed.accepted, false);
				const expected = result === 'Bool' ? ['L2043', 'L2043'] : ['L2043'];
				assert.deepEqual(failed.diagnostics.map(d => d.code), expected, text);
				assert.equal(failed.diagnostics[0]?.message, 'Int cannot be used as Bool');
				assert.equal(failed.diagnostics[0]?.span?.start.offset, text.indexOf('walk(n)'));
				assert.deepEqual(failed.emittedModules, []);
			}
		}
	});
});

test('unwrap fallbacks infer before directional optional assignment', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [receiver, operation, fallback, target, accepted] of [
			['Option<Int?>', 'Option', '1', 'Int?', true],
			['Result<Int?, String>', 'Result', '1', 'Int?', true],
			['Option<Int?>', 'Option', 'Some(1)', 'Int?', true],
			['Result<Int?, String>', 'Result', 'Some(true)', 'Int?', false],
			['List<Int>?', 'Option', '[]', 'List<Int>', false],
			['Result<List<Int>, String>', 'Result', '[]', 'List<Int>', false],
			['Option<Int?>', 'Option', 'None', 'Int?', false],
			['Result<Int?, String>', 'Result', 'None', 'Int?', false],
		] as const) {
			const text = `fn values(x: ${receiver}) -> ${target} => ${operation}.unwrapOr(x, ${fallback})\n`;
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			for (const output of [await compileWithLegacyKernel(project), await kernel.compile(project)]) {
				assert.equal(output.accepted, accepted, text);
				if (!accepted) assert.deepEqual(output.emittedModules, []);
			}
		}
	});
});

test('calls through returned and selected callbacks preserve the source argument list', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const text = [
			'fn keep(action: fn(Int, Int) -> Int) -> fn(Int, Int) -> Int => action',
			'pub fn call(action: fn(Int, Int) -> Int) -> Int => keep(action)(40, 2)',
			'pub fn choose(action: fn(Int, Int) -> Int) -> Int => (if true then action else action)(19, 23)',
			'pub fn produce(make: fn() -> fn() -> Int) -> Int => make()()',
			'',
		].join('\n');
		const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
		const actual = await createSelfhostProjectKernel(module).compile(project);
		const stable = await compileWithLegacyKernel(project);
		assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
		assert.equal(actual.accepted, true, JSON.stringify(actual.diagnostics));
		const dir = await mkdtemp(join(temporaryRoot, 'callback-arguments-'));
		try {
			const path = join(dir, 'entry.mjs');
			await writeFile(path, actual.emittedModules[0]!.code);
			type Callback = (...args: unknown[]) => number;
			const api = await import(pathToFileURL(path).href) as {
				call(action: Callback): number;
				choose(action: Callback): number;
				produce(make: () => Callback): number;
			};
			const received: unknown[][] = [];
			const count: Callback = (...args) => { received.push(args); return args.length; };
			assert.equal(api.call(count), 2);
			assert.equal(api.choose(count), 2);
			assert.equal(api.produce(() => count), 0);
			assert.deepEqual(received, [[40, 2], [19, 23], []]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
		assert.deepEqual(actual.emittedModules, stable.emittedModules);
	});
});

test('indirect async calls preserve the enclosing task context', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const body of [
			'{\n let step = next\n return await step(41)\n}',
			'{\n let first = next\n let second = first\n return await second(41)\n}',
			'=> await (if true then next else next)(41)',
		]) {
			const text = 'async fn next(x: Int) -> Int => x + 1\npub async fn main() -> Int ' + body + '\n';
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const actual = await kernel.compile(project);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			assert.equal(actual.accepted, true, JSON.stringify(actual.diagnostics));
			assert.deepEqual(actual.emittedModules, stable.emittedModules, body);
			assert.equal((await executeKernelOutputWithNode(project, actual)).returnValue, 42);
		}
	});
});

test('Option and Result payload operations check callbacks and execute both branches', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const fixture = await readFile(join(repositoryRoot, 'conformance/stdlib/result-option-ok.virune'), 'utf8');
		for (const [args, expected] of [
			['Some(10), Ok(11)', 42],
			['Some(-1), Err("failure")', 0],
			['None, Ok(5)', 10],
		] as const) {
			const text = fixture + `\npub fn main() -> Int => useValues(${args})\n`;
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(project);
			const preview = await kernel.compile(project);
			for (const output of [legacy, preview]) {
				assert.equal(output.accepted, true, JSON.stringify(output.diagnostics));
				const runtime = await executeKernelOutputWithNode(project, output);
				assert.equal(runtime.panic, null);
				assert.equal(runtime.returnValue, expected);
			}
		}
		const convert = `fn show(n: Int) -> String => if n > 0 then "yes" else "no"
fn mapped(x: Int?, r: Result<Int, String>) -> String {
	let a: String? = Option.map(x, show)
	let b: Result<String, String> = Result.map(r, show)
	return Option.unwrapOr(a, "-") + Result.unwrapOr(b, "-")
}
pub fn main() -> String => mapped(Some(1), Ok(0)) + mapped(None, Err("skip"))
`;
		const converted = { ...input, entryPath, sources: [{ path: entryPath, text: convert }] };
		for (const output of [await compileWithLegacyKernel(converted), await kernel.compile(converted)]) {
			assert.equal(output.accepted, true, JSON.stringify(output.diagnostics));
			assert.equal((await executeKernelOutputWithNode(converted, output)).returnValue, 'yesno--');
		}
		for (const expression of [
			'Option.map(x, wrong)',
			'Option.filter(x, double)',
			'Option.unwrapOr(x, false)',
			'Result.map(r, wrong)',
			'Result.unwrapOr(r, false)',
			'Result.map(r)',
			'Option.map(1, double)',
		]) {
			const text = fixture + '\nfn wrong(b: Bool) -> Int => 1\n'
				+ `fn bad(x: Int?, r: Result<Int, String>) -> Int {\n let v = ${expression}\n return 0\n}\n`;
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(project);
			const preview = await kernel.compile(project);
			assert.equal(legacy.accepted, false, text);
			assert.equal(preview.accepted, false, text);
			assert.deepEqual(preview.diagnostics, legacy.diagnostics, text);
			assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('payload callbacks accept wider parameters but reject the inverse direction', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [operation, param, receiver, result, call, expected] of [
			['Option.map', 'Int?', 'Int?', 'Int?', 'Option.unwrapOr(run(Some(5)), 99)', 7],
			['Option.filter', 'Option<Int>', 'Int?', 'Int?', 'Option.unwrapOr(run(Some(5)), 99)', 5],
			['Result.map', 'Int?', 'Result<Int, String>', 'Result<Int, String>', 'Result.unwrapOr(run(Ok(5)), 99)', 7],
			['Option.map', 'Int', 'Option<Int?>', 'Int?', '0', null],
			['Option.filter', 'Int', 'Option<Int?>', 'Option<Int?>', '0', null],
			['Result.map', 'Int', 'Result<Int?, String>', 'Result<Int, String>', '0', null],
		] as const) {
			const callback = operation === 'Option.filter' ? 'Bool => true' : 'Int => 7';
			const text = `fn callback(n: ${param}) -> ${callback}\nfn run(x: ${receiver}) -> ${result} => ${operation}(x, callback)\npub fn main() -> Int => ${call}\n`;
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(project);
			const preview = await kernel.compile(project);
			assert.deepEqual(preview.diagnostics, legacy.diagnostics, text);
			for (const output of [legacy, preview]) {
				assert.equal(output.accepted, expected !== null, text);
				if (expected === null) {
					assert.deepEqual(output.diagnostics.map(d => d.code), ['L2043'], text);
					assert.deepEqual(output.emittedModules, [], text);
				} else {
					const runtime = await executeKernelOutputWithNode(project, output);
					assert.equal(runtime.panic, null, text);
					assert.equal(runtime.returnValue, expected, text);
				}
			}
		}
	});
});

test('project preview checks named Option in constructors, match, and propagation', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (text: string): ProjectInput => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const kernel = createSelfhostProjectKernel(module);
		for (const type of ['Option<Int>', 'Int?']) {
			const project = request(`fn inputOption(present: Bool) -> ${type} {
	if present {
		return Some(41)
	}
	return None
}
fn increment(input: ${type}) -> ${type} {
	let value = input?
	return Some(value + 1)
}
fn unwrap(input: ${type}) -> Int {
	return match input {
		Some(value) => value
		None => 100
	}
}
pub fn main() -> Int => unwrap(increment(inputOption(true))) + unwrap(increment(inputOption(false)))
`);
			for (const result of [await compileWithLegacyKernel(project), await kernel.compile(project)]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				const runtime = await executeKernelOutputWithNode(project, result);
				assert.equal(runtime.panic, null);
				assert.equal(runtime.returnValue, 142);
			}
		}

		const wrongPayload = request('fn bad() -> Option<Int> => Some("wrong")\npub fn main() -> Int => 0\n');
		const stable = await compileWithLegacyKernel(wrongPayload);
		const rejected = await kernel.compile(wrongPayload);
		assert.equal(stable.accepted, false);
		assert.equal(rejected.accepted, false);
		assert.equal(stable.diagnostics[0]?.code, 'L2043');
		assert.equal(rejected.diagnostics[0]?.code, 'L2043');
		assert.deepEqual(rejected.emittedModules, []);

		// Recognizing the type inside Virune must not broaden the JS boundary.
		const jsBoundary = request('@jsExport\npub fn identity(input: Option<Int>) -> Option<Int> => input\npub fn main() -> Int => 0\n');
		const unsupported = await kernel.compile(jsBoundary);
		assert.equal(unsupported.accepted, false);
		assert.equal(unsupported.diagnostics[0]?.code, 'SHP3311');
		assert.deepEqual(unsupported.emittedModules, []);
	});
});

test('project preview keeps native imports and JS wrappers distinct in one build', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const helper = 'src/helper.virune';
		const entryPath = 'src/main.virune';
		const helperFunctions = [
			'pub fn identity(value: Int?) -> Int? => value',
			'pub fn main() -> Int? => Some(42)',
		];
		const request = (annotated: boolean): ProjectInput => ({
			...input,
			entryPath,
			sources: [
				{ path: helper, text: helperFunctions.map(fn => (annotated ? '@jsExport\n' : '') + fn).join('\n') + '\n' },
				{ path: entryPath, text: 'import { identity as read, main as make } from "./helper.virune"\npub fn main() -> Int => match read(make()) { Some(value) => value, None => 0 }\n' },
			],
		});
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV1,
		);
		for (const annotated of [false, true, true, false]) {
			const project = request(annotated);
			const fresh = await kernel.compile(project);
			assert.equal(fresh.accepted, true, JSON.stringify(fresh.diagnostics));
			const cached = projectCompilerResultToKernelOutput(session.compile(project));
			assert.deepEqual(cached.diagnostics, fresh.diagnostics);
			assert.deepEqual(cached.emittedModules, fresh.emittedModules);
			assert.doesNotMatch(JSON.stringify(fresh.exportedSymbols), /\$virune_native_/u);

			const viruneCall = await executeKernelOutputWithNode(project, fresh);
			assert.equal(viruneCall.panic, null);
			assert.equal(viruneCall.returnValue, 42);

			// Keep the compiled project and call the helper's public export from Node.
			const jsCall = await executeKernelOutputWithNode({ ...project, entryPath: helper }, fresh);
			assert.equal(jsCall.panic, null);
			assert.deepEqual(jsCall.returnValue, annotated ? 42 : { $tag: 'Some', $values: [42] });
		}
	});
});

test('project preview preserves the compiler protocol Result with JsonError records', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const [json, tag] of [['42', 'Ok'], ['not json', 'Err']] as const) {
			const text = `@jsExport
pub fn main() -> Result<String, List<JsonError>> {
	let parsed = Json.parse("${json}")?
	return Json.encode<String>("ok")
}
`;
			const project: ProjectInput = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const preview = await kernel.compile(project);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
			assert.match(preview.emittedModules[0]?.code ?? '', /std:JsonError/u);
			const expected = await executeKernelOutputWithNode(project, stable);
			assert.equal(expected.panic, null);
			assert.equal((expected.returnValue as { readonly $tag: string }).$tag, tag);
			const actual = await executeKernelOutputWithNode(project, preview);
			assert.equal(actual.panic, null);
			assert.deepEqual(actual.returnValue, expected.returnValue);
		}
	});
});

test('project preview reports unsupported JS export signatures without publishing raw output', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const project: ProjectInput = {
			...input,
			entryPath,
			sources: [{ path: entryPath, text: 'pub record Point {\n value: Int\n}\n@jsExport\npub fn point() -> Point => Point { value: 42 }\n' }],
		};
		const stable = await compileWithLegacyKernel(project);
		assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
		const result = await createSelfhostProjectKernel(module).compile(project);
		assert.equal(result.accepted, false);
		assert.deepEqual(result.diagnostics.map(item => [item.code, item.sourcePath]), [['SHP3311', entryPath]]);
		assert.deepEqual(result.emittedModules, []);
	});
});

test('project rejects unknown declaration attributes and invalid JS export targets', async () => {
	await withGeneratedCompiler((module, input) => {
		const projectInput = focusedProjectInput(input);
		const cases = [
			{ text: '@unknown\nrecord Book {\n\ttitle: String\n}', codes: ['L2059'] },
			{ text: '@jsExport\nfn greet() -> String => "hello"\n', codes: ['L2053'] },
			{ text: '@jsExport\nrecord Book {\n\ttitle: String\n}', codes: ['L2052'] },
			{ text: '@jsExport(strict)\npub fn echo<T>(value: T) -> T => value\n', codes: ['L2054', 'L2055'] },
			{ text: '@jsExport\npub fn greet() -> String => "hello"\n', codes: [] },
		];
		for (const { text, codes } of cases) {
			const result = compileWithProjectCompilerBoundary(module, {
				...projectInput,
				sources: projectInput.sources.map(source => source.path === projectInput.entryPath
					? { ...source, text }
					: source),
			});
			assert.equal(result.accepted, codes.length === 0, text);
			assert.deepEqual(result.diagnostics.map(item => item.code), codes, text);
			for (const diagnostic of result.diagnostics) {
				assert.equal(diagnostic.sourcePath, projectInput.entryPath);
				assert.deepEqual(diagnostic.span.start, { offset: 0, line: 1, column: 1 });
				assert.deepEqual(diagnostic.span.end, { offset: 1, line: 1, column: 2 });
			}
			if (codes.length > 0) assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('declaration attributes enforce uniqueness per declaration and retain the exact @ range', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const fn = 'pub fn echo(x: Int) -> Int => x';
		const record = 'record Data derives Json { id: Int }';
		for (const [source, codes] of [
			['@jsExport\n@jsExport\n' + fn, ['L2051']],
			['@json(strict)\n@json(strict)\n' + record, ['L2051']],
			['@mustUse\n@mustUse\n' + record, ['L2051']],
			['@custom("🌿") @custom\n' + fn, ['L2059', 'L2051', 'L2059']],
			['@custom\n@mustUse\n@custom\n' + fn, ['L2059', 'L2090', 'L2051', 'L2059']],
			['@jsExport(1)\nfn local() -> Int => 1', ['L2053', 'L2055']],
			['@json(strict)\nrecord Data { id: Int }', ['L2058']],
			['@json("strict")\n' + record, ['L2057']],
			['@mustUse(1)\n' + record, ['L2091']],
			['@jsExport\n' + fn + '\n@jsExport\npub fn next() -> Int => 42', []],
			['@mustUse\n@json(strict)\n' + record, []],
		] as const) {
			const text = ('// 🔎\n' + source + '\n').replaceAll('\n', '\r\n');
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(item => item.code), codes, text);
			const raw = compileWithProjectCompilerBoundary(module, request);
			for (const { span } of raw.diagnostics) {
				assert.equal(text.slice(span.start.offset, span.end.offset), '@', text);
			}
			const actual = projectCompilerResultToKernelOutput(raw);
			assert.deepEqual(actual.diagnostics, stable.diagnostics, text);
			assert.equal(actual.accepted, codes.length === 0, text);
			if (!actual.accepted) assert.deepEqual(actual.emittedModules, [], text);
		}
	});
});

test('declaration attributes are checked for every emitted request source', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const providerPath = 'src/unused.virune';
		for (const [prefix, code] of [
			['@jsExport\n@jsExport\n', 'L2051'],
			['@repetitionHost("render", 1)\n', 'L2130'],
			['@unknown\n', 'L2059'],
		] as const) {
			for (const [invalid, imported] of [[false, false], [true, false], [true, true], [true, false], [false, false]] as const) {
				const provider = (invalid ? prefix : '') + 'pub fn helper() -> Int => 2\n';
				const text = (imported ? 'import { helper } from "./unused.virune"\n' : '') + 'pub fn main() -> Int => ' + (imported ? 'helper()' : '1') + '\n';
				const request = { ...input, entryPath, sources: [
					{ path: providerPath, text: provider }, { path: entryPath, text },
				] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				const cached = session.compile(request);
				// Legacy compiles reachable sources only; the compact checked output
				// explicitly includes every supplied source, so all must be valid.
				assert.equal(stable.accepted, !invalid || !imported);
				assert.equal(fresh.accepted, !invalid);
				assert.deepEqual({ ...cached, stats: fresh.stats }, fresh);
				if (invalid) {
					assert.deepEqual(fresh.diagnostics.map(diagnostic => diagnostic.code), [code]);
					assert.deepEqual(fresh.emittedModules, []);
					if (imported) assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics);
				} else {
					assert.deepEqual(fresh.emittedModules.map(item => item.sourcePath).sort(), [entryPath, providerPath]);
					assert.equal((await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(fresh))).returnValue, 1);
				}
			}
		}
	});
});

test('grouped strict JSON stays refused until strict decoding is implemented', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const text = '@json((strict))\npub record Data derives Json { id: Int }\n';
		const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
		const stable = await compileWithLegacyKernel(request);
		assert.equal(stable.accepted, true);
		const raw = compileWithProjectCompilerBoundary(module, request);
		assert.equal(raw.accepted, false);
		assert.deepEqual(raw.diagnostics.map(diagnostic => diagnostic.code), ['L2057']);
		assert.deepEqual(raw.emittedModules, []);
		for (const { span } of raw.diagnostics) {
			assert.equal(text.slice(span.start.offset, span.end.offset), '@');
		}
	});
});

test('repetition Host attribute validation rejects invalid targets, shapes and versions before lowering', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const host = '@repetitionHost("render", 1)\n';
		const external = 'extern js "./host.js" {}';
		for (const [source, codes] of [
			[host + 'pub fn read() -> Int => 42', ['L2130']],
			[host + 'record Data { id: Int }', ['L2130']],
			[host + host + external, ['L2051']],
			['@unknown\n@repetitionHost(("render"), (0x0_1))\n' + external, ['L2059']],
			['@unknown\n@repetitionHost("render", 0b0_1)\n' + external, ['L2059']],
			['@repetitionHost("render")\n' + external, ['L2131']],
			['@repetitionHost(name, 1)\n' + external, ['L2131']],
			['@repetitionHost("render", 1n)\n' + external, ['L2131']],
			['@repetitionHost("render", 1.0)\n' + external, ['L2131']],
			['@repetitionHost("render", 1e0)\n' + external, ['L2131']],
			['@repetitionHost("render", 1 + 0)\n' + external, ['L2131']],
			['@repetitionHost("render", 2)\n' + external, ['L2132']],
			['@repetitionHost("render", 0xE)\n' + external, ['L2132']],
			['@repetitionHost("render", 0b1_0)\n' + external, ['L2132']],
		] as const) {
			const text = '// 🌱\n' + source + '\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(item => item.code), codes, text);
			const fresh = await createSelfhostProjectKernel(module).compile(request);
			assert.equal(fresh.accepted, false, text);
			assert.deepEqual(fresh.diagnostics, stable.diagnostics, text);
			assert.deepEqual(fresh.emittedModules, [], text);
		}
		const path = 'ffi/main.virune';
		const text = 'unsafe module\n' + host + 'unsafe ' + external + '\n';
		const request = { ...input, entryPath: path, sources: [{ path, text }] };
		const stable = await compileWithLegacyKernel(request);
		assert.deepEqual(stable.diagnostics.map(d => d.code), ['L2133']);
		const actual = await createSelfhostProjectKernel(module).compile(request);
		assert.deepEqual(actual.diagnostics, stable.diagnostics);
		assert.deepEqual(actual.emittedModules, []);
	});
});

test('project rejects incomplete or invalid fields on locally declared record literals', async () => {
	await withGeneratedCompiler((module, input) => {
		const projectInput = focusedProjectInput(input);
		const cases = [
			{ fields: '{}', codes: ['L2027', 'L2027'] },
			{ fields: '{ title: "a" }', codes: ['L2027'], optional: true },
			{ fields: '{ title: "a", title: "b", edition: 2 }', codes: ['L2025'] },
			{ fields: '{ title: "a", edition: 2, extra: 1 }', codes: ['L2026'] },
			{ fields: '{ title: "a", edition: 2 }', codes: [] },
		];
		for (const { fields, codes, optional } of cases) {
			const text = `record Book {\n\ttitle: String\n\tedition: Int${optional ? '?' : ''}\n}\n\n`
				+ `fn make() -> Book {\n\treturn Book ${fields}\n}\n`;
			const result = compileWithProjectCompilerBoundary(module, {
				...projectInput,
				sources: projectInput.sources.map(source => source.path === projectInput.entryPath
					? { ...source, text }
					: source),
			});
			assert.equal(result.accepted, codes.length === 0, text + JSON.stringify(result.diagnostics));
			assert.deepEqual(result.diagnostics.map(item => item.code), codes, text);
			for (const diagnostic of result.diagnostics) {
				assert.equal(diagnostic.sourcePath, projectInput.entryPath);
				assert.equal(diagnostic.span.start.line, 7);
				if (diagnostic.code === 'L2027') {
					assert.equal(diagnostic.span.start.column, 14);
					assert.equal(diagnostic.span.end.column, 14 + fields.length);
				} else if (diagnostic.code === 'L2025') {
					assert.equal(diagnostic.span.start.column, 35);
					assert.equal(diagnostic.span.end.column, 38);
				} else if (diagnostic.code === 'L2026') {
					assert.equal(diagnostic.span.start.column, 47);
					assert.equal(diagnostic.span.end.column, 48);
				}
			}
			if (codes.length > 0) assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('local record literals reject definite String and Bool field type mismatches like Legacy', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const cases = [
			{ type: 'Int', value: '"bad"', expected: false },
			{ type: 'Int', value: '"😀"', expected: false },
			{ type: 'Float', value: 'false', expected: false },
			{ type: 'String', value: 'true', expected: false },
			{ type: 'Bool', value: '"bad"', expected: false },
			{ type: 'String', value: '"ok"', expected: true },
			{ type: 'Bool', value: 'true', expected: true },
			{ type: 'Int', value: '42', expected: true },
		];
		for (const { type, value, expected } of cases) {
			const text = `record Item {\n value: ${type}\n}\npub fn main() -> Int {\n let item = Item { value: ${value} }\n return 1\n}\n`;
			const request: ProjectInput = { ...input, entryPath: path, sources: [{ path, text }] };
			const reference = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.equal(reference.accepted, expected, text);
			assert.equal(result.accepted, expected, text);
			assert.deepEqual(result.diagnostics.map(({ notes: _notes, ...diagnostic }) => diagnostic), reference.diagnostics, text);
			if (!expected) assert.deepEqual(result.emittedModules, [], text);
		}
	});
});

test('internal record fields cannot expose module-private declarations', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		for (const [definition, field] of [
			['record Secret { value: Int }', 'Secret'],
			['enum Secret { Hidden }', 'List<Secret>'],
			['type Secret = Int', 'Secret?'],
		]) {
			const text = definition + '\ninternal record Item { secret: ' + field + ' }\npub fn main() -> Int => 42\n';
			const project = { ...input, entryPath: path, sources: [{ path, text }] };
			const stable = await compileWithLegacyKernel(project);
			const preview = await createSelfhostProjectKernel(module).compile(project);
			assert.deepEqual(stable.diagnostics.map(item => item.code), ['L4010'], text);
			assert.deepEqual(preview.diagnostics, stable.diagnostics, text);
			assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('public signatures cannot expose a package-local record', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		for (const declaration of [
			'pub fn leak(item: Item) -> Int => item.value',
			'pub fn leak() -> Item => Item { value: 42 }',
			'pub fn leak(items: List<Item>) -> Int => List.length(items)',
			'pub fn leak(item: Item) -> Item => item',
			'pub record Box { item: Item }',
			'pub record Box { item: List<Item> }',
			'pub enum Box { Wrap(Item) }',
			'pub type Box = Item',
		]) {
			const text = 'internal record Item { value: Int }\n' + declaration + '\npub fn main() -> Int => 42\n';
			const project = { ...input, entryPath: path, sources: [{ path, text }] };
			const stable = await compileWithLegacyKernel(project);
			const preview = await createSelfhostProjectKernel(module).compile(project);
			assert.deepEqual(stable.diagnostics.map(item => item.code), ['L4010'], declaration);
			assert.deepEqual(preview.diagnostics, stable.diagnostics, declaration);
			assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('internal record declarations keep local field checks and stay out of public exports', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		for (const [field, code] of [['value', null], ['missing', 'L2014']] as const) {
			const text = 'internal record Item { value: Int }\n'
				+ 'pub fn main() -> Int {\nlet item = Item { value: 42 }\nreturn item.' + field + '\n}\n';
			const request = { ...input, entryPath: path, sources: [{ path, text }] };
			const stable = await compileWithLegacyKernel(request);
			const candidate = compileWithProjectCompilerBoundary(module, request);
			assert.equal(stable.accepted, code === null);
			assert.deepEqual(candidate.diagnostics.map(item => item.code), stable.diagnostics.map(item => item.code));
			assert.equal(candidate.accepted, stable.accepted);
			if (code === null) {
				assert.deepEqual(candidate.exportedSymbols, stable.exportedSymbols);
				assert.equal((await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(candidate))).returnValue, 42);
			} else {
				assert.deepEqual(candidate.diagnostics.map(item => item.code), [code]);
				assert.deepEqual(candidate.emittedModules, []);
			}
		}
	});
});

test('field lookup respects local declarations with no fields across edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('local-declarations', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseModuleBodies: true, reuseUnchangedResult: true },
		);
		const entryPath = 'src/main.virune';
		for (const [name, member, type] of [['EmitContext', 'isAsync', 'Bool'], ['TypeLookup', 'id', 'Int'], ['Other', 'id', 'Int']]) {
			const valid = 'record ' + name + ' { ' + member + ': ' + type + ' }';
			for (const declaration of [valid, 'record ' + name + ' {}', 'enum ' + name + ' { Empty }', valid]) {
				const text = declaration + '\nfn read(value: ' + name + ') -> ' + type + ' => value.' + member + '\npub fn main() -> Int => 42\n';
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				assert.equal(stable.accepted, declaration === valid, text);
				assert.equal(fresh.accepted, stable.accepted, text);
				for (const result of [session.compile(request), session.compile(request)]) {
					assert.deepEqual({ ...result, stats: fresh.stats }, fresh);
				}
				if (!stable.accepted) {
					assert.deepEqual(fresh.emittedModules, []);
					assert.equal(fresh.diagnostics.length, 1);
					assert.equal(fresh.diagnostics[0]?.code, 'L2014');
					assert.equal(fresh.diagnostics[0]?.message, stable.diagnostics[0]?.message);
				}
			}
		}
	});
});

test('project resolves primitive local record fields and emits stable nominal records', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const cases = [
			{ type: 'Int', value: '42', field: 'value', code: null },
			{ type: 'String', value: '"known"', field: 'value', code: null },
			{ type: 'Int?', value: 'None', field: 'value', code: null },
			{ type: 'Int', value: 'incorrect()', field: 'value', code: 'L2043' },
			{ type: 'Int', value: '42', field: 'missing', code: 'L2014' },
		];
		for (const { type, value, field, code } of cases) {
			const text = `record Item {\n value: ${type}\n}\n`
				+ 'fn incorrect() -> String {\n return "bad"\n}\n'
				+ `pub fn main() -> ${type} {\n let item = Item { value: ${value} }\n return item.${field}\n}\n`;
			const request: ProjectInput = { ...input, entryPath: path, sources: [{ path, text }] };
			const stable = await compileWithLegacyKernel(request);
			const candidate = compileWithProjectCompilerBoundary(module, request);
			assert.equal(stable.accepted, code === null, text);
			assert.equal(candidate.accepted, stable.accepted, text);
			if (code === null) assert.deepEqual(candidate.emittedModules, stable.emittedModules, text);
			else assert.deepEqual(candidate.diagnostics.map(item => item.code), [code], text);
		}
	});
});

test('Result constructors and propagation require the outer Result type', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const header = 'record JobResult<A, B> { value: A, error: B }\r\n'
			+ 'record Pair<A, B> { first: A, second: B }\r\n// 🌱\r\n';
		const cases: [string, string[]][] = [];
		for (const target of [
			'JobResult<Int, String>', 'Pair<Int, Result<Int, String>>',
			'Pair<Result<Int, String>, String>', 'fn(Int) -> Result<Int, String>',
			'List<Result<Int, String>>',
		]) {
			cases.push(
				[`fn make() -> ${target} => Ok(42)`, ['L2043']],
				[`fn make() -> ${target} => Err("bad")`, ['L2043']],
				[`fn make() -> ${target} {\n return Ok(42)\n}`, ['L2043', 'L2043']],
				[`fn useLocal() -> Int {\n let x: ${target} = Err("bad")\n return 42\n}`, ['L2043']],
				[`fn take(x: ${target}) -> Int => 42\nfn call() -> Int => take(Ok(1))`, ['L2043']],
				[`fn read(x: ${target}) -> Result<Int, String> {\n let n = x?\n return Ok(1)\n}`, ['L2021']],
				[`fn read(x: Result<Int, String>, fallback: ${target}) -> ${target} {\n let n = x?\n return fallback\n}`, ['L2021']],
				[`fn identity(x: ${target}) -> ${target} => x`, []],
			);
		}
		cases.push(
			['fn make() -> Result<Int, String> => Ok(42)', []],
			['fn make() -> Result<Int, String> => Err("bad")', []],
			['fn read(x: Result<Result<Int, String>, String>) -> Result<Int, String> => x?', []],
			['fn read(x: Result<Int, String>) -> Result<Int, String> {\n let n = x?\n return Ok(n)\n}', []],
			['fn read(x: Int?) -> Result<Int, String> {\n let n = x?\n return Ok(1)\n}', ['L2021']],
		);
		for (const [body, codes] of cases) {
			const text = header + body.replaceAll('\n', '\r\n') + '\r\npub fn main() -> Int => 42\r\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const candidate = await createSelfhostProjectKernel(module).compile(request);
			assert.deepEqual(legacy.diagnostics.map(item => item.code), codes, text);
			assert.equal(candidate.accepted, legacy.accepted, text);
			assert.deepEqual(candidate.diagnostics, legacy.diagnostics, text);
			if (!legacy.accepted) assert.deepEqual(candidate.emittedModules, [], text);
		}
	});
});

test('Result propagation diagnostics preserve imported alias spelling', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const model = { path: 'src/model.virune', text: 'pub record Token { value: Int }\n' };
		for (const body of [
			'fn read(x: Local) -> Result<Int, String> {\n let n = x?\n return Ok(1)\n}',
			'fn read(x: Result<Int, String>, fallback: Local) -> Local {\n let n = x?\n return fallback\n}',
		]) {
			const text = 'import type { Token as Local } from "./model.virune"\n' + body + '\npub fn main() -> Int => 42\n';
			const request = { ...input, entryPath, sources: [model, { path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const candidate = await createSelfhostProjectKernel(module).compile(request);
			assert.equal(legacy.accepted, false, text);
			assert.deepEqual(legacy.diagnostics.map(item => item.code), ['L2021'], text);
			assert.deepEqual(candidate.diagnostics, legacy.diagnostics, text);
			assert.deepEqual(candidate.emittedModules, [], text);
		}
	});
});

test('standalone Result operations reject incomplete and overapplied types', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const type of ['Result<Int>', 'Result<Int, String, Bool>', 'Result<Int, String>']) {
			for (const [body, code] of [
				[`fn make() -> ${type} => Ok(42)`, 'L2043'],
				[`fn read(x: ${type}) -> Result<Int, String> {\n let n = x?\n return Ok(n)\n}`, 'L2021'],
				[`fn inc(n: Int) -> Int => n + 1\nfn transform(x: ${type}) -> Result<Int, String> => Result.map(x, inc)`, 'L2043'],
			] as const) {
				const text = body + '\npub fn main() -> Int => 42\n';
				const output = await compileWithSelfhostMvp(module, { ...input, entryPath, sources: [{ path: entryPath, text }] });
				const valid = type === 'Result<Int, String>';
				assert.equal(output.accepted, valid, text);
				assert.deepEqual(output.diagnostics.map(item => item.code), valid ? [] : [code], text);
				if (!valid) assert.deepEqual(output.emittedModules, [], text);
			}
		}
	});
});

test('a propagated error mismatch is not a return value mismatch', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const text = 'fn wrong(value: Result<Result<Int, String>, Bool>) -> Result<Int, String> {\nreturn value?\n}\npub fn main() -> Int => 42\n';
		const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
		const stable = await compileWithLegacyKernel(project);
		const preview = await createSelfhostProjectKernel(module).compile(project);
		assert.deepEqual(stable.diagnostics.map(item => item.code), ['L2043']);
		assert.deepEqual(preview.diagnostics, stable.diagnostics);
	});
});

test('expression body mismatches use the complete source body span', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const text of [
			'pub fn main() -> Int => false\n',
			'fn wrong(n: Int) -> Int => "wrong"\npub fn main() -> Int => 42\n',
			'fn wrong(left: Int, right: String) -> Int => right\npub fn main() -> Int => 42\n',
		]) {
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const preview = await createSelfhostProjectKernel(module).compile(project);
			assert.deepEqual(stable.diagnostics.map(item => item.code), ['L2043']);
			assert.deepEqual(preview.diagnostics, stable.diagnostics);
			assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('failed arguments retain independent return diagnostics from resolved signatures', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const name of ['remote', 'local']) {
			for (const block of [false, true]) {
				for (const result of ['Int', 'String']) {
					const body = block ? '{\n return ' + name + '(1)\n}' : '=> ' + name + '(1)';
					const text = 'import { remote } from "./domain.virune"\nfn local(s: String) -> String => s\n'
						+ 'pub fn main() -> ' + result + ' ' + body + '\n';
					const project = { ...input, entryPath, sources: [
						{ path: 'src/domain.virune', text: 'pub fn remote(s: String) -> String => s\n' },
						{ path: entryPath, text },
					] };
					const stable = await compileWithLegacyKernel(project);
					const preview = await kernel.compile(project);
					assert.equal(stable.diagnostics.length, result === 'String' ? 1 : block ? 3 : 2);
					assert.deepEqual(preview.diagnostics, stable.diagnostics, text);
					assert.deepEqual(preview.emittedModules, []);
				}
			}
		}
	});
});

test('empty record keys retain their declaring module and type across constructor imports', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('empty-record-keys', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV4,
			{ reuseModuleBodies: true, deltaReply: true },
		);
		const entryPath = 'src/main.virune';
		const entry = { path: entryPath, text: [
			'import { Shared as Left } from "./bridge.virune"',
			'import { Key as Right } from "./right.virune"',
			'pub fn left() -> Left => Left {}',
			'pub fn right() -> Right => Right {}',
			'pub record Local derives Eq, Hash {}',
			'pub fn local() -> Local => Local {}',
			'',
		].join('\n') };
		const empty = 'pub record Key derives Eq, Hash {}\n';
		for (const declaration of [empty, empty.replace('{}', '{ id: Int }'), empty, empty]) {
			const request = { ...input, entryPath, sources: [
				entry,
				{ path: 'src/bridge.virune', text: 'pub import type { Key as Shared } from "./left.virune"\n' },
				{ path: 'src/left.virune', text: declaration },
				{ path: 'src/right.virune', text: empty },
			] };
			const stable = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const cached = session.compile(request);
			assert.equal(stable.accepted, declaration === empty, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
			assert.deepEqual({ ...cached, stats: fresh.stats }, fresh);
			if (!fresh.accepted) {
				assert.deepEqual(fresh.diagnostics.map(d => d.code), ['L2027']);
				assert.deepEqual(fresh.emittedModules, []);
				continue;
			}
			const root = await mkdtemp(join(temporaryRoot, 'empty-record-'));
			try {
				for (const emitted of cached.emittedModules) {
					const path = join(root, emitted.outputPath);
					await mkdir(dirname(path), { recursive: true });
					await writeFile(path, emitted.code);
				}
				const main = cached.emittedModules.find(item => item.sourcePath === entryPath);
				assert.ok(main);
				const api = await import(pathToFileURL(join(root, main.outputPath)).href) as {
					left(): object;
					right(): object;
					local(): object;
				};
				const left = api.left();
				const expected = makeRecord({}, 'project:src/left.virune#Key');
				assert.equal(Object.getPrototypeOf(left), null);
				assert.deepEqual(Object.getOwnPropertyDescriptor(left, '$type'), Object.getOwnPropertyDescriptor(expected, '$type'));
				assert.equal(viruneEquals(left, api.right()), false);
				assert.equal(viruneEquals(api.local(), makeRecord({}, 'project:src/main.virune#Local')), true);
				const keys = new ViruneMap<object, number>([[left, 1], [api.right(), 2], [api.local(), 3]]);
				assert.equal(keys.size, 3);
				assert.equal(keys.get(expected), 1);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		}
	});
});

test('the local alias of an imported empty record survives a constructor mismatch', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const text = [
			'import { Packet as Item } from "./model.virune"',
			'record Other {}',
			'fn count(v: Other) -> Int => 1',
			'pub fn main() -> Int => count(Item {})',
			'',
		].join('\n');
		const request = { ...input, entryPath, sources: [
			{ path: entryPath, text },
			{ path: 'src/model.virune', text: 'pub record Packet {}\n' },
		] };
		const stable = await compileWithLegacyKernel(request);
		const result = await createSelfhostProjectKernel(module).compile(request);
		assert.equal(stable.accepted, false);
		assert.deepEqual(stable.diagnostics.map(d => [d.code, d.message]), [['L2043', 'Item cannot be used as Other']]);
		assert.deepEqual(result.diagnostics, stable.diagnostics);
		assert.deepEqual(result.emittedModules, []);
	});
});

test('empty record imports resolve type annotations without a constructor and preserve the local name', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const model = { path: 'src/model.virune', text: 'pub record Key {}\n' };
		const bridge = { path: 'src/bridge.virune', text: 'pub import type { Key as Token } from "./model.virune"\n' };
		for (const [header, name] of [
			['import type { Key } from "./model.virune"', 'Key'],
			['import type { Token as item } from "./bridge.virune"', 'item'],
			['import { Token as Item } from "./bridge.virune"', 'Item'],
		] as const) {
			for (const [result, expression, code] of [[name, 'x', ''], ['Int', 'x.id', 'L2014']] as const) {
				const text = header + '\npub fn keep(x: ' + name + ') -> ' + result + ' => ' + expression + '\n';
				const request = { ...input, entryPath, sources: [
					{ path: entryPath, text }, model, ...(header.includes('bridge') ? [bridge] : []),
				] };
				const stable = await compileWithLegacyKernel(request);
				const actual = await createSelfhostProjectKernel(module).compile(request);
				assert.equal(stable.accepted, !code, text);
				assert.deepEqual(stable.diagnostics.map(d => [d.code, d.message]),
					code ? [[code, 'Type ' + name + ' has no field id']] : [], text);
				assert.equal(actual.accepted, stable.accepted, text);
				assert.deepEqual(actual.diagnostics, stable.diagnostics, text);
				if (!actual.accepted) assert.deepEqual(actual.emittedModules, []);
			}
		}
	});
});

test('empty record annotations do not inherit compiler model fields after a layout edit', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('empty-record-annotation', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV4,
			{ reuseModuleBodies: true, deltaReply: true },
		);
		const entryPath = 'src/main.virune';
		for (const keyword of ['import', 'import type']) {
			const text = keyword + ' { Key as EmitContext } from "./model.virune"\n'
				+ 'pub fn read(x: EmitContext) -> Bool => x.isAsync\n';
			for (const field of ['', 'isAsync: Bool', '']) {
				const request = { ...input, entryPath, sources: [
					{ path: entryPath, text },
					{ path: 'src/model.virune', text: 'pub record Key { ' + field + ' }\n' },
				] };
				const legacy = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				const warm = session.compile(request);
				assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
				assert.equal(legacy.accepted, !!field);
				assert.deepEqual(legacy.diagnostics.map(d => [d.code, d.message]),
					field ? [] : [['L2014', 'Type EmitContext has no field isAsync']]);
				const actual = projectCompilerResultToKernelOutput(warm);
				assert.equal(actual.accepted, legacy.accepted);
				assert.deepEqual(actual.diagnostics, legacy.diagnostics);
				if (!actual.accepted) assert.deepEqual(actual.emittedModules, []);
			}
		}
	});
});

test('private aliases of imported empty records agree with the original spelling without a literal', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const keyword of ['import', 'import type']) {
			for (const result of ['Item', 'Other']) {
				const text = keyword + ' { Key as Item } from "./model.virune"\n'
					+ 'type Local = Item\nrecord Other {}\n'
					+ 'fn keep(x: Local) -> ' + result + ' => x\npub fn main() -> Int => 42\n';
				const request = { ...input, entryPath, sources: [
					{ path: entryPath, text },
					{ path: 'src/model.virune', text: 'pub record Key {}\n' },
				] };
				const stable = await compileWithLegacyKernel(request);
				const actual = await kernel.compile(request);
				assert.equal(stable.accepted, result === 'Item', text);
				assert.equal(actual.accepted, stable.accepted, text);
				assert.deepEqual(stable.diagnostics.map(d => d.code), result === 'Item' ? [] : ['L2043']);
				assert.deepEqual(actual.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
				if (!actual.accepted) assert.deepEqual(actual.emittedModules, []);
			}
		}
	});
});

test('empty record identity follows constructor spelling for type-only imports', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const model = { path: 'src/model.virune', text: 'pub record marker {}\n' };
		for (const name of ['Marker', 'marker', '_Marker']) {
			const text = 'import type { marker as ' + name + ' } from "./model.virune"\n'
				+ 'pub fn main() -> ' + name + ' => ' + name + ' {}\n';
			const request = { ...input, entryPath, sources: [model, { path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.equal(stable.accepted, name === 'Marker', JSON.stringify(stable.diagnostics));
			assert.equal(result.accepted, stable.accepted, name);
			if (stable.accepted) {
				assert.deepEqual(result.emittedModules.find(item => item.sourcePath === entryPath),
					stable.emittedModules.find(item => item.sourcePath === entryPath));
			} else {
				assert.deepEqual(result.diagnostics.map(d => d.code), ['L0002']);
				assert.deepEqual(result.emittedModules, []);
			}
		}
	});
});

test('block return mismatches retain both declaration and value diagnostics from Legacy', async () => {
	await withGeneratedCompiler(async (module, input) => {
		for (const text of [
			'pub fn main() -> Int {\nreturn false\n}\n',
			'fn wrong(left: Bool, right: Bool) -> Int {\nreturn left\n}\npub fn main() -> Int => 42\n',
			'fn wrong(a: Bool) -> Int {\nif a {\nreturn false\n}\nreturn 42\n}\npub fn main() -> Int => 42\n',
		]) {
			const entryPath = 'src/main.virune';
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const preview = await createSelfhostProjectKernel(module).compile(project);
			assert.deepEqual(stable.diagnostics.map(item => item.code), ['L2043', 'L2043']);
			assert.deepEqual(preview.diagnostics, stable.diagnostics);
		}
	});
});

test('ordinary imports check record fields at the owner of a public type re-export', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const [fields, codes] of [
			['{}', ['L2027']],
			['{ lost: 42 }', ['L2027', 'L2026']],
			['{ id: 1, id: 2 }', ['L2025']],
			['{ id: 42 }', []],
		] as const) {
			const text = 'import { Token as Item } from "./bridge.virune"\n'
				+ 'pub fn build() -> Item => Item ' + fields + '\n';
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: 'src/bridge.virune', text: 'pub import type { Key as Token } from "./model.virune"\n' },
				{ path: 'src/model.virune', text: 'pub record Key { id: Int }\n' },
			] };
			const stable = await compileWithLegacyKernel(request);
			const result = await createSelfhostProjectKernel(module).compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), codes);
			assert.equal(result.accepted, stable.accepted, fields);
			assert.deepEqual(result.diagnostics, stable.diagnostics);
			assert.deepEqual(result.emittedModules, stable.accepted ? stable.emittedModules : []);
		}
	});
});

test('project checks declared record fields independently of imports and declaration order', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const record = 'record Item { value: Int }\n';
		const read = 'fn read(item: Item) -> Int => item.value\n';
		const helper = { path: 'src/helper.virune', text: 'pub fn value() -> Int => 42\n' };
		const templates = [
			[{ path: entryPath, text: read + record + 'pub fn main() -> Int => read(Item { value: 42 })\n' }],
			[helper, { path: entryPath, text: 'import { value } from "./helper.virune"\n'
				+ read + record + 'pub fn main() -> Int => read(Item { value: value() })\n' }],
		];
		for (const sources of templates) {
			const request = { ...input, entryPath, sources };
			const result = await createSelfhostProjectKernel(module).compile(request);
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			const execution = await executeKernelOutputWithNode(request, result);
			assert.equal(execution.panic, null);
			assert.equal(execution.returnValue, 42);
		}

		const main = templates[1]![1]!;
		const invalidHelper = { ...helper, text: 'pub fn value() -> String => "bad"\n' };
		const request = { ...input, entryPath, sources: [invalidHelper, main] };
		const stable = await compileWithLegacyKernel(request);
		const preview = compileWithProjectCompilerBoundary(module, request);
		assert.equal(stable.accepted, false);
		assert.equal(preview.accepted, false);
		assert.deepEqual(preview.diagnostics.map(item => item.code), ['L2043']);
		assert.deepEqual(preview.emittedModules, []);
	});
});

test('scalar List fields are checked from the local record declaration without changing object representation', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const requestFor = (name: string, items: string, body: string): ProjectInput => ({
			...input,
			entryPath,
			sources: [{ path: entryPath, text: `record ${name} {\n flag: Bool\n items: List<Int>\n}\n`
				+ `pub fn main() -> Int {\n let item = ${name} { flag: true, items: ${items} }\n ${body}\n}\n` }],
		});
		const read = 'if item.flag {\n return List.length(item.items)\n }\n return -1';
		for (const [items, expected] of [['[]', 0], ['[1]', 1]] as const) {
			const request = requestFor('Item', items, read);
			const legacy = await compileWithLegacyKernel(request);
			const preview = await createSelfhostProjectKernel(module).compile(request);
			for (const result of [legacy, preview]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				assert.equal((await executeKernelOutputWithNode(request, result)).returnValue, expected);
			}
			const code = preview.emittedModules[0]?.code ?? '';
			assert.match(code, /\{flag: true, items: \[/u);
			assert.doesNotMatch(code, /\/\/ record Item/u);
		}

		const rejected = [
			[requestFor('Item', '["x"]', 'return 0'), 'L2043'],
			[requestFor('Item', '[1]', 'return item.missing'), 'L2014'],
			[requestFor('ParsedFunction', '[1]', 'let unexpected = item.cursor\n return 1'), 'L2014'],
		] as const;
		for (const [request, code] of rejected) {
			const legacy = await compileWithLegacyKernel(request);
			const preview = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual(legacy.diagnostics.map(item => item.code), [code]);
			assert.deepEqual(preview.diagnostics.map(item => item.code), [code]);
			assert.equal(preview.accepted, false);
			assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('forward local record references supply checker facts without adding a record tag', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const prefix = 'pub record Box { child: Vertex }\npub record Vertex { id: Int }\n';
		const requestFor = (text: string): ProjectInput => ({
			...input, entryPath, sources: [{ path: entryPath, text }],
		});
		const request = requestFor(prefix
			+ 'fn read(box: Box) -> Int => box.child.id\n'
			+ 'pub fn main() -> Int => read(Box { child: Vertex { id: 42 } })\n');
		const preview = await createSelfhostProjectKernel(module).compile(request);
		const legacy = await compileWithLegacyKernel(request);
		for (const result of [preview, legacy]) {
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			assert.equal((await executeKernelOutputWithNode(request, result)).returnValue, 42);
		}
		const code = preview.emittedModules[0]?.code ?? '';
		assert.match(code, /child: /u);
		// The descriptor is public. Constructing a Box must still use the
		// original representation, independently of the declaration metadata.
		assert.deepEqual(code.split('\n').filter(line => line.includes('// record Box') || line.includes('#Box')), [
			'export const Box = Object.freeze({ name: "Box", typeId: "project:src/main.virune#Box" });',
		]);
		const privateRecord = await createSelfhostProjectKernel(module).compile(requestFor(
			request.sources[0]!.text.replace('pub record Box', 'record Box'),
		));
		assert.equal(privateRecord.accepted, true, JSON.stringify(privateRecord.diagnostics));
		assert.doesNotMatch(privateRecord.emittedModules[0]!.code, /(?:\/\/ record Box|#Box)/u);

		for (const [text, code] of [
			[prefix + 'pub fn main(box: Box) -> Int => box.child.missing\n', 'L2014'],
			['pub record Box { child: Missing }\npub fn main(box: Box) -> Int => box.child.id\n', 'L2040'],
			[prefix + 'pub fn main(box: Box) -> String => box.child.id\n', 'L2043'],
		] as const) {
			const rejected = compileWithProjectCompilerBoundary(module, requestFor(text));
			assert.deepEqual(rejected.diagnostics.map(item => item.code), [code]);
			assert.equal(rejected.accepted, false);
			assert.deepEqual(rejected.emittedModules, []);
		}
	});
});

test('new record field facts do not change existing constructor representation', async () => {
	await withGeneratedCompiler((module, input) => {
		const entryPath = 'src/main.virune';
		const result = compileWithProjectCompilerBoundary(module, {
			...input,
			entryPath,
			sources: [
				{ path: 'src/helper.virune', text: 'pub fn value() -> Int => 42\n' },
				{ path: entryPath, text: 'import { value } from "./helper.virune"\n'
					+ 'pub fn make() -> Item => Item { value: value() }\n'
					+ 'pub record Item { value: Int }\npub fn main() -> Int => 42\n' },
			],
		});
		assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
		const code = result.emittedModules.find(item => item.sourcePath === entryPath)?.code ?? '';
		assert.match(code, /return \(\{value: value\(\$ctx\)\}\);/u);
		assert.doesNotMatch(code, /\/\/ record Item/u);
		assert.deepEqual(code.split('\n').filter(line => line.includes('#Item')), [
			'export const Item = Object.freeze({ name: "Item", typeId: "project:src/main.virune#Item" });',
		]);
	});
});

test('unused function annotations resolve only names visible at the declaration', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		const imported = 'import type { Receipt as Note } from "./model.virune"\n';
		for (const [header, annotation, valid] of [
			[imported, 'Note', true],
			[imported, 'Receipt', false],
			['', 'Note', false],
			['// 😀\n', 'List<Missing?>', false],
			['', 'Result<Int, Missing>', false],
			['import { f } from "./model.virune"\n', 'f', false],
			[imported, 'Note', true],
		] as const) {
			const text = header + 'fn unused(v: ' + annotation + ') -> Int => 1\npub fn main() -> Int => 7\n';
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: 'src/model.virune', text: 'pub record Receipt { total: Int }\npub fn f() -> Int => 42\n' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = await kernel.compile(project);
			const checked = projectCompilerResultToKernelOutput(session.compile(project));
			assert.equal(stable.accepted, valid);
			assert.equal(fresh.accepted, valid, text);
			assert.deepEqual(fresh.diagnostics, stable.diagnostics, text);
			assert.deepEqual(checked.diagnostics, fresh.diagnostics);
			assert.deepEqual(checked.emittedModules, fresh.emittedModules);
			if (!valid) {
				assert.deepEqual(fresh.diagnostics.map(item => item.code), ['L2040']);
				assert.deepEqual(fresh.emittedModules, []);
			}
		}
	});
});

test('type-only record declarations lower without losing frontend export metadata', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const projectInput: ProjectInput = {
			...input,
			entryPath: 'src/main.virune',
			sources: [{
				path: 'src/main.virune',
				text: 'pub record User derives Eq, Debug, Json {\n\tname: String\n}\n',
			}],
		};
		const result = compileWithProjectCompilerBoundary(module, projectInput);
		assert.equal(result.accepted, true);
		assert.deepEqual(result.diagnostics, []);
		assert.equal(result.stats.parsedModules, 1);
		assert.equal(result.stats.checkedModules, 1);
		assert.equal(result.stats.emittedModules, 1);
		assert.deepEqual(result.dependencies, []);
		assert.deepEqual(result.exportedSymbols, [
			{ modulePath: 'src/main.virune', name: 'User', declarationKind: 'RecordDeclaration' },
		]);
		assert.equal(result.emittedModules.length, 1);
		assert.equal(result.emittedModules[0]?.sourcePath, 'src/main.virune');
		assert.ok(result.emittedModules[0]?.code.startsWith(`${BASE_RUNTIME_IMPORT_LINE}\n`));
		const legacy = await compileWithLegacyKernel(projectInput);
		assert.equal(legacy.accepted, true);
		assert.deepEqual(result.emittedModules, legacy.emittedModules);
		assert.match(result.emittedModules[0]?.code ?? '', /export const User = Object\.freeze/u);
	});
});

test('record metadata in executable modules follows declarations through checked edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helper = { path: 'src/helper.virune', text: 'pub fn answer() -> Int => 42\n' };
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV4, { reuseModuleBodies: true, deltaReply: true },
		);
		const descriptors = (code: string) => code.split('\n').filter(line => line.startsWith('export const '));
		for (const visibility of ['pub ', 'internal ', '', 'pub ']) {
			const text = 'import { answer } from "./helper.virune"\n'
				+ 'pub record Empty {}\npub fn main() -> Int => answer()\n'
				+ visibility + 'record Items<T> { data: List<T> }\n'
				+ 'pub record class { value: Int }\n';
			const project = { ...input, entryPath, sources: [helper, { path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const result = compileWithProjectCompilerBoundary(module, project);
			const checked = session.compile(project);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			assert.deepEqual({ ...checked, stats: result.stats }, result);
			const expected = descriptors(stable.emittedModules.find(item => item.sourcePath === entryPath)!.code);
			assert.equal(expected.length, visibility ? 3 : 2);
			assert.deepEqual(descriptors(result.emittedModules.find(item => item.sourcePath === entryPath)!.code), expected);
			const run = await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(checked));
			assert.equal(run.panic, null);
			assert.equal(run.returnValue, 42);
		}
	});
});

test('record metadata cannot shadow runtime helpers or capture Object', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const names = ['Object', 'Array', 'Error', 'JSON', 'makeRecord', 'arguments', 'rootTaskContext'];
		const text = 'pub fn main() -> Int => 42\n' + names.map(name => 'pub record ' + name + ' {}\n').join('');
		const result = compileWithProjectCompilerBoundary(module, { ...input, entryPath, sources: [{ path: entryPath, text }] });
		assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
		const dir = await mkdtemp(join(temporaryRoot, 'record-exports-'));
		try {
			const path = join(dir, 'entry.mjs');
			await writeFile(path, result.emittedModules[0]!.code);
			const api = await import(pathToFileURL(path).href) as { main(): number } & Record<string, unknown>;
			assert.equal(api.main(), 42);
			assert.deepEqual(Object.keys(api).sort(), [...names, 'main'].sort());
			for (const name of names) {
				assert.deepEqual(api[name], { name, typeId: 'project:' + entryPath + '#' + name });
				assert.equal(Object.isFrozen(api[name]), true);
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
		const helper = { path: 'src/helper.virune', text: 'pub fn value() -> Int => 42\n' };
		for (const prefix of ['import { value as Object } from "./helper.virune"\n', 'fn Object() -> Int => 42\n']) {
			const text = prefix + 'pub fn main() -> Int => Object()\npub record Packet {}\n';
			const project = { ...input, entryPath, sources: [helper, { path: entryPath, text }] };
			const output = await createSelfhostProjectKernel(module).compile(project);
			assert.equal(output.accepted, true, JSON.stringify(output.diagnostics));
			const code = output.emittedModules.find(item => item.sourcePath === entryPath)!.code;
			assert.match(code, /export const Packet = /u);
			const run = await executeKernelOutputWithNode(project, output);
			assert.equal(run.panic, null);
			assert.equal(run.returnValue, 42);
		}
	});
});

test('record names reserve the local binding of a function import', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helper = { path: 'src/helper.virune', text: 'pub fn value() -> Int => 42\n' };
		for (const name of ['value', 'Receipt']) {
			const binding = name === 'value' ? 'value' : 'value as Receipt';
			const text = 'import { ' + binding + ' } from "./helper.virune"\n'
				+ 'pub fn main() -> Int => 42\npub record ' + name + ' {}\n';
			const project = { ...input, entryPath, sources: [helper, { path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const result = await createSelfhostProjectKernel(module).compile(project);
			assert.equal(stable.accepted, false);
			assert.equal(result.accepted, false);
			assert.deepEqual(result.diagnostics.map(d => d.code), ['L1005']);
			assert.deepEqual(result.diagnostics, stable.diagnostics);
			assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('record metadata preserves visibility, declaration order and safe JavaScript names', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const text of [
			'pub record Empty {}\n',
			'record Hidden { value: Int }\n',
			'pub record Box<T> { value: T }\n',
			'pub record Z { value: Int }\npub record A { value: String }\n',
			'pub record class { value: Int }\npub fn main() -> Int => 42\n',
		]) {
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(project);
			const result = compileWithProjectCompilerBoundary(module, project);
			assert.equal(legacy.accepted, true, text);
			assert.equal(result.accepted, true, text);
			assert.deepEqual(result.emittedModules, legacy.emittedModules, text);
		}
	});
});

test('project compilation preserves local and imported Future results across await', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helper = 'async fn helper(value: Int) -> Int {\n\treturn value + 2\n}\n';
		const direct = 'pub async fn main() -> Int {\n\treturn await helper(40)\n}\n';
		const stored = 'pub async fn main() -> Int {\n\tlet pending = helper(40)\n\treturn await pending\n}\n';
		const projects = [
			[{ path: entryPath, text: `${helper}\n${direct}` }],
			[{ path: entryPath, text: `${helper}\n${stored}` }],
			[
				{ path: 'src/helper.virune', text: `pub ${helper}` },
				{ path: entryPath, text: `import { helper } from "./helper.virune"\n\n${direct}` },
			],
		];
		for (const sources of projects) {
			const request = { ...input, entryPath, sources };
			const legacy = await compileWithLegacyKernel(request);
			assert.equal(legacy.accepted, true, JSON.stringify(legacy.diagnostics));
			const built = compileWithProjectCompilerBoundary(module, request);
			assert.equal(built.accepted, true, JSON.stringify(built.diagnostics));
			assert.deepEqual(built.emittedModules.map(item => item.code), legacy.emittedModules.map(item => item.code));
		}

		const rejected = [
			{ text: `${helper}\n${direct.replace('pub async', 'pub')}`, code: 'L2022' },
			{ text: `${helper.replace('async ', '')}\n${direct}`, code: 'L2023' },
			{ text: `${helper}\n${direct.replace('await ', '')}`, code: 'L2043' },
			{ text: `${helper}\n${direct.replace('40', '"40"')}`, code: 'L2043' },
		];
		for (const { text, code } of rejected) {
			const built = compileWithProjectCompilerBoundary(module, {
				...input, entryPath, sources: [{ path: entryPath, text }],
			});
			assert.equal(built.accepted, false, text);
			assert.equal(built.diagnostics[0]?.code, code, text);
			assert.deepEqual(built.emittedModules, []);
		}
	});
});

test('async matches and indirect calls execute without flattening match values', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helper = 'async fn helper(value: Int) -> Int {\n\treturn value + 2\n}\n';
		const expressions = [
			'match true {\n true => await helper(40)\n false => 0\n}',
			'match await helper(40) {\n 42 => 42\n _ => 0\n}',
			'match true {\n true => match true {\n true => await helper(40)\n false => 0\n }\n false => 0\n}',
			'await (match await helper(40) {\n 42 => helper(40)\n _ => helper(0)\n})',
			'await (helper)(40)',
			'await (call)(40)',
		];
		for (const expression of expressions) {
			const binding = expression.includes('(call)') ? '\tlet call = helper\n' : '';
			const text = `${helper}\npub async fn main() -> Int {\n${binding}\treturn ${expression}\n}\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const result = await createSelfhostProjectKernel(module).compile(request);
			assert.equal(result.accepted, true, text + JSON.stringify(result.diagnostics));
			const execution = await executeKernelOutputWithNode(request, result);
			assert.equal(execution.panic, null, text);
			assert.equal(execution.returnValue, 42, text);
		}
		for (const operator of ['==', '!=']) {
			const text = `${helper}\nfn same() -> Bool {\n\treturn helper(1) ${operator} helper(2)\n}\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.equal(result.accepted, false);
			assert.equal(result.diagnostics[0]?.code, 'L2049');
			assert.equal(result.diagnostics[0]?.message, legacy.diagnostics[0]?.message);
			assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('await propagates resolved Results and preserves Future types across call syntax', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const callResult of ['Ok(42)', 'Err("no value")']) {
			for (const body of [
				'let value = await load()?\n return Ok(value)',
				'let pending = if true then load() else (load)()\n let value = await pending?\n return Ok(value)',
			]) {
				const text = `async fn load() -> Result<Int, String> => ${callResult}\n\npub async fn main() -> Result<Int, String> {\n ${body}\n}\n`;
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const actual = await kernel.compile(request);
				const legacy = await compileWithLegacyKernel(request);
				assert.equal(actual.accepted, true, JSON.stringify(actual.diagnostics));
				assert.equal(legacy.accepted, true, JSON.stringify(legacy.diagnostics));
				const [expected, execution] = await Promise.all([
					executeKernelOutputWithNode(request, legacy),
					executeKernelOutputWithNode(request, actual),
				]);
				assert.deepEqual(execution, expected, text);
				assert.equal(execution.panic, null, text);
			}
		}
	});
});

test('tuple construction and nested patterns match the stable compiler', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const cases = [
			{
				text: 'pub fn main() -> Int {\n let Array = 2\n return match (40, 1) {\n (n, _) => n + Array\n }\n}\n',
				expected: 42,
			},
			{
				text: 'fn Array() -> Int => 2\npub fn main() -> Int {\n return match (40, 1) {\n (n, _) => n + Array()\n }\n}\n',
				expected: 42,
			},
			{
				text: 'fn identity(value: Int) -> Int {\n return value\n}\npub fn main() -> Int {\n return match (identity, 42) {\n (f, value) => f(value)\n }\n}\n',
				expected: 42,
			},
			{
				text: 'fn add(left: Int, right: Int) -> Int {\n return left + right\n}\npub fn main() -> Int {\n return match ((add, 40), 2) {\n ((f, left), right) => f(left, right)\n }\n}\n',
				expected: 42,
			},
			{
				text: 'pub fn main() -> Int {\n return match (("x", 40), 2) {\n ((_, value), extra) => value + extra\n }\n}\n',
				expected: 42,
			},
			{
				text: 'pub fn main() -> (Int, Int) {\n return match (8, 3) {\n (a, b) => (b + 1, a - 1)\n }\n}\n',
				expected: [4, 7],
			},
			{
				text: 'pub fn main() -> Int {\n return match (40, 2) {\n (1, found) => found\n _ => 42\n }\n}\n',
				expected: 42,
			},
		];
		for (const { text, expected } of cases) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const actual = await kernel.compile(request);
			const legacy = await compileWithLegacyKernel(request);
			assert.equal(actual.accepted, true, JSON.stringify(actual.diagnostics));
			assert.deepEqual(actual.emittedModules, legacy.emittedModules);
			const executed = await executeKernelOutputWithNode(request, actual);
			assert.deepEqual(executed.returnValue, expected);
			assert.equal(executed.panic, null);
		}
		const rejected = [
			{ text: 'pub fn main() -> Int {\n return match (40, 2) {\n (a, b, c) => a + b + c\n }\n}\n', code: 'L2112' },
			{ text: 'pub fn main() -> Int {\n return match 1 {\n (a, b) => a\n }\n}\n', code: 'L2111' },
			{ text: 'pub fn main() -> (Int, String) {\n return (40, 2)\n}\n', code: 'L2043' },
			{ text: 'pub fn main() -> (Int, Int) {\n return (40, 2,)\n}\n', code: 'L0002' },
		];
		for (const { text, code } of rejected) {
			const result = await kernel.compile({ ...input, entryPath, sources: [{ path: entryPath, text }] });
			assert.equal(result.accepted, false, text);
			assert.equal(result.diagnostics[0]?.code, code, text);
			assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('optional tuple payloads preserve construction, pattern bindings and invalid elements', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const program = (value: string, nested: boolean) => `fn pair() -> (Int, Int)? {
	return ${value}
}
pub fn main() -> Int {
	return match ${nested ? '(pair(), 0)' : 'pair()'} {
		${nested ? '(Some((left, right)), extra) => left + right + extra' : 'Some((left, right)) => left + right'}
		${nested ? '(None, _) => 0' : 'None => 0'}
	}
}
`;
		const requestFor = (value: string, nested = false) => ({ ...input, entryPath, sources: [{ path: entryPath, text: program(value, nested) }] });
		for (const [value, result, nested] of [['Some((40, 2))', 42, false], ['None', 0, false], ['Some((40, 2))', 42, true]] as const) {
			const request = requestFor(value, nested);
			const stable = await compileWithLegacyKernel(request);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			const actual = await kernel.compile(request);
			assert.equal(actual.accepted, true, JSON.stringify(actual.diagnostics));
			// Existing Option formatting differs; compare executed behavior.
			const baseline = await executeKernelOutputWithNode(request, stable);
			const executed = await executeKernelOutputWithNode(request, actual);
			assert.equal(baseline.returnValue, result);
			assert.equal(executed.returnValue, baseline.returnValue);
			assert.equal(baseline.panic, null);
			assert.equal(executed.panic, baseline.panic);
		}
		const invalid = await kernel.compile(requestFor('Some(("wrong", 2))'));
		assert.equal(invalid.accepted, false);
		assert.equal(invalid.diagnostics[0]?.code, 'L2043');
		assert.deepEqual(invalid.emittedModules, []);
		const future = { ...input, entryPath, sources: [{ path: entryPath, text:
			'async fn load() -> Int => 42\npub async fn main() -> Bool {\n let pending = Some((load(), 2))\n return pending == pending\n}\n',
		}] };
		const baseline = await compileWithLegacyKernel(future);
		const rejectedFuture = await kernel.compile(future);
		assert.equal(baseline.diagnostics[0]?.code, 'L2049');
		assert.equal(rejectedFuture.accepted, false);
		assert.equal(rejectedFuture.diagnostics[0]?.code, 'L2049');
		assert.deepEqual(rejectedFuture.emittedModules, []);
	});
});

test('lists of tuples preserve checked element types and runtime values', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const examples = [
			`pub fn main() -> Int {
	let items: List<(Int, Int)> = [(20, 22)]
	let mut total = 0
	for item in items {
		let sum = match item { (left, right) => left + right }
		total = total + sum
	}
	return total
}
`,
			`fn pairs() -> List<(Int, (Int, Int))>? {
	return Some([(20, (11, 11))])
}
pub fn main() -> Int {
	return match pairs() {
		Some(items) => match List.get(items, 0) {
			Some((left, (middle, right))) => left + middle + right
			None => 0
		}
		None => 0
	}
}
`,
		];
		for (const text of examples) {
			const probe = request(text);
			const stable = await compileWithLegacyKernel(probe);
			const preview = await kernel.compile(probe);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
			const reference = await executeKernelOutputWithNode(probe, stable);
			const executed = await executeKernelOutputWithNode(probe, preview);
			assert.equal(reference.returnValue, 42);
			assert.equal(executed.returnValue, reference.returnValue);
			assert.equal(reference.panic, null);
			assert.equal(executed.panic, null);
		}
		const futureLists = ['[(load(), 2)]', 'Some([(load(), 2)])', '[([(load(), 2)], 3)]'];
		const rejected = [
			{ text: examples[0]!.replace('(20, 22)', '("wrong", 22)'), code: 'L2043' },
			...futureLists.map(value => ({ text: `async fn load() -> Int => 42
pub async fn main() -> Bool {
	let items = ${value}
	return items == items
}
`, code: 'L2049' })),
		];
		for (const { text, code } of rejected) {
			const probe = request(text);
			const stable = await compileWithLegacyKernel(probe);
			const preview = await kernel.compile(probe);
			assert.ok(stable.diagnostics.some(diagnostic => diagnostic.code === code), JSON.stringify(stable.diagnostics));
			assert.equal(preview.accepted, false);
			assert.ok(preview.diagnostics.some(diagnostic => diagnostic.code === code), JSON.stringify(preview.diagnostics));
			assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('private primitive aliases are resolved in project lowering without weakening checks', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const kernel = createSelfhostProjectKernel(module);
		const source = `fn value() -> Count {
	let result: Count = 42
	return result
}
type Count = Int
pub fn main() -> Int => value()
`;
		const supported = request(source);
		const stable = await compileWithLegacyKernel(supported);
		const preview = await kernel.compile(supported);
		assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		const reference = await executeKernelOutputWithNode(supported, stable);
		const observed = await executeKernelOutputWithNode(supported, preview);
		assert.equal(reference.returnValue, 42);
		assert.equal(observed.returnValue, reference.returnValue);
		assert.equal(observed.panic, null);

		// Previously rejected as unsupported even though Legacy accepts this field.
		const withField = source + '\nrecord Box { amount: Count }\n';
		for (const text of [withField, withField + 'fn read(box: Box) -> Int => box.amount\n']) {
			const project = request(text);
			for (const result of [await compileWithLegacyKernel(project), await kernel.compile(project)]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				assert.equal((await executeKernelOutputWithNode(project, result)).returnValue, 42);
			}
		}

		for (const [text, code] of [
			[source.replace('result: Count = 42', 'result: Count = "wrong"'), 'L2043'],
			[source.replace('type Count = Int', 'type Count = Int\ntype Count = Bool'), 'L1001'],
			[source.replace('type Count = Int', 'type Int = Bool'), 'L1001'],
			[source.replace('type Count = Int', 'type HttpResponse = Int'), 'L1001'],
			[source.replace('type Count = Int', 'type Count<T> = T'), 'L2040'],
			[source.replace('type Count = Int', 'type Count = Count'), 'SHP3310'],
			[source.replace('result: Count', 'result: Count<Int>'), 'L2041'],
			[withField + 'fn read(box: Box) -> Bool => box.amount\n', 'L2043'],
			[source.replace('pub fn main() -> Int', 'pub fn main() -> Count'), 'SHP3310'],
		]) {
			const rejected = await kernel.compile(request(text!));
			assert.equal(rejected.accepted, false, text);
			assert.ok(rejected.diagnostics.some(diagnostic => diagnostic.code === code), JSON.stringify(rejected.diagnostics));
			assert.deepEqual(rejected.emittedModules, []);
		}
	});
});

test('generic alias targets report unknown module-scope names before lowering', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const request = (text: string): ProjectInput => ({ ...input, entryPath: path, sources: [{ path, text }] });
		const kernel = createSelfhostProjectKernel(module);
		for (const text of [
			'type Loop<T> = Loop<T>\ntype IntLoop = Loop<Int>\n',
			'type Unsupported = List<List<Int>>\ntype Loop<T> = Loop<T>\n',
			'//! 😀\r\ntype Wrap<T> = List<Missing>\r\n',
		]) {
			const invalid = request(text);
			const stable = await compileWithLegacyKernel(invalid);
			const preview = await kernel.compile(invalid);
			assert.deepEqual(stable.diagnostics.map(item => item.code), ['L2040']);
			assert.equal(preview.accepted, false);
			assert.deepEqual(preview.diagnostics, stable.diagnostics);
			assert.equal(preview.stats.checkedModules, stable.stats.checkedModules);
			assert.deepEqual(preview.emittedModules, []);
		}
		const broken = { path: 'src/helper.virune', text: 'type Loop<T> = Loop<T>\npub fn answer() -> Int => 42\n' };
		const entry = { path, text: 'import { answer } from "./helper.virune"\npub fn main() -> Int => answer()\n' };
		for (const sources of [[entry, broken], [broken, entry]]) {
			const invalid = { ...input, entryPath: path, sources };
			const stable = await compileWithLegacyKernel(invalid);
			const preview = await kernel.compile(invalid);
			assert.equal(preview.accepted, false);
			assert.deepEqual(preview.diagnostics, stable.diagnostics);
			assert.equal(preview.stats.checkedModules, 2);
			assert.equal(preview.stats.checkedModules, stable.stats.checkedModules);
			assert.deepEqual(preview.emittedModules, []);
		}
		const bound = request('type T = Int\ntype Loop<T> = Loop<T>\n');
		assert.equal((await compileWithLegacyKernel(bound)).accepted, true);
		const preview = await kernel.compile(bound);
		assert.deepEqual(preview.diagnostics.map(item => item.code), ['SHP3310']);
		assert.deepEqual(preview.emittedModules, []);
	});
});

test('local non-generic alias chains lower to their scalar type in either declaration order', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const kernel = createSelfhostProjectKernel(module);
		for (const declarations of ['type Base = Int\ntype Mid = Base\ntype Count = Mid', 'type Count = Mid\ntype Mid = Base\ntype Base = Int']) {
			const text = declarations + '\nfn value() -> Count => 42\npub fn main() -> Int => value()\n';
			const source = request(text);
			for (const output of [await compileWithLegacyKernel(source), await kernel.compile(source)]) {
				assert.equal(output.accepted, true, JSON.stringify(output.diagnostics));
				assert.equal((await executeKernelOutputWithNode(source, output)).returnValue, 42);
			}
			const rejected = await kernel.compile(request(text.replace('=> 42', '=> "wrong"')));
			assert.equal(rejected.accepted, false);
			assert.deepEqual(rejected.emittedModules, []);
			assert.ok(rejected.diagnostics.some(diagnostic => diagnostic.code === 'L2043'));
		}
	});
});

test('public alias chains follow provider declarations through edits and renamed imports', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('alias-chain', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV2, { reuseLoweringParses: true },
		);
		const entryPath = 'src/main.virune';
		for (const reverse of [false, true]) {
			// Reversing declarations changes Count's AST ID but not its identity
			// or resolved type. Both reorderings preserve the consumer's check.
			for (const [type, swap, hits] of [['Int ', false, reverse ? 1 : 0], ['Bool', false, 0], ['Int ', false, 0],
				['Int ', true, 1], ['Int ', true, 2]] as const) {
				const declarations = ['pub type Count = Middle', 'pub type Middle = Base', 'pub type Base = ' + type];
				if (swap) declarations.push(declarations.splice(1, 1)[0]!);
				if (reverse) declarations.reverse();
				const project = { ...input, entryPath, sources: [
					{ path: entryPath, text: 'import { Count as N } from "./model.virune"\nfn value() -> N => 42\npub fn main() -> Int => 42\n' },
					{ path: 'src/model.virune', text: declarations.join('\n') + '\n' },
				] };
				const legacy = await compileWithLegacyKernel(project);
				const fresh = compileWithProjectCompilerBoundary(module, project);
				const warm = session.compile(project);
				assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
				assert.equal(legacy.accepted, type !== 'Bool', JSON.stringify(legacy.diagnostics));
				assert.equal(fresh.accepted, legacy.accepted, JSON.stringify(fresh.diagnostics));
				assert.deepEqual(fresh.diagnostics.map(item => item.code), legacy.diagnostics.map(item => item.code));
				assert.equal(warm.stats.reusedCheckedModules, hits);
				if (!fresh.accepted) assert.deepEqual(fresh.emittedModules, []);
			}
		}
	});
});

test('checked sessions reuse imported aliases across unrelated declaration renumbering', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const entryPath = 'src/main.virune';
		const providerPath = 'src/provider.virune';
		const otherPath = 'src/other.virune';
		const provider = (body: string, target = 'Int', name = 'Count', visible = true) =>
			'fn earlier(value: Int) -> Int => ' + body + '\n' + (visible ? 'pub ' : '') + 'type ' + name + ' = ' + target + '\n';
		const consumer = (path = './provider.virune', name = 'Count', shadow = '') =>
			'import { ' + name + ' as Local } from "' + path + '"\n' + shadow
			+ 'fn copy(value: Local) -> Local => value\npub fn main() -> Int => 42\n';
		const initial = provider('value');
		const edited = provider('value + 1 + 2');
		const declarationId = (text: string, name = 'Count') => {
			const parsed = compiler.parseFrontendContract(text);
			const encoded = parsed.$values[0];
			assert.equal(parsed.$tag, 'Ok');
			assert.equal(typeof encoded, 'string');
			if (typeof encoded !== 'string') throw new Error('missing frontend payload');
			const packet = JSON.parse(encoded) as { accepted: boolean; nodes: { id: number; kind: string; text: string }[] };
			assert.equal(packet.accepted, true);
			const declaration = packet.nodes.find(node => node.kind === 'TypeAliasDeclaration' && node.text === name);
			assert.ok(declaration);
			return declaration.id;
		};
		// The positive case really changes the transient AST ID, not just text.
		assert.notEqual(declarationId(initial), declarationId(edited));

		let consumerAliases: string | undefined;
		const session = createCheckedProjectSession(
			createFrontendParseSession('imported-alias-renumbering', compiler.parseFrontendContract, () => undefined),
			request => {
				const reply = compiler.compileProjectCheckedV3(request);
				const encoded = reply.$values[0];
				assert.equal(reply.$tag, 'Ok');
				assert.equal(typeof encoded, 'string');
				if (typeof encoded !== 'string') throw new Error('missing checked payload');
				const payload = JSON.parse(encoded) as { loweringParses: { path: string; aliasesJson: string }[] };
				consumerAliases = payload.loweringParses.find(packet => packet.path === entryPath)?.aliasesJson;
				return reply;
			},
			{ reuseModuleBodies: true, reuseUnchangedResult: true },
		);
		const step = async (
			path: string, model: string, main: string, accepted: boolean,
			expected: { parsedHits: number; checkerHits: number; invalidated?: number; rejectedCode?: string },
		) => {
			const project = { ...input, entryPath, sources: [{ path: entryPath, text: main }, { path, text: model }] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.equal(stable.accepted, accepted, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, accepted, JSON.stringify(fresh.diagnostics));
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.equal(warm.stats.reusedParsedModules, expected.parsedHits);
			assert.equal(warm.stats.reusedCheckedModules, expected.checkerHits);
			if (expected.invalidated !== undefined) assert.equal(warm.stats.invalidatedModules, expected.invalidated);
			if (!accepted) {
				assert.deepEqual(warm.emittedModules, []);
				assert.ok(expected.rejectedCode);
				assert.ok(stable.diagnostics.some(item => item.code === expected.rejectedCode));
				assert.ok(warm.diagnostics.some(item => item.code === expected.rejectedCode));
				assert.equal(consumerAliases, undefined);
			} else {
				assert.equal(warm.stats.checkedModules + warm.stats.reusedCheckedModules, 2);
				assert.ok(consumerAliases);
				const execution = await executeKernelOutputWithNode(project, stable);
				assert.equal(execution.returnValue, 42);
				assert.deepEqual(await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(warm)), execution);
			}
			return consumerAliases;
		};
		const originalKey = await step(providerPath, initial, consumer(), true, { parsedHits: 0, checkerHits: 0, invalidated: 0 });
		assert.equal(await step(providerPath, edited, consumer(), true, { parsedHits: 1, checkerHits: 1, invalidated: 1 }), originalKey);
		const changedTargetModel = provider('value + 1 + 2', 'Bool');
		const changedTarget = await step(providerPath, changedTargetModel, consumer(), true, { parsedHits: 1, checkerHits: 0, invalidated: 2 });
		assert.notEqual(changedTarget, originalKey);
		assert.equal(await step(providerPath, edited, consumer(), true, { parsedHits: 1, checkerHits: 0, invalidated: 2 }), originalKey);
		// This edit also makes the old checker result observably invalid:
		// the unchanged consumer returns an Int where the new alias needs Bool.
		const constant = consumer().replace('fn copy(value: Local) -> Local => value', 'fn copy() -> Local => 42');
		await step(providerPath, edited, constant, true, { parsedHits: 1, checkerHits: 1, invalidated: 1 });
		await step(providerPath, changedTargetModel, constant, false, { parsedHits: 1, checkerHits: 0, rejectedCode: 'L2043' });
		await step(providerPath, edited, constant, true, { parsedHits: 1, checkerHits: 0 });
		assert.equal(await step(providerPath, edited, consumer(), true, { parsedHits: 1, checkerHits: 1, invalidated: 1 }), originalKey);
		// A private alias no longer supplies import evidence. Do not revive a
		// stale successful checker packet on rejection or during recovery.
		await step(providerPath, provider('value + 1 + 2', 'Int', 'Count', false), consumer(), false, { parsedHits: 1, checkerHits: 0, rejectedCode: 'L4004' });
		assert.equal(await step(providerPath, edited, consumer(), true, { parsedHits: 1, checkerHits: 0 }), originalKey);
		// A malformed provider has no valid lowering receipt. Repair still
		// reuses the caller's frontend parse, but never its old checked packet.
		await step(providerPath, edited.replace('type Count = Int', 'type Count ='), consumer(), false, {
			parsedHits: 1, checkerHits: 0, rejectedCode: 'L0002',
		});
		assert.equal(await step(providerPath, edited, consumer(), true, { parsedHits: 1, checkerHits: 0 }), originalKey);
		// Changing the original declaration name or module preserves the
		// resolved primitive but must change the declaration identity.
		const renamedModel = provider('value + 1 + 2', 'Int', 'Total');
		const renamed = await step(providerPath, renamedModel, consumer('./provider.virune', 'Total'), true, { parsedHits: 0, checkerHits: 0, invalidated: 2 });
		assert.notEqual(renamed, originalKey);
		const movedConsumer = consumer('./other.virune', 'Total');
		const moved = await step(otherPath, renamedModel, movedConsumer, true, { parsedHits: 0, checkerHits: 0, invalidated: 1 });
		assert.notEqual(moved, renamed);
		await step(otherPath, renamedModel, consumer('./other.virune', 'Total', 'record Local { value: Int }\n'), false, { parsedHits: 1, checkerHits: 0, rejectedCode: 'L1001' });
		assert.equal(await step(otherPath, renamedModel, movedConsumer, true, { parsedHits: 1, checkerHits: 0 }), moved);

		// A used record-target alias has the same stable declaration key,
		// while its field and trait witnesses independently govern checking.
		const recordModel = (earlier: string, value = 'Int', spare = 'Bool', derivesEq = true) => [
			'fn earlier(value: Int) -> Int => ' + earlier,
			'pub record Token' + (derivesEq ? ' derives Eq' : '') + ' { value: ' + value + ', spare: ' + spare + ' }',
			'pub type Part = Token',
			'pub fn make() -> Part => Token { value: ' + (value === 'Int' ? '42' : '"bad"') +
				', spare: ' + (spare === 'Bool' ? 'true' : '"extra"') + ' }',
			'',
		].join('\n');
		const recordMain = 'import { Part as Local, make } from "./other.virune"\nfn read(item: Local) -> Int => item.value\nfn same(item: Local) -> Bool => item == item\npub fn main() -> Int => if same(make()) then read(make()) else 0\n';
		const recordInitial = recordModel('value');
		const recordEdited = recordModel('value + 1 + 2');
		assert.notEqual(declarationId(recordInitial, 'Part'), declarationId(recordEdited, 'Part'));
		const recordKey = await step(otherPath, recordInitial, recordMain, true, { parsedHits: 0, checkerHits: 0, invalidated: 2 });
		assert.equal(await step(otherPath, recordEdited, recordMain, true, { parsedHits: 1, checkerHits: 1, invalidated: 1 }), recordKey);

		// Even when the edited program is still valid, a changed layout must
		// trigger a check; the lowering key alone does not prove checker reuse.
		const changedSpare = recordModel('value + 1 + 2', 'Int', 'String');
		assert.equal(await step(otherPath, changedSpare, recordMain, true, { parsedHits: 1, checkerHits: 0, invalidated: 2 }), recordKey);
		assert.equal(await step(otherPath, recordEdited, recordMain, true, { parsedHits: 1, checkerHits: 0, invalidated: 2 }), recordKey);
		await step(otherPath, recordModel('value + 1 + 2', 'String'), recordMain, false, {
			parsedHits: 1, checkerHits: 0, rejectedCode: 'L2043',
		});
		assert.equal(await step(otherPath, recordEdited, recordMain, true, { parsedHits: 1, checkerHits: 0 }), recordKey);
		await step(otherPath, recordModel('value + 1 + 2', 'Int', 'Bool', false), recordMain, false, {
			parsedHits: 1, checkerHits: 0, rejectedCode: 'L2049',
		});
		assert.equal(await step(otherPath, recordEdited, recordMain, true, { parsedHits: 1, checkerHits: 0 }), recordKey);
	});
});

test('public scalar alias imports check against their current provider declaration', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const provider = 'src/provider.virune';
		const spare = 'src/spare.virune';
		const providerText = ['pub type Count = Int \n', 'pub type Count = Bool\n'];
		assert.equal(providerText[0]!.length, providerText[1]!.length);
		const tested = 'import { Count } from "./provider.virune"\nimport { alive } from "./spare.virune"\nfn identity(value: Count) -> Count => value\npub fn main() -> Int => alive()\n';
		const source = (index: number, text = tested): ProjectInput => ({
			...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: provider, text: providerText[index]! },
				{ path: spare, text: 'import { Count } from "./provider.virune"\npub fn alive() -> Int => 42\n' },
			],
		});
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		const openParse = () => createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined);
		const v1 = createCheckedProjectSession(openParse(), exports.compileProjectCheckedV1);
		const v2 = createCheckedProjectSession(openParse(), exports.compileProjectCheckedV2, { reuseLoweringParses: true });
		const kernel = createSelfhostProjectKernel(module);
		for (const [index, reused] of [[0, 0], [1, 1], [0, 1], [0, 3]] as const) {
			const project = source(index);
			const stable = await compileWithLegacyKernel(project);
			const cold = compileWithProjectCompilerBoundary(module, project);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			assert.equal(cold.accepted, true, JSON.stringify(cold.diagnostics));
			assert.equal((await executeKernelOutputWithNode(project, await kernel.compile(project))).returnValue, 42);
			for (const [session, expectedReuse] of [[v1, 0], [v2, reused]] as const) {
				const checked = session.compile(project);
				assert.equal(checked.accepted, true, JSON.stringify(checked.diagnostics));
				assert.deepEqual(checked.diagnostics, cold.diagnostics);
				assert.deepEqual(checked.emittedModules, cold.emittedModules);
				assert.equal(checked.stats.reusedCheckedModules, expectedReuse);
			}
		}
		const valueUse = tested.replace('fn identity(value: Count) -> Count => value', 'fn identity() -> Count => 42');
		for (const [index, valid] of [[0, true], [1, false], [0, true]] as const) {
			const project = source(index, valueUse);
			const stable = await compileWithLegacyKernel(project);
			const cold = compileWithProjectCompilerBoundary(module, project);
			assert.equal(stable.accepted, valid);
			assert.equal(cold.accepted, valid, JSON.stringify(cold.diagnostics));
			if (!valid) {
				assert.ok(stable.diagnostics.some(item => item.code === 'L2043'));
				assert.ok(cold.diagnostics.some(item => item.code === 'L2043'));
				assert.deepEqual(cold.emittedModules, []);
			}
			for (const session of [v1, v2]) {
				const warm = session.compile(project);
				assert.equal(warm.accepted, cold.accepted);
				assert.deepEqual(warm.diagnostics, cold.diagnostics);
				assert.deepEqual(warm.emittedModules, cold.emittedModules);
			}
		}
		const scoped = { ...input, entryPath, sources: [
			{ path: 'src/one.virune', text: 'pub type Count = Int\n' },
			{ path: 'src/two.virune', text: 'pub type Count = Bool\n' },
			{ path: entryPath, text: 'import { Count as Left } from "./one.virune"\nimport { Count as Right } from "./two.virune"\nfn answer() -> Left => 42\nfn flag() -> Right => true\npub fn main() -> Int => answer()\n' },
		] };
		assert.equal((await compileWithLegacyKernel(scoped)).accepted, true);
		const accepted = await kernel.compile(scoped);
		assert.equal(accepted.accepted, true, JSON.stringify(accepted.diagnostics));
		assert.equal((await executeKernelOutputWithNode(scoped, accepted)).returnValue, 42);
		for (const [text, expected] of [
			['type Count = Int\n', 'L4004'],
			['pub type Count<T> = T\n', 'L2040'],
			['type Hidden = Int\npub type Count = Hidden\n', 'SHP3310'],
		] as const) {
			const project = source(0);
			const changed = { ...project, sources: project.sources.map(item => item.path === provider ? { path: provider, text } : item) };
			assert.equal((await compileWithLegacyKernel(changed)).accepted, false);
			const rejected = compileWithProjectCompilerBoundary(module, changed);
			assert.equal(rejected.accepted, false);
			assert.ok(rejected.diagnostics.some(d => d.code === expected), JSON.stringify(rejected.diagnostics));
			assert.deepEqual(rejected.emittedModules, []);
		}
		// Consuming a function whose signature names its provider's own
		// public alias must use the resolved type, without importing a JS alias.
		const bridge = { ...input, entryPath, sources: [
			{ path: provider, text: 'pub type Count = Int\npub fn right(value: Count) -> Count => value\n' },
			{ path: entryPath, text: 'import { right } from "./provider.virune"\npub fn main() -> Int => right(42)\n' },
		] };
		const legacyBridge = await compileWithLegacyKernel(bridge);
		const nativeBridge = await kernel.compile(bridge);
		assert.equal(legacyBridge.accepted, true);
		assert.equal(nativeBridge.accepted, true, JSON.stringify(nativeBridge.diagnostics));
		assert.equal((await executeKernelOutputWithNode(bridge, nativeBridge)).returnValue, 42);
		const sameModule = { ...input, entryPath, sources: [{ path: entryPath, text: 'pub type Count = Int\npub fn main() -> Count => 42\n' }] };
		const local = await kernel.compile(sameModule);
		assert.equal(local.accepted, true);
		assert.equal((await executeKernelOutputWithNode(sameModule, local)).returnValue, 42);

		const aliasImport = 'import { Count } from "./provider.virune"\n';
		for (const [body, code] of [
			['record Count { value: Int }\nfn answer() -> Count => 42\npub fn main() -> Int => 42\n', 'L1001'],
			['fn Count() -> Int => 42\npub fn main() -> Count => Count()\n', 'L1005'],
			['enum Choice<Count> { Use(Count) }\npub fn main() -> Int => 42\n', null],
		] as const) {
			const request = { ...input, entryPath, sources: [bridge.sources[0]!, { path: entryPath, text: aliasImport + body }] };
			const legacy = await compileWithLegacyKernel(request);
			const cold = compileWithProjectCompilerBoundary(module, request);
			assert.equal(legacy.accepted, code === null);
			assert.equal(cold.accepted, legacy.accepted, JSON.stringify(cold.diagnostics));
			if (code !== null) {
				assert.ok(cold.diagnostics.some(d => d.code === code));
				assert.deepEqual(cold.emittedModules, []);
			}
		}
		const reexposed = { ...bridge, sources: [
			{ path: provider, text: 'pub type Count = Int\n' },
			{ path: 'src/bridge.virune', text: aliasImport + 'pub fn right(value: Count) -> Count => value\n' },
			{ path: entryPath, text: 'import { right } from "./bridge.virune"\npub fn main() -> Int => 42\n' },
		] };
		const legacyExposure = await compileWithLegacyKernel(reexposed);
		const nativeExposure = compileWithProjectCompilerBoundary(module, reexposed);
		const unavailable = legacyExposure.diagnostics.find(item => item.code === 'L4011');
		assert.ok(unavailable);
		assert.equal(nativeExposure.diagnostics[0]?.code, 'L4011');
		assert.deepEqual(nativeExposure.diagnostics[0]?.span, unavailable.span);
		assert.deepEqual(nativeExposure.emittedModules, []);

		// Dropping the last public alias is also a change to an unchanged
		// consumer: its formerly structural scalar becomes a nominal record.
		const beforeRemoval = source(0);
		assert.equal(v2.compile(beforeRemoval).accepted, true);
		const afterRemoval = { ...beforeRemoval, sources: beforeRemoval.sources.map(item => item.path === provider
			? { ...item, text: 'pub record Count { value: Int }\n' } : item) };
		const replacementCold = compileWithProjectCompilerBoundary(module, afterRemoval);
		const replacementWarm = v2.compile(afterRemoval);
		assert.equal((await compileWithLegacyKernel(afterRemoval)).accepted, true);
		assert.equal(replacementCold.accepted, true);
		assert.equal(replacementWarm.accepted, true);
		assert.deepEqual(replacementWarm.emittedModules, replacementCold.emittedModules);
		assert.equal(replacementWarm.stats.reusedCheckedModules, 1);
	});
});

test('public scalar aliases validate import identities and module namespaces before lowering', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const provider = 'src/lib/provider.virune';
		const providerSource = { path: provider, text: 'pub type Count = Int\npub fn value() -> Int => 42\npub fn add(n: Int, m: Int) -> Int => n + m\n' };
		const request = (text: string): ProjectInput => ({
			...input, entryPath, sources: [providerSource, { path: entryPath, text }],
		});
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		const openParse = () => createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined);
		const v1 = createCheckedProjectSession(openParse(), exports.compileProjectCheckedV1);
		const v2 = createCheckedProjectSession(openParse(), exports.compileProjectCheckedV2, { reuseLoweringParses: true });
		const rest = ' from "./lib/provider.virune"\n';
		const entry = 'pub fn main() -> Int => 42\n';
		const valid = request('import { Count as Left }' + rest + 'import { Count as Right } from "./lib/./provider.virune"\n' +
			'fn left(value: Left) -> Left => value\nfn right(value: Right) -> Right => value\n' + entry);
		assert.equal((await compileWithLegacyKernel(valid)).accepted, true);
		const accepted = compileWithProjectCompilerBoundary(module, valid);
		assert.equal(accepted.accepted, true, JSON.stringify(accepted.diagnostics));
		for (const session of [v1, v2]) {
			assert.deepEqual(session.compile(valid).emittedModules, accepted.emittedModules);
		}
		const distinct = request('import { Count, value as answer }' + rest + 'pub fn main() -> Int => answer()\n');
		assert.equal((await compileWithLegacyKernel(distinct)).accepted, true);
		const distinctCold = compileWithProjectCompilerBoundary(module, distinct);
		assert.equal(distinctCold.accepted, true, JSON.stringify(distinctCold.diagnostics));
		for (const text of [
			'import { Count, value as Count }' + rest + 'pub fn main() -> Int => Count()\n',
			'import { value as Count, Count }' + rest + entry,
			'import { Count as value, value }' + rest + entry,
			'import { Count as Num }' + rest + 'import { add as Num } from "./lib/./provider.virune"\n' + entry,
		]) {
			const source = request(text);
			const stable = await compileWithLegacyKernel(source);
			const collision = stable.diagnostics.find(d => d.code === 'L1005');
			assert.ok(collision, JSON.stringify(stable.diagnostics));
			const cold = compileWithProjectCompilerBoundary(module, source);
			assert.equal(cold.accepted, false, text);
			assert.deepEqual(cold.diagnostics, [{ ...collision, notes: [] }]);
			assert.deepEqual(cold.emittedModules, []);
			for (const session of [v1, v2]) {
				assert.deepEqual(session.compile(distinct).emittedModules, distinctCold.emittedModules);
				const warm = session.compile(source);
				assert.equal(warm.accepted, false);
				assert.deepEqual(warm.diagnostics, cold.diagnostics);
				assert.deepEqual(warm.emittedModules, []);
			}
		}
		for (const [text, codes] of [
			['import { Count as Left, Count as Right }' + rest + entry, ['L4012']],
			['import { Count as Left, Count as Right }' + rest + 'fn left(value: Left) -> Left => value\nfn right(value: Right) -> Right => value\n' + entry, ['L4012']],
			['import { Count as Int }' + rest + entry, ['L1001']],
			['import { Count as Bool }' + rest + entry, ['L1001']],
			['import { Count as Some }' + rest + entry, ['L1002']],
			['import { Count }' + rest + 'enum Choice { Count }\n' + entry, ['L1004', 'L1005']],
			['pub type Count = Int\nenum Choice { Count }\n' + entry, ['L1004', 'L1005']],
		] as const) {
			const source = request(text);
			const stable = await compileWithLegacyKernel(source);
			const cold = compileWithProjectCompilerBoundary(module, source);
			assert.equal(stable.accepted, false, text);
			for (const code of codes) assert.ok(stable.diagnostics.some(d => d.code === code), JSON.stringify(stable.diagnostics));
			assert.equal(cold.accepted, false, text);
			assert.deepEqual(cold.diagnostics.map(d => d.code), codes, JSON.stringify(cold.diagnostics));
			assert.deepEqual(cold.emittedModules, []);
			for (const session of [v1, v2]) {
				assert.equal(session.compile(valid).accepted, true);
				const warm = session.compile(source);
				assert.equal(warm.accepted, false);
				assert.deepEqual(warm.diagnostics, cold.diagnostics);
				assert.deepEqual(warm.emittedModules, []);
			}
		}
	});
});

test('wrapped imported signatures bind nested parameter and result types to the provider', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const model = [
			'pub record Token { value: Int }',
			'pub fn wrap() -> Result<Token, String> => Ok(Token { value: 42 })',
			'pub fn inspect(input: Result<Token, String>) -> Int => 42',
			'pub fn nested() -> Result<List<Token>, String> => Ok([Token { value: 42 }])',
			'',
		].join('\n');
		for (const name of ['Token', 'Local']) {
			const binding = name === 'Token' ? name : 'Token as Local';
			const text = [
				'import { ' + binding + ', wrap, inspect, nested } from "./model.virune"',
				'pub fn main() -> Int {',
				'let result: Result<' + name + ', String> = wrap()',
				'let items: Result<List<' + name + '>, String> = nested()',
				'return inspect(result)',
				'}', '',
			].join('\n');
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: 'src/model.virune', text: model },
			] };
			const stable = await compileWithLegacyKernel(project);
			const preview = await createSelfhostProjectKernel(module).compile(project);
			for (const result of [stable, preview]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				assert.equal((await executeKernelOutputWithNode(project, result)).returnValue, 42);
			}
			const mixed = { ...project, sources: [
				{ path: entryPath, text: text.replace(', inspect,', ',').replace('pub fn main', 'import { Token as Other, inspect } from "./other.virune"\npub fn main')
					.replace('return inspect(result)', 'let other: Other = Other { value: 1 }\nreturn inspect(result)') },
				project.sources[1]!,
				{ path: 'src/other.virune', text: model },
			] };
			const legacyError = await compileWithLegacyKernel(mixed);
			const previewError = await createSelfhostProjectKernel(module).compile(mixed);
			assert.equal(legacyError.diagnostics[0]?.code, 'L2043', JSON.stringify(legacyError.diagnostics));
			assert.equal(previewError.diagnostics[0]?.code, 'L2043', JSON.stringify(previewError.diagnostics));
			assert.doesNotMatch(previewError.diagnostics[0]!.message, /\$ProjectRecord\$/u);
			assert.deepEqual(previewError.emittedModules, []);
		}
	});
});

test('explicit same-name imports retain declaration fields across provider changes', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('explicit-record-field', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const main = 'import { Token } from "./model.virune"\npub fn main() -> Int {\nlet item = Token { value: 42 }\nreturn item.value\n}\n';
		for (const [index, target] of ['Int', 'String', 'Int', 'String', 'Int'].entries()) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: index < 2 ? main : main.replace('let item', 'let answer = 42\nlet item').replace('value: 42', 'value: answer') },
				{ path: 'src/model.virune', text: 'pub record Token { value: ' + target + ' }\n' },
				{ path: 'src/unrelated.virune', text: 'pub fn other() -> Bool => true\n' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.equal(stable.accepted, target === 'Int', JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
			if (stable.accepted) {
				const preview = projectCompilerResultToKernelOutput(fresh);
				assert.equal((await executeKernelOutputWithNode(project, preview)).returnValue, 42);
			} else {
				assert.equal(fresh.diagnostics[0]?.code, stable.diagnostics[0]?.code);
				// Both revisions check the provider and its consumer. Only the
				// unrelated module can be reused after the field changes.
				assert.equal(warm.stats.checkedModules, 2);
				assert.equal(warm.stats.reusedCheckedModules, 1);
				assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics);
				assert.deepEqual(warm.emittedModules, []);
			}
		}
	});
});

test('public scalar aliases in provider fields invalidate unchanged consumers when the target changes', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('provider-field-alias', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const main = 'import { Token } from "./model.virune"\npub fn main() -> Int {\nlet item = Token { value: 42 }\nreturn item.value\n}\n';
		for (const [index, scalar] of ['Int', 'String', 'Int', 'String', 'Int', 'Int', 'String', 'Int'].entries()) {
			const alias = (index < 5 ? 'pub type Count = ' : 'pub type Count = Base\npub type Base = ') + scalar + '\n';
			const record = 'pub record Token { value: Count }\n';
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: main },
				{ path: 'src/model.virune', text: index < 3 ? record + alias : alias + record },
				{ path: 'src/unrelated.virune', text: 'pub fn other() -> Bool => true\n' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.equal(stable.accepted, scalar === 'Int', JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
			if (stable.accepted) {
				const preview = projectCompilerResultToKernelOutput(fresh);
				assert.equal((await executeKernelOutputWithNode(project, preview)).returnValue, 42);
			} else {
				assert.equal(fresh.diagnostics[0]?.code, stable.diagnostics[0]?.code);
				assert.equal(warm.stats.reusedCheckedModules, 1);
				assert.deepEqual(warm.emittedModules, []);
			}
		}

		// A direct alias is supported; a wrapper around it still exceeds this boundary.
		// Deliberately valid Legacy declarations isolate the lowering diagnostic.
		for (const fields of [
			'value: Count', 'value: Count?', 'value: Option<Count>',
			'plain: Count\nvalue: Count?', 'plain: Count\nvalue: Option<Count>',
			'value: Count?\nplain: Count', 'value: Option<Count>\nplain: Count',
			'value: Count',
		]) {
			const project = { ...input, entryPath, sources: [{
				path: entryPath,
				text: 'pub type Count = Int\npub record Token {\n' + fields + '\n}\npub fn main() -> Int => 42\n',
			}] };
			const legacy = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.equal(legacy.accepted, true, JSON.stringify(legacy.diagnostics));
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.equal(fresh.accepted, fields === 'value: Count', fields);
			if (!fresh.accepted) {
				assert.deepEqual(fresh.diagnostics.map(item => item.code), ['SHP3310']);
				assert.deepEqual(warm.emittedModules, []);
			}
		}
	});
});

test('adjacent aliases and a return to an earlier provider use their own record fields', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const text = [
			'import { Packet as Left, Header as First } from "./a.virune"',
			'import { Packet as Right } from "./b.virune"',
			'import { Footer as Last } from "./a.virune"',
			'fn read(left: Left, first: First, right: Right, last: Last) -> Int {',
			'if right.enabled {',
			'return left.value + first.start + last.end',
			'}',
			'return 0',
			'}',
			'pub fn main() -> Int => read(Left { value: 30 }, First { start: 5 }, Right { enabled: true }, Last { end: 7 })',
			'',
		].join('\n');
		const project = { ...input, entryPath, sources: [
			{ path: 'src/a.virune', text: 'pub record Packet { value: Int }\npub record Header { start: Int }\npub record Footer { end: Int }\n' },
			{ path: 'src/b.virune', text: 'pub record Packet { enabled: Bool }\n' },
			{ path: entryPath, text },
		] };
		const stable = await compileWithLegacyKernel(project);
		const preview = await createSelfhostProjectKernel(module).compile(project);
		for (const result of [stable, preview]) {
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			assert.equal((await executeKernelOutputWithNode(project, result)).returnValue, 42);
		}
	});
});

test('aliased public record bindings check provider fields and nominal identities without stale reuse', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const a = 'src/a.virune';
		const b = 'src/b.virune';
		const provider = (field: 'Int' | 'String', value: string) =>
			`pub record Packet { value: ${field} }\npub fn create() -> Packet => Packet { value: ${value} }\n`;
		const source = [
			'import { Packet as Left, create } from "./a.virune"',
			'import { Packet as Right } from "./b.virune"',
			'fn read(packet: Left) -> Int => packet.value',
			'pub fn main() -> Int => read(create())',
			'',
		].join('\n');
		const request = (first = provider('Int', '42'), second = 'pub record Packet { value: Int }\n', text = source): ProjectInput => ({
			...input,
			entryPath,
			emit: { ...input.emit, sourceMap: false },
			sources: [
				{ path: a, text: first },
				{ path: b, text: second },
				{ path: 'src/independent.virune', text: 'pub fn unrelated() -> Int => 0\n' },
				{ path: entryPath, text },
			],
		});
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const openParse = () => createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined);
		const sessions = [
			createCheckedProjectSession(openParse(), exports.compileProjectCheckedV1),
			createCheckedProjectSession(openParse(), exports.compileProjectCheckedV2, { reuseLoweringParses: true }),
			createCheckedProjectSession(openParse(), exports.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true }),
		];
		const boundSource = 'import { Packet as Left, read } from "./a.virune"\npub fn main() -> Int => read(Left { value: 42 })\n';
		const readProvider = 'pub record Packet { value: Int }\npub fn read(value: Packet) -> Int => value.value\n';
		const validNamespace = request(readProvider, undefined, boundSource);
		const nestedBindings = request(readProvider, undefined, boundSource.replace('=> read(Left { value: 42 })', '{\n let mut total = 0\n for item in [42] {\n  let nested = match Some(item) { Some(n) => n, None => 0 }\n  total = nested\n }\n return read(Left { value: total })\n}'));
		const fieldName = request(
			readProvider.replace('value: Int', 'Left: Int').replace('value.value', 'value.Left') + 'fn Left() -> Int => 1\n',
			undefined,
			boundSource.replace('value: 42', 'Left: 42'),
		);
		const shadowFn = request(readProvider, undefined, boundSource.replace('pub fn main', 'fn Left() -> Int => 1\npub fn main'));
		const shadowParam = request(readProvider, undefined, boundSource.replace('pub fn main', 'fn use(Left: Int) -> Int => Left\npub fn main').replace('value: 42', 'value: use(42)'));
		const shadowLet = request(readProvider, undefined, boundSource.replace('=> read(Left { value: 42 })', '{\n let Left = 42\n return read(Left { value: Left })\n}'));
		const shadowFor = request(readProvider, undefined, boundSource.replace('=> read(Left { value: 42 })', '{\n for Left in [1] {\n  let nested = 1\n }\n return read(Left { value: 42 })\n}'));
		const patternProvider = readProvider + 'pub fn create() -> Packet => Packet { value: 42 }\n';
		const patternSource = 'import { Packet as item, read, create } from "./a.virune"\nfn relay(packet: item) -> Int => read(packet)\npub fn main() -> Int => relay(create())\n';
		const lowercaseControl = request(patternProvider, undefined, patternSource);
		const shadowPattern = request(patternProvider, undefined, patternSource.replace('=> relay(create())', '=> match Some(42) { Some(item) => item, None => 0 }'));
		const shadowLambda = request(readProvider, undefined, boundSource.replace('=> read(Left { value: 42 })', '{\n let local = fn(Left: Int) => Left\n return read(Left { value: 42 })\n}'));
		const shadowImported = request(readProvider, undefined, boundSource.replace('Left, read', 'Left, read as Left').replace('=> read(', '=> Left('));
		const initial = request();
		const changed = request(provider('String', '"changed"'));
		const distinct = request(undefined, undefined, source.replace('read(create())', 'read(Right { value: 42 })'));
		const twiceInOneImport = request(undefined, undefined, source.replace('Packet as Left, create', 'Packet as Left, Packet as Other, create'));
		const privateRecord = request(provider('Int', '42').replace('pub record', 'record'));
		for (const [fixture, accepted, code] of [
			[initial, true, ''],
			[changed, false, 'L2043'],
			[initial, true, ''],
			[distinct, false, 'L2043'],
			[twiceInOneImport, false, 'L4012'],
			[privateRecord, false, 'L4004'],
			[initial, true, ''],
			[nestedBindings, true, ''],
			[fieldName, true, ''],
			[validNamespace, true, ''],
			[shadowFn, false, 'L1005'],
			[validNamespace, true, ''],
			[shadowParam, false, 'L1006'],
			[validNamespace, true, ''],
			[shadowLet, false, 'L1007'],
			[shadowFor, false, 'L1008'],
			[lowercaseControl, true, ''],
			[shadowPattern, false, 'L1011'],
			[shadowLambda, false, 'L1012'],
			[shadowImported, false, 'L1005'],
			[request(provider('Int', '43')), true, ''],
		] as const) {
			const stable = await compileWithLegacyKernel(fixture);
			const cold = compileWithProjectCompilerBoundary(module, fixture);
			assert.equal(stable.accepted, accepted, JSON.stringify(stable.diagnostics));
			assert.equal(cold.accepted, accepted, JSON.stringify(cold.diagnostics));
			if (accepted) {
				const stableRun = await executeKernelOutputWithNode(fixture, stable);
				const nativeRun = await executeKernelOutputWithNode(fixture, projectCompilerResultToKernelOutput(cold));
				assert.equal(nativeRun.returnValue, stableRun.returnValue);
				assert.equal(nativeRun.panic, null);
			} else {
				assert.ok(stable.diagnostics.some(d => d.code === code), JSON.stringify(stable.diagnostics));
				assert.ok(cold.diagnostics.some(d => d.code === code), JSON.stringify(cold.diagnostics));
				assert.deepEqual(cold.emittedModules, []);
			}
			for (const session of sessions) {
				const warm = session.compile(fixture);
				assert.equal(warm.accepted, cold.accepted);
				assert.deepEqual(warm.diagnostics, cold.diagnostics);
				assert.deepEqual(warm.emittedModules, cold.emittedModules);
				if (fixture === changed) assert.equal(warm.stats.reusedCheckedModules, 2);
			}
		}
	});
});

test('private aliases of optional primitives retain their type in fresh and checked project builds', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV1,
		);
		const source = request(`type Maybe = Int?
fn get() -> Maybe {
	let result: Maybe = Some(42)
	return result
}
pub fn main() -> Int => match get() { Some(value) => value, None => 0 }
`);
		const stable = await compileWithLegacyKernel(source);
		assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
		assert.equal((await executeKernelOutputWithNode(source, stable)).returnValue, 42);
		const preview = await kernel.compile(source);
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		assert.equal((await executeKernelOutputWithNode(source, preview)).returnValue, 42);
		const first = session.compile(source);
		const warm = session.compile(source);
		assert.equal(first.accepted, true, JSON.stringify(first.diagnostics));
		assert.deepEqual(warm.emittedModules, first.emittedModules);
		assert.equal(warm.stats.reusedCheckedModules, 1);

		for (const [text, code] of [
			[source.sources[0]!.text.replace('Some(42)', 'Some("wrong")'), 'L2043'],
			[source.sources[0]!.text.replace('type Maybe = Int?', 'type Maybe = Maybe?'), 'SHP3310'],
			[source.sources[0]!.text.replace('type Maybe = Int?', 'type Maybe = Base\ntype Base = Int?'), 'SHP3310'],
			[source.sources[0]!.text.replace('type Maybe = Int?', 'pub type Maybe = Int?'), 'SHP3310'],
		] as const) {
			const invalid = request(text);
			for (const result of [await kernel.compile(invalid), session.compile(invalid)]) {
				assert.equal(result.accepted, false, text);
				assert.ok(result.diagnostics.some(diagnostic => diagnostic.code === code), JSON.stringify(result.diagnostics));
				assert.deepEqual(result.emittedModules, []);
			}
		}
	});
});

test('an explicit Option alias has the same preview lowering as its optional shorthand', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const kernel = createSelfhostProjectKernel(module);
		const body = 'fn get() -> Maybe => Some(42)\npub fn main() -> Int => match get() { Some(value) => value, None => 0 }\n';
		const shorthand = await kernel.compile(request('type Maybe = Int?\n' + body));
		assert.equal(shorthand.accepted, true, JSON.stringify(shorthand.diagnostics));
		for (const target of ['Option<Int>', 'Option<\nInt>']) {
			const explicit = request(`type Maybe = ${target}\n` + body);
			for (const result of [await compileWithLegacyKernel(explicit), await kernel.compile(explicit)]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				assert.equal((await executeKernelOutputWithNode(explicit, result)).returnValue, 42);
			}
		}
		for (const [target, code] of [
			['Option<Int,>', 'L0002'],
			['Option<Int, String>', 'L2041'],
			['Option<Option<Int>>', 'SHP3310'],
			['Option<Maybe>', 'SHP3310'],
		] as const) {
			const result = await kernel.compile(request(`type Maybe = ${target}\npub fn main() -> Int => 42\n`));
			assert.equal(result.accepted, false, target);
			assert.ok(result.diagnostics.some(diagnostic => diagnostic.code === code), JSON.stringify(result.diagnostics));
			assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('private List aliases with primitive elements lower like direct List types', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV1,
		);
		const body = 'fn values() -> Items => [42]\npub fn main() -> Int => List.length(values())\n';
		for (const target of ['List<Int>', 'List<\nInt>']) {
			const source = request(`type Items = ${target}\n` + body);
			const stable = await compileWithLegacyKernel(source);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			assert.equal((await executeKernelOutputWithNode(source, stable)).returnValue, 1);
			const preview = await kernel.compile(source);
			assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
			assert.equal((await executeKernelOutputWithNode(source, preview)).returnValue, 1);
			if (target === 'List<Int>') {
				const direct = request(body.replace('Items', target));
				const withoutAlias = await kernel.compile(direct);
				assert.equal(withoutAlias.accepted, true, JSON.stringify(withoutAlias.diagnostics));
				assert.equal((await executeKernelOutputWithNode(direct, withoutAlias)).returnValue, 1);
				const cold = session.compile(source);
				const warm = session.compile(source);
				assert.equal(cold.accepted, true, JSON.stringify(cold.diagnostics));
				assert.deepEqual(warm.emittedModules, cold.emittedModules);
				assert.equal(warm.stats.reusedCheckedModules, 1);
			}
		}
		for (const [text, code] of [
			['type Items = List<Int>\n' + body.replace('[42]', '["wrong"]'), 'L2043'],
			['type Element = Int\ntype Items = List<Element>\n' + body, 'SHP3310'],
			['type Items = List<Int, String>\n' + body, 'L2041'],
			['type Items = List<List<Int>>\n' + body, 'SHP3310'],
			['pub type Items = List<Int>\n' + body, 'SHP3310'],
			['type Items = List<Int>\npub fn values() -> Items => [42]\n', 'SHP3310'],
		] as const) {
			const invalid = request(text);
			for (const result of [await kernel.compile(invalid), session.compile(invalid)]) {
				assert.equal(result.accepted, false, text);
				assert.ok(result.diagnostics.some(diagnostic => diagnostic.code === code), JSON.stringify(result.diagnostics));
				assert.deepEqual(result.emittedModules, []);
			}
		}
	});
});

test('List calls infer their element and result types and use the collection runtime', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [type, expression, expected] of [
			['Int?', 'List.first([1, 2])', { $tag: 'Some', $values: [1] }],
			['Int?', 'List.last(List.drop([1, 2], 2))', { $tag: 'None', $values: [] }],
			['List<Int>', 'List.prepend(List.reverse([1, 2]), 0)', [0, 2, 1]],
			['List<Int>', 'List.take(List.append([1, 2], 3), 2)', [1, 2]],
			['List<Int>', 'List.drop([1, 2, 3], 1)', [2, 3]],
			['List<Int>', 'List.reverse(List.concat([1, 2], [3]))', [3, 2, 1]],
			['List<(Int, String)>', 'List.zip([1, 2, 3], ["a", "b"])', [[1, 'a'], [2, 'b']]],
			['List<(Int, String)>', 'List.enumerate(["a", "b"])', [[0, 'a'], [1, 'b']]],
			['List<Int>?', 'List.first([[4], [5, 6]])', { $tag: 'Some', $values: [[4]] }],
			['Bool', 'List.length([]) == 0 && List.isEmpty([]) && List.isNotEmpty([2])', true],
			['String', 'String.join(List.filter(List.map([" a ", "  ", "🌱"], String.trim), String.isNotEmpty), ",")', 'a,🌱'],
			['List<String>', 'List.flatMap(["ab", "🌱"], String.codePoints)', ['a', 'b', '🌱']],
			['List<String>', 'List.uniqueBy(["x", "X", "Y"], String.toLowerCase)', ['x', 'Y']],
		] as const) {
			const text = `pub fn main() -> ${type} => ${expression}\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const project = await compiler.compile(request);
			assert.equal(stable.accepted, true, text);
			assert.deepEqual(project.emittedModules, stable.emittedModules, text);
			for (const actual of [project, await compileWithSelfhostMvp(module, request)]) {
				assert.deepEqual(actual.diagnostics, [], text);
				assert.equal(actual.accepted, true, text);
				const runtime = await executeKernelOutputWithNode(request, actual);
				assert.equal(runtime.panic, null, text);
				assert.deepEqual(runtime.returnValue, expected, text);
			}
		}
	});
});

test('List callbacks preserve the input, accumulator and mapped result types', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const functions = [
			'fn positive(value: Int) -> Bool => value > 0',
			'fn double(value: Int) -> Int => value * 2',
			'fn show(value: Int) -> String => Debug.format(value)',
			'fn expand(value: Int) -> List<Int> => [value, value]',
			'fn add(total: Int, value: Int) -> Int => total + value',
			'fn wide(value: Int?) -> Bool => true',
			'fn step(total: String, value: Int) -> String => total + "!"',
		].join('\n');
		for (const [type, expression, expected] of [
			['List<String>', 'List.map([2, 3], show)', ['2', '3']],
			['List<Int>', 'List.flatMap([1, 2], expand)', [1, 1, 2, 2]],
			['List<Int>', 'List.filter([0, 1, 2], positive)', [1, 2]],
			['Int?', 'List.find([0, 1, 2], positive)', { $tag: 'Some', $values: [1] }],
			['Bool', 'List.any([0, 1], positive) && !List.all([0, 1], positive)', true],
			['Int', 'List.fold([1, 2, 3], 1, add)', 7],
			['String', 'List.fold([1, 2, 3], "go", step)', 'go!!!'],
			['Bool', 'List.all([1, 2], wide)', true],
			['List<Int>', 'List.unique([2, 1, 2, 1])', [2, 1]],
			['List<Int>', 'List.uniqueBy([2, 1, 2, 1], double)', [2, 1]],
		] as const) {
			const text = `${functions}\npub fn main() -> ${type} => ${expression}\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const actual = await compiler.compile(request);
			assert.equal(stable.accepted, true, text);
			assert.deepEqual(actual.diagnostics, [], text);
			const runtime = await executeKernelOutputWithNode(request, actual);
			assert.deepEqual(runtime, await executeKernelOutputWithNode(request, stable), text);
			assert.deepEqual(runtime.returnValue, expected, text);
		}
	});
});

test('List element arguments preserve contextual generic record specialization', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const member of ['append', 'prepend']) {
			for (const [constructor, valid] of [
				['Box { value: 2 }', true],
				['Box<Int> { value: 2 }', true],
				['if true then Box { value: 2 } else Box<Int> { value: 3 }', true],
				['if true then Box { value: 2 } else Box { value: 3 }', true],
				['if true then Box { value: 2 } else Other { value: 3 }', false],
				['Box { value: "wrong" }', false],
				['Other { value: 2 }', false],
			] as const) {
				const text = 'pub record Box<T> { value: T }\npub record Other { value: Int }\n'
					+ 'fn f(xs: List<Box<Int>>) -> List<Box<Int>> => List.' + member + '(xs, ' + constructor + ')\n'
					+ 'pub fn main() -> Int => List.length(f([Box<Int> { value: 1 }]))\n';
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(request);
				const actual = await compiler.compile(request);
				assert.equal(stable.accepted, valid, text);
				assert.equal(actual.accepted, valid, text);
				if (valid) {
					assert.equal((await executeKernelOutputWithNode(request, actual)).returnValue, 2);
				} else assert.deepEqual(actual.emittedModules, []);
			}
		}
	});
});

test('List calls check the receiver and each dependent argument before publishing HIR', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const functions = [
			'// 🌱',
			'fn twice(value: Int) -> Int => value * 2',
			'fn width(value: String) -> Int => String.length(value)',
			'fn floating(value: Int) -> Float => 1.0',
		].join('\r\n');
		for (const [type, expression, code] of [
			['List<Int>', 'List.concat([1], [])', 'L2043'],
			['Int?', 'List.get(true, 0)', 'L2043'],
			['Int?', 'List.last([1], [2])', 'L2013'],
			['List<Int>', 'List.prepend([1], false)', 'L2043'],
			['List<Int>', 'List.drop([1], "1")', 'L2043'],
			['List<Int>', 'List.take([1])', 'L2013'],
			['List<Int>', 'List.map([1], width)', 'L2043'],
			['List<Int>', 'List.filter([1], twice)', 'L2043'],
			['Bool', 'List.any([1], width)', 'L2043'],
			['Int', 'List.fold([1], 0, twice)', 'L2043'],
			['List<Float>', 'List.unique([1.0])', 'L2111'],
			['List<Int>', 'List.uniqueBy([1], floating)', 'L2111'],
			['List<List<Float>>', 'List.unique([[1.5]])', 'L2111'],
			['List<Int>', 'List.filter([1], String.isNotEmpty)', 'L2043'],
			['List<Bool>', 'List.map(["a"], String.endsWith)', 'L2043'],
			['List<(Int, Int)>', 'List.zip([1], false)', 'L2043'],
			['List<Int>', 'List.flatMap([1], twice)', 'L2043'],
			['List<Int>', 'List.map([1], missing)', 'L1010'],
		] as const) {
			const text = `${functions}\r\npub fn main() -> ${type} => ${expression}\r\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const actual = await compiler.compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), [code], text);
			assert.deepEqual(actual.diagnostics, stable.diagnostics, text);
			assert.equal(actual.accepted, false, text);
			assert.deepEqual(actual.emittedModules, [], text);
		}
	});
});

test('List mapping checks an imported callback under its local binding', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const text = 'import { inc as grow } from "./helper.virune"\npub fn main() -> List<Int> => List.map([1, 2], grow)\n';
		for (const [helper, valid] of [
			['pub fn inc(x: Int) -> Int => x + 1\n', true],
			['pub fn inc(x: String) -> Int => 1\n', false],
		] as const) {
			const request = { ...input, entryPath, sources: [{ path: 'src/helper.virune', text: helper }, { path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const actual = await compiler.compile(request);
			assert.equal(stable.accepted, valid);
			assert.equal(actual.accepted, valid);
			assert.deepEqual(actual.diagnostics, stable.diagnostics);
			if (valid) {
				assert.deepEqual(actual.emittedModules, stable.emittedModules);
				assert.deepEqual((await executeKernelOutputWithNode(request, actual)).returnValue, [2, 3]);
			} else {
				assert.deepEqual(actual.diagnostics.map(d => d.code), ['L2043']);
				assert.deepEqual(actual.emittedModules, []);
			}
		}
	});
});

test('collection calls infer operands and preserve the original maps and sets', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const project = { ...input, entryPath, sources: [{ path: entryPath, text: `
pub fn main() -> Int {
	let initial = Map.empty<String, Int>()
	let first = Map.set(initial, "a", 1)
	let merged = Map.merge(first, Map.set(initial, "a", 34))
	let removed = Map.remove(merged, "a")
	let values = Set.from([1, 2, 2])
	let added = Set.add(Set.empty<Int>(), 3)
	let both = Set.union(values, added)
	let common = Set.intersection(values, both)
	let other = Set.difference(both, values)
	if Map.has(initial, "a") || Map.has(removed, "a") || Set.has(values, 3) {
		return 0
	}
	let found = match Map.get(merged, "a") { Some(n) => n, None => 0 }
	let count = Map.size(first) + List.length(Map.keys(first)) + List.length(Map.values(first)) + List.length(Map.entries(first))
	return found + count + Set.size(common) + List.length(Set.toList(other)) + Set.size(Set.remove(values, 1))
}
` }] };
		for (const result of [await compileWithLegacyKernel(project), await kernel.compile(project)]) {
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			const runtime = await executeKernelOutputWithNode(project, result);
			assert.equal(runtime.panic, null);
			assert.equal(runtime.returnValue, 42);
		}
	});
});

test('Validation applications preserve Result identity and collect errors in order', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const project = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const valid = project(`fn inc(n: Int) -> Int => n + 1
fn twice(n: Int) -> Validation<Int, String> => Validation.valid(n * 2)

fn combine() -> Result<List<Int>, List<String>> {
	let initial = Validation.valid<Int, String>(20)
	let mapped = Validation.map<Int, String, Int>(initial, inc)
	let changed = Validation.andThen<Int, String, Int>(mapped, twice)
	return Validation.collect<Int, String>([initial, changed])
}

fn failures() -> Validation<List<Int>, String> {
	return Validation.collect<Int, String>([
		Validation.invalid<Int, String>("first"),
		Validation.valid<Int, String>(42),
		Validation.invalid<Int, String>("last"),
	])
}

pub fn main() -> Bool {
	let items = match combine() { Ok(values) => values, Err(_) => [0] }
	let errors = match failures() { Ok(_) => ["ok"], Err(values) => values }
	let value = match List.get(items, 1) { Some(n) => n, None => 0 }
	return value == 42 && String.join(errors, ",") == "first,last"
}
`);
		for (const result of [await compileWithLegacyKernel(valid), await kernel.compile(valid)]) {
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			const runtime = await executeKernelOutputWithNode(valid, result);
			assert.equal(runtime.panic, null);
			assert.equal(runtime.returnValue, true);
		}
		for (const expression of [
			'Validation.valid<Int, String>("bad")',
			'Validation.invalid<Int, String>(1)',
			'Validation.valid<Int>(1)',
			'Validation.valid<Int, String>()',
			'Validation.invalid(1)',
			'Validation.collect([Validation.valid<Int, String>(42)])',
		]) {
			const source = project(`fn f() -> Validation<Int, String> {\n return ${expression}\n}\n`);
			const stable = await compileWithLegacyKernel(source);
			const actual = await kernel.compile(source);
			assert.equal(stable.accepted, false, expression);
			assert.equal(actual.accepted, false, expression);
			assert.deepEqual(actual.diagnostics, stable.diagnostics, expression);
			assert.deepEqual(actual.emittedModules, []);
		}
		const empty = project('fn f() -> Validation<List<Int>, String> => Validation.collect<Int, String>([])\n');
		for (const result of [await compileWithLegacyKernel(empty), await kernel.compile(empty)]) {
			assert.equal(result.accepted, false);
			assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('standalone Validation checks public prefixes at declaration offsets', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const prefix of ['', 'internal ', 'pub ', 'pub\t']) {
			const text = '// 😀 pub record Box\r\n' + prefix + 'record Box { value: Int }\r\n'
				+ 'pub fn main() -> Validation<Box,String> => Validation.invalid("bad")\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const standalone = await compileWithSelfhostMvp(module, request);
			const project = projectCompilerResultToKernelOutput(compileWithProjectCompilerBoundary(module, request));
			assert.equal(legacy.accepted, prefix.startsWith('pub'), text);
			for (const result of [standalone, project]) {
				assert.equal(result.accepted, legacy.accepted, text);
				assert.deepEqual(result.diagnostics, legacy.diagnostics, text);
				if (!legacy.accepted) assert.deepEqual(result.emittedModules, []);
			}
		}
	});
});

test('Validation type applications reject malformed arity and prove nominal scope through edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const providerPath = 'src/helper.virune';
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const valid = 'pub fn main() -> Validation<Int,String> => Validation.valid<Int,String>(1)';
		const imported = 'import { Box as Wrapped } from "./helper.virune"\nfn probe() -> Validation<Wrapped<Int,String>,String> => Validation.invalid("bad")\npub fn main() -> Bool => match probe() { Ok(_) => false, Err(_) => true }';
		const cases = [
			{ text: valid, accepted: true },
			{ text: 'pub fn main() -> Validation<Int> => Validation.valid<Int,String>(1)', accepted: false, code: 'L2041' },
			{ text: 'pub fn main() -> Validation => Validation.valid<Int,String>(1)', accepted: false, code: 'L2041' },
			{ text: 'pub fn main() -> Validation<Int,String,Bool> => Validation.valid<Int,String>(1)', accepted: false, code: 'L2041' },
			{ text: '// 🚀\npub fn main() -> Validation<Int>? => Validation.valid<Int,String>(1)', accepted: false, code: 'L2041' },
			{ text: 'pub fn main() -> List<Validation<Int>> => [Validation.valid<Int,String>(1)]', accepted: false, code: 'L2041' },
			{ text: 'pub fn main() -> Int {\n let v: Validation<Int> = Validation.valid<Int,String>(1)\n return 1\n}', accepted: false, code: 'L2041' },
			{ text: 'pub fn main() -> Validation<Missing,String> => Validation.invalid("bad")', accepted: false, code: 'L2040' },
			{ text: 'pub fn main() -> Result<Missing,List<String>> => Validation.invalid("bad")', accepted: false, code: 'L2040' },
			{ text: 'pub fn main() -> Validation<List<Missing>,String> => Validation.invalid("bad")', accepted: false, code: 'L2040' },
			{ text: 'record Known { value: Int }\npub fn main() -> Validation<Known,String> => Validation.invalid("bad")', accepted: false, code: 'L4010' },
			{ text: 'pub record Known { value: Int }\npub fn main() -> Validation<Known,String> => Validation.invalid("bad")', accepted: true },
			{ text: 'pub enum Known { A, B }\npub fn main() -> Validation<Known,String> => Validation.invalid("bad")', accepted: true },
			{ text: 'pub record Box<T> { value: T }\npub fn main() -> Validation<Box<Int>,String> => Validation.invalid("bad")', accepted: true },
			{ text: 'pub record Box<T> { value: T }\npub fn main() -> Validation<Box<Int,String>,String> => Validation.invalid("bad")', accepted: false, code: 'L2041' },
			{ text: 'pub record Box<T,U> { first: T\n second: U }\npub fn main() -> Validation<Box<Int,String>,String> => Validation.invalid("bad")', accepted: true },
			{ text: 'record Known { value: Int }\nfn helper() -> Validation<Known,String> => Validation.invalid("bad")\npub fn main() -> Bool => match helper() { Ok(_) => false, Err(_) => true }', accepted: true },
			{ text: imported, accepted: false, code: 'L2041', provider: 'pub record Box<T> { value: T }\n' },
			{ text: valid, accepted: true },
		] as const;
		for (const item of cases) {
			const source = { ...input, entryPath, sources: [
				{ path: entryPath, text: item.text + '\n' },
				...('provider' in item ? [{ path: providerPath, text: item.provider }] : []),
			] };
			const stable = await compileWithLegacyKernel(source);
			const fresh = compileWithProjectCompilerBoundary(module, source);
			assert.equal(stable.accepted, item.accepted, item.text);
			assert.equal(fresh.accepted, item.accepted, item.text);
			if ('code' in item) {
				assert.deepEqual(fresh.emittedModules, [], item.text);
				const expected = stable.diagnostics.find(d => d.code === item.code);
				assert.ok(expected, item.text);
				assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics.find(d => d.code === item.code), expected, item.text);
			}
			for (let repeat = 0; repeat < 2; repeat++) {
				const warm = session.compile(source);
				assert.equal(warm.accepted, fresh.accepted, item.text);
				assert.deepEqual(warm.diagnostics, fresh.diagnostics, item.text);
				assert.deepEqual(warm.emittedModules, fresh.emittedModules, item.text);
			}
			if (!('provider' in item)) {
				const standalone = await compileWithSelfhostMvp(module, source);
				assert.equal(standalone.accepted, item.accepted, item.text);
				if ('code' in item) {
					assert.deepEqual(standalone.emittedModules, []);
					assert.equal(standalone.diagnostics.find(d => d.code === item.code)?.message, stable.diagnostics.find(d => d.code === item.code)?.message, item.text);
				} else {
					const expected = await executeKernelOutputWithNode(source, stable);
					for (const candidate of [projectCompilerResultToKernelOutput(fresh), standalone]) {
						const runtime = await executeKernelOutputWithNode(source, candidate);
						assert.equal(runtime.panic, null, item.text);
						assert.deepEqual(runtime.returnValue, expected.returnValue, item.text);
					}
				}
			}
		}
		// Scalar alias resolution is already supported on the project path.
		const alias = { ...input, entryPath, sources: [{ path: entryPath, text:
			'type Count = Int\nfn helper() -> Validation<Count,String> => Validation.valid<Count,String>(1)\npub fn main() -> Bool => match helper() { Ok(_) => true, Err(_) => false }\n',
		}] };
		for (const result of [await compileWithLegacyKernel(alias), await createSelfhostProjectKernel(module).compile(alias)]) {
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			assert.equal((await executeKernelOutputWithNode(alias, result)).returnValue, true);
		}
	});
});

test('explicit Validation payloads use directional assignment without weakening invariant Result', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const project = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text: text + '\n' }] });
		const good = [
			'pub fn main() -> Validation<Int?,String> => Validation.valid<Int?,String>(1)',
			'pub fn main() -> Validation<Int,String?> => Validation.invalid<Int,String?>("bad")',
			'pub fn main() -> Validation<Option<Int>,String> => Validation.valid<Int?,String>(1)',
			'pub fn main() -> Validation<Option<Int?>,String> => Validation.valid<Option<Option<Int>>,String>(1)',
			'pub fn main() -> Result<Option<Int>,List<String>> => Validation.valid<Int?,String>(Some(1))',
			'pub fn main() -> Validation<Int,String> => Validation.valid<Int,String>(Bytes.length(Bytes.fromUtf8(Url.encodeComponent("a"))))',
			'pub fn main() -> String => "Validation"',
			'// Validation\npub fn main() -> Int => 42',
		];
		for (const text of good) {
			const source = project(text);
			const stable = await compileWithLegacyKernel(source);
			assert.equal(stable.accepted, true, text);
			const expected = await executeKernelOutputWithNode(source, stable);
			for (const result of [await createSelfhostProjectKernel(module).compile(source), await compileWithSelfhostMvp(module, source)]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				const runtime = await executeKernelOutputWithNode(source, result);
				assert.equal(runtime.panic, null, text);
				assert.deepEqual(runtime.returnValue, expected.returnValue, text);
			}
		}
		for (const text of [
			'pub fn main() -> Validation<Int?,String> => Validation.valid(1)',
			'pub fn main() -> Validation<Int?,String> => Validation.valid<Int,String>(1)',
			'pub fn main() -> Validation<Int,String> => Validation.valid<Int?,String>(1)',
			'pub fn main() -> Validation<List<Int?>,String> => Validation.collect<Int?,String>([Validation.valid<Int,String>(1)])',
			'fn identity(n: Int) -> Int => n\npub fn main() -> Validation<Int,String> => Validation.map<Int?,String,Int>(Validation.valid<Int?,String>(1), identity)',
			'pub fn main() -> Validation<Int?,String> => Validation.valid<Int?,String>(None)',
		]) {
			const source = project(text);
			const stable = await compileWithLegacyKernel(source);
			const fresh = await createSelfhostProjectKernel(module).compile(source);
			const standalone = await compileWithSelfhostMvp(module, source);
			assert.equal(stable.accepted, false, text);
			for (const result of [fresh, standalone]) {
				assert.equal(result.accepted, false, text);
				assert.deepEqual(result.emittedModules, [], text);
			}
			if (!text.includes('identity') && !text.includes('(None)')) {
				assert.deepEqual(fresh.diagnostics, stable.diagnostics, text);
			}
		}
	});
});

test('Validation explicit type arguments resolve visible builtin and nominal applications', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const box = 'pub record Box<T> { value: T }\n';
		const project = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text: text + '\n' }] });
		const good = [
			'pub fn main() -> Validation<Bytes,String> => Validation.valid<Bytes,String>(Bytes.empty())',
			'pub fn main() -> Validation<Int,String> => Validation.map<Bytes,String,Int>(Validation.valid<Bytes,String>(Bytes.fromUtf8("abc")), Bytes.length)',
			'pub fn main() -> Validation<Option<Bytes?>,String> => Validation.valid<Option<Option<Bytes>>,String>(Bytes.empty())',
			'pub fn main() -> Validation<MutableBytes,String> => Validation.valid<MutableBytes,String>(MutableBytes.fromBytes(Bytes.empty()))',
			'pub fn main() -> Validation<ByteOrder,String> => Validation.valid<ByteOrder,String>(ByteOrder.BigEndian)',
			'pub fn main() -> Validation<List<Bytes>,String> => Validation.valid<List<Bytes>,String>([Bytes.empty()])',
			box + 'pub fn main() -> Validation<Box<Int>,String> => Validation.valid<Box<Int>,String>(Box<Int> { value: 1 })',
			box + 'pub fn main() -> Validation<Option<Box<Int>>,String> => Validation.valid<Box<Int>?,String>(Box<Int> { value: 1 })',
			box + 'pub fn main() -> Validation<Box<Int>,String> => Validation.invalid<Box<Int>,String>("bad")',
			...['Byte', 'Int8', 'UInt8', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Int64', 'UInt64', 'BytesError', 'IntegerRangeError', 'Duration'].map(
				type => 'pub fn main() -> Validation<' + type + ',String> => Validation.invalid<' + type + ',String>("bad")',
			),
		];
		for (const text of good) {
			const source = project(text);
			const legacy = await compileWithLegacyKernel(source);
			assert.equal(legacy.accepted, true, JSON.stringify(legacy.diagnostics));
			const expected = await executeKernelOutputWithNode(source, legacy);
			for (const result of [await createSelfhostProjectKernel(module).compile(source), await compileWithSelfhostMvp(module, source)]) {
				assert.equal(result.accepted, true, JSON.stringify({ text, diagnostics: result.diagnostics }));
				assert.deepEqual(result.diagnostics, legacy.diagnostics, text);
				const executed = await executeKernelOutputWithNode(source, result);
				assert.equal(executed.panic, null, text);
				assert.deepEqual(executed.returnValue, expected.returnValue, text);
			}
		}
		const bad = [
			{ text: 'record Box<T> { value: T }\npub fn main() -> Validation<Box<Int>,String> => Validation.invalid<Box<Int>,String>("bad")', code: 'L4010' },
			{ text: 'pub fn main() -> Validation<Int,String> => Validation.invalid<Missing,String>("bad")', code: 'L2040' },
			{ text: 'pub fn main() -> Validation<Int,String> => Validation.invalid<List<Missing>,String>("bad")', code: 'L2040' },
			{ text: box + 'pub fn main() -> Validation<Int,String> => Validation.invalid<Box<Int,String>,String>("bad")', code: 'L2041' },
			{ text: 'pub fn main() -> Validation<Int,String> => Validation.invalid<Bytes<Int>,String>("bad")', code: 'L2041' },
			{ text: box + box + 'pub fn main() -> Validation<Box<Int>,String> => Validation.invalid<Box<Int>,String>("bad")', code: 'L1001' },
			{ text: 'pub record Box<T> { value: Missing }\npub fn main() -> Validation<Box<Int>,String> => Validation.invalid<Box<Int>,String>("bad")', code: 'L2040' },
		];
		for (const item of bad) {
			const source = project(item.text);
			const legacy = await compileWithLegacyKernel(source);
			assert.equal(legacy.accepted, false, item.text);
			const expected = legacy.diagnostics.find(d => d.code === item.code);
			assert.ok(expected, item.text);
			for (const result of [await createSelfhostProjectKernel(module).compile(source), await compileWithSelfhostMvp(module, source)]) {
				assert.equal(result.accepted, false, item.text);
				assert.deepEqual(result.emittedModules, [], item.text);
				assert.equal(result.diagnostics.find(d => d.code === item.code)?.message, expected.message, item.text);
			}
		}
	});
});

test('Validation explicit imported type scope follows edits without rechecking unused declarations', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('validation-type-receipt', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const initial = 'pub record Box<T> {value:T}\npub record Unused<T> {v:T}\n';
		const unusedEdit = 'pub record Box<T> {value:T}\npub record Unused<T,U> {v:T\nother:U}\n';
		const usedEdit = 'pub record Box<T,U> {value:T\nother:U}\npub record Unused<T,U> {v:T\nother:U}\n';
		const explicit = (alias = 'Wrapped') => 'import { Box as ' + alias + ', Unused } from "./helper.virune"\npub fn main() -> Bool => match Validation.invalid<' + alias + '<Int>,String>("bad") { Ok(_) => false, Err(_) => true }\n';
		const ctor = 'import { Box as Wrapped, Unused } from "./helper.virune"\nfn probe() -> Validation<Wrapped<Int>,String> => Validation.valid<Wrapped<Int>,String>(Wrapped<Int> {value:1})\npub fn main() -> Bool => match probe() { Ok(_) => true, Err(_) => false }\n';
		const cases = [
			{ text: explicit(), helper: initial, accepted: true, counts: [2, 0] },
			{ text: explicit(), helper: initial, accepted: true, counts: [0, 2] },
			{ text: explicit(), helper: unusedEdit, accepted: true, counts: [1, 1] },
			{ text: explicit(), helper: usedEdit, accepted: false, code: 'L2041', counts: [2, 0] },
			{ text: explicit(), helper: unusedEdit, accepted: true, counts: [2, 0] },
			{ text: explicit(), helper: unusedEdit.replace('pub record Box', 'record Box'), accepted: false, code: 'L4004' },
			{ text: explicit(), helper: 'pub record Unused<T,U> {v:T\nother:U}\n', accepted: false, code: 'L4004' },
			{ text: explicit(), helper: unusedEdit, accepted: true },
			{ text: explicit('Renamed'), helper: unusedEdit, accepted: true, counts: [1, 1] },
			{ text: ctor, helper: unusedEdit, accepted: true, counts: [1, 1] },
			{ text: ctor, helper: unusedEdit.replace('value:T', 'value:String'), accepted: false, code: 'L2043', counts: [2, 0] },
			{ text: ctor, helper: unusedEdit, accepted: true, counts: [2, 0] },
		] as const;
		for (const item of cases) {
			const source = { ...input, entryPath, sources: [
				{ path: entryPath, text: item.text },
				{ path: 'src/helper.virune', text: item.helper },
			] };
			const legacy = await compileWithLegacyKernel(source);
			const fresh = compileWithProjectCompilerBoundary(module, source);
			const warm = session.compile(source);
			assert.equal(legacy.accepted, item.accepted, JSON.stringify(legacy.diagnostics));
			assert.equal(fresh.accepted, item.accepted, JSON.stringify(fresh.diagnostics));
			assert.equal(warm.accepted, fresh.accepted);
			assert.deepEqual(warm.diagnostics, fresh.diagnostics);
			assert.deepEqual(warm.emittedModules, fresh.emittedModules);
			if ('counts' in item) {
				assert.deepEqual([warm.stats.checkedModules, warm.stats.reusedCheckedModules], item.counts, item.helper);
			}
			if ('code' in item) {
				const expected = legacy.diagnostics.find(d => d.code === item.code);
				assert.ok(expected);
				assert.equal(fresh.diagnostics.find(d => d.code === item.code)?.message, expected.message);
				assert.deepEqual(fresh.emittedModules, []);
			} else {
				const output = await executeKernelOutputWithNode(source, legacy);
				const generated = await executeKernelOutputWithNode(source, projectCompilerResultToKernelOutput(warm));
				assert.equal(generated.panic, null);
				assert.deepEqual(generated.returnValue, output.returnValue);
			}
		}
	});
});

test('Validation resolves structural callable types and local annotation names before emitting', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const project = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text: text + '\n' }] });
		const body = (type: string, value: string, annotation = 'Validation<' + type + ',String>') =>
			`pub fn main() -> Bool {\n let v: ${annotation} = ${value}\n return match v { Ok(_) => false, Err(_) => true }\n}\n`;
		const good = [
			'fn id(n: Int) -> Int => n\npub fn main() -> Int {\n let v = Validation.valid<fn(Int)->Int,String>(id)\n return match v { Ok(f) => f(42), Err(_) => 0 }\n}',
			'fn id(n: Int) -> Int? => n\npub fn main() -> Int? {\n let v = Validation.valid<fn(Int)->Int?,String>(id)\n return match v { Ok(f) => f(42), Err(_) => None }\n}',
			'fn first(p: (Int,String)) -> Int => 42\npub fn main() -> Int {\n let v = Validation.valid<fn((Int,String))->Int,String>(first)\n return match v { Ok(f) => f((1,"x")), Err(_) => 0 }\n}',
			...['fn()->Int', 'fn(fn(Int)->Int,Int)->Int', 'Option<fn(Int)->Int>', 'List<fn(Int)->Int>', '(fn(Int)->Int,String)', 'Option<Option<fn(Int)->Int?>>', 'Map<Float,Int>'].map(type =>
				body(type, `Validation.invalid<${type},String>("bad")`)),
			'record Known { value: Int }\n' + body('Known', 'Validation.invalid("bad")'),
			'record Box<T> { value: T }\n' + body('Box<Int>', 'Validation.invalid("bad")'),
			'enum Known { A, B }\n' + body('Known', 'Validation.invalid("bad")'),
		];
		for (const text of good) {
			const source = project(text);
			const stable = await compileWithLegacyKernel(source);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			const expected = await executeKernelOutputWithNode(source, stable);
			for (const result of [await createSelfhostProjectKernel(module).compile(source), await compileWithSelfhostMvp(module, source)]) {
				assert.equal(result.accepted, true, JSON.stringify({ text, diagnostics: result.diagnostics }));
				assert.deepEqual(result.diagnostics, stable.diagnostics, text);
				assert.deepEqual(await executeKernelOutputWithNode(source, result), expected, text);
			}
		}
		const bad = [
			...['Missing', 'List<Missing>', 'fn(Missing)->Int', 'fn(Int)->Missing', 'Future<Int>'].map(type => ({
				text: '// 🚀\n' + body(type, 'Validation.invalid("bad")'), code: 'L2040', exact: true,
			})),
			...['Bytes<Int>', 'UInt8<Int>', 'ByteOrder<Int>'].map(type => ({
				text: body(type, 'Validation.invalid("bad")'), code: 'L2041', exact: true,
			})),
			{ text: body('Missing', 'Validation.invalid("bad")', 'Result<Missing,List<String>>'), code: 'L2040', exact: true },
			{ text: 'pub fn main() -> Validation<Map<Float,Int>,String> => Validation.valid<Map<Float,Int>,String>(Map.empty<Float,Int>())', code: 'L2109', exact: true },
			...['fn(Missing)->Int', 'fn(Int)->Missing', 'Future<Int>'].map(type => ({
				text: `pub fn main() -> Bool => match Validation.invalid<${type},String>("bad") { Ok(_) => false, Err(_) => true }`, code: 'L2040', exact: false,
			})),
		];
		for (const item of bad) {
			const source = project(item.text);
			const stable = await compileWithLegacyKernel(source);
			assert.equal(stable.accepted, false, item.text);
			const expected = stable.diagnostics.find(d => d.code === item.code);
			assert.ok(expected, item.text);
			for (const result of [await createSelfhostProjectKernel(module).compile(source), await compileWithSelfhostMvp(module, source)]) {
				assert.equal(result.accepted, false, item.text);
				assert.deepEqual(result.emittedModules, [], item.text);
				assert.equal(result.diagnostics.find(d => d.code === item.code)?.message, expected.message, item.text);
				if (item.exact) assert.deepEqual(result.diagnostics, stable.diagnostics, item.text);
			}
		}
	});
});

test('Validation callable applications fail closed on unsupported async and effect qualifiers without fusing type names', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const declarations = 'record IntusesConsole { value: Int }\nfn wrong(n: Int) -> IntusesConsole => IntusesConsole { value:n }\n';
		const main = 'pub fn main() -> Bool => match ';
		const match = ' { Ok(_) => false, Err(_) => true }\n';
		const cases = [
			{ text: declarations + main + 'Validation.invalid<Int,fn(Int)->Int uses Console>(wrong)' + match, stable: false },
			{ text: declarations + main + 'Validation.valid<Int,fn(Int)->Int uses Console>(1)' + match, stable: true },
			{ text: main + 'Validation.valid<Int,fn(Int)->Int uses *>(1)' + match, stable: true },
			{ text: main + 'Validation.valid<Int,async fn(Int)->Int>(1)' + match, stable: true },
		];
		for (const item of cases) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text: item.text }] };
			const stable = await compileWithLegacyKernel(request);
			assert.equal(stable.accepted, item.stable, JSON.stringify(stable.diagnostics));
			for (const result of [await createSelfhostProjectKernel(module).compile(request), await compileWithSelfhostMvp(module, request)]) {
				assert.equal(result.accepted, false, item.text);
				assert.deepEqual(result.emittedModules, []);
				assert.ok(result.diagnostics.some(d => d.code === 'L0002'), JSON.stringify(result.diagnostics));
			}
		}
		// A real name containing the same characters remains valid.
		const request = { ...input, entryPath, sources: [{ path: entryPath, text: declarations + main + 'Validation.invalid<Int,fn(Int)->IntusesConsole>(wrong)' + match }] };
		const expected = await compileWithLegacyKernel(request);
		for (const result of [await createSelfhostProjectKernel(module).compile(request), await compileWithSelfhostMvp(module, request)]) {
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			assert.deepEqual(await executeKernelOutputWithNode(request, result), await executeKernelOutputWithNode(request, expected));
		}
	});
});

test('Validation local annotations reuse linker-visible types and callable receipts track only used leaves', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const providerPath = 'src/helper.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('validation-callable-leaf-receipt', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const original = 'pub record Box<T> { value:T }\npub record Unused<T> { value:T }\n';
		const changedUnused = 'pub record Box<T> { value:T }\npub record Unused<T,U> { value:T\n other:U }\n';
		const changedUsed = 'pub record Box<T,U> { value:T\n other:U }\npub record Unused<T,U> { value:T\n other:U }\n';
		for (const spelling of ['fn(Wrapped<Int>)->Int', 'fn(Int)->Wrapped<Int>']) {
			const text = `import { Box as Wrapped, Unused } from "./helper.virune"\npub fn main() -> Bool => match Validation.invalid<${spelling},String>("bad") { Ok(_) => false, Err(_) => true }\n`;
			for (const [helper, accepted, counts] of [
				[original, true, [2, 0]], [original, true, [0, 2]], [changedUnused, true, [1, 1]],
				[changedUsed, false, [2, 0]], [changedUnused, true, [2, 0]],
			] as const) {
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }, { path: providerPath, text: helper }] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				const warm = session.compile(request);
				assert.equal(stable.accepted, accepted);
				assert.equal(fresh.accepted, accepted, JSON.stringify(fresh.diagnostics));
				assert.deepEqual(warm.diagnostics, fresh.diagnostics);
				assert.deepEqual(warm.emittedModules, fresh.emittedModules);
				assert.deepEqual([warm.stats.checkedModules, warm.stats.reusedCheckedModules], counts, spelling);
				if (accepted) assert.deepEqual(await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(warm)), await executeKernelOutputWithNode(request, stable));
				else {
					assert.deepEqual(warm.emittedModules, []);
					assert.equal(warm.diagnostics.find(d => d.code === 'L2041')?.message, stable.diagnostics.find(d => d.code === 'L2041')?.message);
				}
			}
		}
		const body = 'pub fn main() -> Bool {\n let v: Validation<N,String> = Validation.invalid("bad")\n return match v { Ok(_) => false, Err(_) => true }\n}\n';
		const cases = [
			{ text: 'import { Count as N } from "./helper.virune"\n' + body, providers: [{ path: providerPath, text: 'pub type Count = Int\n' }] },
			{ text: 'import type { Ticket as N } from "./helper.virune"\n' + body, providers: [{ path: providerPath, text: 'internal record Ticket { value:Int }\n' }] },
			{ text: 'import type { Ticket as N } from "./bridge.virune"\n' + body, providers: [{ path: providerPath, text: 'pub record Original { value:Int }\n' }, { path: 'src/bridge.virune', text: 'pub import type { Original as Ticket } from "./helper.virune"\n' }] },
		];
		for (const item of cases) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text: item.text }, ...item.providers] };
			const stable = await compileWithLegacyKernel(request);
			const result = await createSelfhostProjectKernel(module).compile(request);
			assert.equal(stable.accepted, true);
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			assert.deepEqual(await executeKernelOutputWithNode(request, result), await executeKernelOutputWithNode(request, stable));
		}
		for (const annotation of ['N,String', 'N,IndependentMissing']) {
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text: 'import type { Missing as N } from "./helper.virune"\n' + body.replace('N,String', annotation) },
				{ path: providerPath, text: 'pub record Known { value:Int }\n' },
			] };
			const stable = await compileWithLegacyKernel(request);
			const result = await createSelfhostProjectKernel(module).compile(request);
			assert.equal(stable.accepted, false);
			assert.equal(result.accepted, false);
			assert.deepEqual(result.emittedModules, []);
			// A missing binding is not a justification for suppressing the
			// independent type-use errors that Stable reports as well.
			assert.deepEqual(result.diagnostics, stable.diagnostics.filter(d => d.code === 'L4004' || d.code === 'L2040'));
		}
	});
});

test('Validation reserved bindings compose with Url and byte namespaces in either declaration and import order', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const providerPath = 'src/helper.virune';
		const reserved = [
			'fn Validation() -> Int => "wrong"',
			'fn Bytes() -> Bool => false',
			'fn Url() -> Int => 7',
		];
		const body = 'pub fn main() -> Validation<Int,String> => Validation.valid(1)\n';
		const local = (declarations: string[]) => ({ ...input, entryPath, sources: [{ path: entryPath, text: declarations.join('\n') + '\n' + body }] });
		const imported = (names: string[]) => ({ ...input, entryPath, sources: [
			{ path: entryPath, text: 'import { ' + names.join(', ') + ' } from "./helper.virune"\n' + body },
			{ path: providerPath, text: 'pub fn v() -> Int => 1\npub fn b() -> Bool => false\npub fn u() -> String => ""\n' },
		] });
		for (const source of [
			local(reserved), local([...reserved].reverse()),
			imported(['v as Validation', 'b as Bytes', 'u as Url']),
			imported(['u as Url', 'b as Bytes', 'v as Validation']),
		]) {
			const stable = await compileWithLegacyKernel(source);
			const fresh = await createSelfhostProjectKernel(module).compile(source);
			assert.equal(stable.accepted, false);
			assert.equal(fresh.accepted, false);
			assert.deepEqual(fresh.emittedModules, []);
			assert.deepEqual(fresh.diagnostics, stable.diagnostics);
			assert.equal(stable.diagnostics.filter(item => item.code === 'L1005').length, 3);
			if (source.sources.length === 1) {
				assert.ok(stable.diagnostics.some(item => item.code === 'L2043'));
				const standalone = await compileWithSelfhostMvp(module, source);
				assert.equal(standalone.accepted, false);
				assert.deepEqual(standalone.emittedModules, []);
				assert.deepEqual(standalone.diagnostics.map(d => [d.code,d.message]).sort(), stable.diagnostics.map(d => [d.code,d.message]).sort());
			}
		}
	});
});

test('byte buffers and fixed-width conversions retain runtime bindings and nominal types', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const project = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		for (const text of [
			`fn modify() -> Result<String, BytesError> {
	let encode = Bytes.toHex
	let original = Bytes.fromHex("0000")?
	let byte = Bytes.get(Bytes.fromUtf8("A"), 0)?
	let mutable = MutableBytes.fromBytes(original)
	discard MutableBytes.set(mutable, 0, byte)
	return Ok(encode(original) + encode(MutableBytes.toBytes(mutable)))
}

pub fn main() -> Bool {
	let text = match modify() { Ok(value) => value, Err(_) => "" }
	let high = match UInt8.fromInt(255) { Ok(n) => UInt8.toInt(n), Err(_) => 0 }
	let overflow = match Int8.fromInt(128) { Ok(_) => false, Err(_) => true }
	let invalid = match Bytes.fromHex("zz") { Ok(_) => false, Err(_) => true }
	return text == "00004100" && high == 255 && overflow && invalid
}
`,
			`fn check() -> Result<String, BytesError> {
	let original = Bytes.fromHex("01020304")?
	let value = Bytes.readInt32(original, 0, ByteOrder.BigEndian)?
	let reversed = Bytes.writeInt32(original, 0, value, ByteOrder.LittleEndian)?
	return Ok(Bytes.toHex(reversed))
}

pub fn main() -> Bool {
	return match check() { Ok(value) => value == "04030201", Err(_) => false }
}
`,
		]) {
			const source = project(text);
			for (const result of [await compileWithLegacyKernel(source), await kernel.compile(source)]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				const runtime = await executeKernelOutputWithNode(source, result);
				assert.equal(runtime.panic, null);
				assert.equal(runtime.returnValue, true);
			}
		}
		for (const text of [
			'fn f(b: Bytes) -> Int => MutableBytes.length(b)',
			'fn f(n: Int8) -> Int => UInt8.toInt(n)',
			'fn f(b: Bytes) -> Result<Byte, BytesError> => Bytes.get(b)',
			'fn f(n: Int) -> Result<Int64, IntegerRangeError> => Int64.fromBigInt(n)',
			'fn f(b: Bytes) -> Result<Int32, BytesError> => Bytes.readInt32(b, 0, "BigEndian")',
			'pub fn main() -> Int => Bytes.length<List<Int>>(Bytes.empty())',
			'// 🚀\npub fn main() -> Bytes => Bytes.fromUtf8("雪", "x")',
		]) {
			const source = project(text + '\n');
			const stable = await compileWithLegacyKernel(source);
			const actual = await kernel.compile(source);
			assert.equal(stable.accepted, false, text);
			assert.equal(actual.accepted, false, text);
			assert.deepEqual(actual.diagnostics, stable.diagnostics, text);
			assert.deepEqual(actual.emittedModules, []);
		}
	});
});

test('byte namespaces preserve predeclared identity across declarations, imports and recovery', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const providerPath = 'src/helper.virune';
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const valid = 'pub fn main() -> Int => Bytes.length(Bytes.empty())';
		const cases = [
			{ text: valid, accepted: true },
			{ text: 'fn Bytes() -> Bool => false\n' + valid, accepted: false },
			{ text: 'fn MutableBytes() -> Bool => false\npub fn main() -> Int => MutableBytes.length(MutableBytes.fromBytes(Bytes.empty()))', accepted: false },
			{ text: 'fn ByteOrder() -> Int => 1\npub fn main() -> Bool => ByteOrder.BigEndian != ByteOrder.LittleEndian', accepted: false },
			{ text: 'fn UInt8() -> Bool => false\npub fn main() -> Bool => match UInt8.fromInt(1) { Ok(_) => true, Err(_) => false }', accepted: false },
			{ text: '// 🚀\nfn Bytes() -> Int => "wrong"\npub fn main() -> Int => Bytes.length(1)', accepted: false },
			{ text: 'fn Bytes() -> Int => 7\npub fn main() -> Int => Bytes()', accepted: false },
			{ text: 'import { make as ByteOrder } from "./helper.virune"\npub fn main() -> ByteOrder => ByteOrder.BigEndian', accepted: false },
			{ text: 'import { make as UInt64 } from "./helper.virune"\npub fn main() -> Int => Bytes.length(Bytes.empty())', accepted: false },
			{ text: 'fn BytesHelper() -> Int => 3\nfn UInt128() -> Int => 4\npub fn main() -> Int => BytesHelper() + UInt128() + Bytes.length(Bytes.empty())', accepted: true },
			{ text: 'fn bytesLength(b: Bytes) -> Int => 7\npub fn main() -> Int => Bytes.length(Bytes.empty()) + bytesLength(Bytes.empty())', accepted: true },
			{ text: valid, accepted: true },
			...['Int8', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Int64', 'UInt64'].map(name => ({
				text: `fn ${name}() -> Int => 1\n${valid}`, accepted: false,
			})),
			{ text: valid, accepted: true },
		];
		for (const { text, accepted } of cases) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: text + '\n' },
				{ path: providerPath, text: 'pub fn make() -> Bool => true\n' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			assert.equal(stable.accepted, accepted, text);
			assert.equal(fresh.accepted, accepted, text);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics, text);
			if (!accepted) {
				assert.deepEqual(fresh.emittedModules, [], text);
				assert.ok(stable.diagnostics.some(item => item.code === 'L1005'), text);
				if (!text.startsWith('import')) {
					const standalone = await compileWithSelfhostMvp(module, { ...project, sources: [project.sources[0]!] });
					assert.equal(standalone.accepted, false, text);
					assert.deepEqual(standalone.emittedModules, []);
					assert.deepEqual(standalone.diagnostics.map(d => [d.code, d.message]).sort(), stable.diagnostics.map(d => [d.code, d.message]).sort(), text);
				}
			} else {
				const stableRuntime = await executeKernelOutputWithNode(project, stable);
				const freshRuntime = await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(fresh));
				assert.equal(freshRuntime.panic, null, text);
				assert.deepEqual(freshRuntime.returnValue, stableRuntime.returnValue, text);
			}
			for (let repeat = 0; repeat < 2; repeat++) {
				const warm = session.compile(project);
				assert.equal(warm.accepted, fresh.accepted, text);
				assert.deepEqual(warm.diagnostics, fresh.diagnostics, text);
				assert.deepEqual(warm.emittedModules, fresh.emittedModules, text);
			}
		}
	});
});

test('opaque byte order values cannot be used as tagged enum constructor patterns', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const text = 'pub fn main() -> Bool => match ByteOrder.BigEndian { BigEndian => true, _ => false }\n';
		const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
		const stable = await compileWithLegacyKernel(project);
		const fresh = await createSelfhostProjectKernel(module).compile(project);
		const standalone = await compileWithSelfhostMvp(module, project);
		assert.equal(stable.accepted, false);
		for (const candidate of [fresh, standalone]) {
			assert.equal(candidate.accepted, false);
			assert.deepEqual(candidate.emittedModules, []);
			assert.deepEqual(candidate.diagnostics.map(d => [d.code, d.message]), stable.diagnostics.map(d => [d.code, d.message]));
		}
	});
});

test('both lexers reject non-Virune string escapes independently of the consuming function', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const exports = module as GeneratedCompiler & {
			lexFrontendContract: (text: string) => { $tag: string; $values: readonly [string] };
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const project = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		for (const escape of ['q', 'x41', 'u0041', '0', 'b', 'f', 'v', 'u{41}']) {
			const invalidLiteral = '"雪\\' + escape + '"';
			for (const expression of [invalidLiteral, `Bytes.toHex(Bytes.fromUtf8(${invalidLiteral}))`, `Url.encodeComponent(${invalidLiteral})`]) {
				const text = `pub fn main() -> String => ${expression}\n`;
				const source = project(text);
				const stable = await compileWithLegacyKernel(source);
				const fresh = compileWithProjectCompilerBoundary(module, source);
				const standalone = await compileWithSelfhostMvp(module, source);
				assert.equal(stable.accepted, false, text);
				assert.ok(stable.diagnostics.some(d => d.code === 'L0001'), text);
				for (const candidate of [projectCompilerResultToKernelOutput(fresh), standalone]) {
					assert.equal(candidate.accepted, false, text);
					assert.deepEqual(candidate.emittedModules, [], text);
					assert.ok(candidate.diagnostics.some(d => d.code === 'L0001' && d.message === 'Invalid string escape'), text);
				}
				const warm = session.compile(source);
				assert.equal(warm.accepted, false, text);
				assert.deepEqual(warm.diagnostics, fresh.diagnostics, text);
				assert.deepEqual(warm.emittedModules, []);
				const lexed = JSON.parse(exports.lexFrontendContract(text).$values[0]) as { diagnostics: { code: string; span: { start: { offset: number }; end: { offset: number } } }[] };
				assert.equal(lexed.diagnostics.length, 1, text);
				assert.equal(lexed.diagnostics[0]!.code, 'L0001', text);
				const start = text.indexOf('\\' + escape);
				assert.equal(lexed.diagnostics[0]!.span.start.offset, start, text);
				assert.equal(lexed.diagnostics[0]!.span.end.offset, start + 2, text);
			}
		}
		// Escaped \n, \r, \t, a literal backslash followed by q, escaped quote, and Unicode.
		const literal = '"雪\\n\\r\\t\\\\q\\\""';
		for (const expression of [literal, `Bytes.toHex(Bytes.fromUtf8(${literal}))`]) {
			const source = project(`pub fn main() -> String => ${expression}\n`);
			const stable = await compileWithLegacyKernel(source);
			const fresh = compileWithProjectCompilerBoundary(module, source);
			assert.equal(stable.accepted, true);
			assert.equal(fresh.accepted, true, JSON.stringify(fresh.diagnostics));
			for (const candidate of [projectCompilerResultToKernelOutput(fresh), await compileWithSelfhostMvp(module, source)]) {
				assert.equal(candidate.accepted, true, JSON.stringify(candidate.diagnostics));
				const actual = await executeKernelOutputWithNode(source, candidate);
				assert.equal(actual.panic, null);
				assert.deepEqual(actual.returnValue, (await executeKernelOutputWithNode(source, stable)).returnValue);
			}
			const warm = session.compile(source);
			assert.deepEqual(warm.diagnostics, fresh.diagnostics);
			assert.deepEqual(warm.emittedModules, fresh.emittedModules);
		}
		// The lexer must leave ordinary interpolation and literal braces intact.
		const braces = '"{value} {{literal}}"';
		const lexed = JSON.parse(exports.lexFrontendContract(braces).$values[0]) as { diagnostics: unknown[]; tokens: { text: string }[] };
		assert.deepEqual(lexed.diagnostics, []);
		assert.equal(lexed.tokens[0]!.text, braces);
	});
});

test('string lowering resolves interpolation paths and preserves escaped text and source keys', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const patterns = [
			['before\r{name}\r\nafter', 'before\r世界\r\nafter'],
			['\\n "{name}"\t\n`{name}`', '\\n "世界"\t\n`世界`'],
			['{{literal}} {name} {{name}}', '{literal} 世界 {name}'],
			['{{"inner":{{"value":"{{name}}"}}}}', '{"inner":{"value":"{name}"}}'],
			['{{{name}}} {{name} {name}}', '{{name}} {name} {name}'],
			['${{name}} + ${name}', '${name} + $世界'],
			['</script>\u2028🌱{name}\u2029', '</script>\u2028🌱世界\u2029'],
			['{name}{name} {name1}/{_2}', '世界世界 41/42'],
			['{{plain}} </script>\u2028\u2029', '{plain} </script>\u2028\u2029'],
		] as const;
		for (const [pattern, expected] of patterns) {
			const text = 'fn greet(name: String) -> String {\n let name1 = 41\n let _2 = 42\n return ' + JSON.stringify(pattern)
				+ '\n}\npub fn main() -> String => greet("世界")\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const fresh = await createSelfhostProjectKernel(module).compile(request);
			assert.deepEqual(legacy.diagnostics, [], pattern);
			assert.deepEqual(fresh.diagnostics, [], pattern);
			assert.deepEqual(fresh.emittedModules, legacy.emittedModules, pattern);
			for (const candidate of [fresh, await compileWithSelfhostMvp(module, request)]) {
				assert.equal(candidate.accepted, true, pattern);
				assert.doesNotMatch(candidate.emittedModules[0]!.code, /<\/script>|[\u2028\u2029]/iu, pattern);
				const run = await executeKernelOutputWithNode(request, candidate);
				assert.equal(run.panic, null, pattern);
				assert.equal(run.returnValue, expected, pattern);
			}
		}
	});
});

test('interpolation uses ordinary checked bindings inside records, branches and functions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const [text, expected] of [
			['record Box { intAdd: Int }\npub fn main() -> String {\n let intAdd = 41\n let viruneEquals = Box { intAdd: intAdd + 1 }\n return "{intAdd}/{viruneEquals.intAdd}"\n}\n', '41/42'],
			['pub fn main() -> String {\n let mut n = 1\n n = n + 1\n return "{n}"\n}\n', '2'],
			['pub fn main() -> String => match Some(42) { Some(n) => "n={n}", None => "?" }\n', 'n=42'],
			['pub fn main() -> String => match "{{x}}" { "{x}" => "yes", _ => "no" }\n', 'yes'],
			['pub fn main() -> String => match "</script>" { "</script>" => "yes", _ => "no" }\n', 'yes'],
		] as const) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const candidate = await createSelfhostProjectKernel(module).compile(request);
			assert.deepEqual(candidate.diagnostics, [], text);
			assert.doesNotMatch(candidate.emittedModules[0]!.code, /<\/script>/iu, text);
			const run = await executeKernelOutputWithNode(request, candidate);
			assert.deepEqual(run, await executeKernelOutputWithNode(request, legacy), text);
			assert.equal(run.returnValue, expected, text);
		}
	});
});

test('interpolation rejects missing names, fields and namespace-only values before publishing JavaScript', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const [path, code] of [['missing', 'L1010'], ['item.missing', 'L2014'], ['Json', 'L2020'], ['None', 'L2020']] as const) {
			const text = 'record Item { n: Int }\r\npub fn main() -> String {\r\n let item = Item { n: 2 }\r\n return "🌱\\n{' + path + '}"\r\n}\r\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const candidate = await createSelfhostProjectKernel(module).compile(request);
			assert.equal(candidate.accepted, false, path);
			assert.deepEqual(candidate.emittedModules, [], path);
			assert.deepEqual(candidate.diagnostics.map(item => item.code), [code], path);
			const location = candidate.diagnostics[0]!.span!;
			assert.equal(location.start.offset, text.indexOf(path), path);
			assert.equal(text.slice(location.start.offset, location.end.offset + 1), path, path);
			if (code === 'L2020') {
				const standalone = await compileWithSelfhostMvp(module, request);
				assert.equal(standalone.accepted, false);
				assert.deepEqual(standalone.diagnostics.map(item => item.code), ['L2020']);
				assert.deepEqual(standalone.emittedModules, []);
			}
		}
	});
});

test('interpolation inference diagnostics keep inclusive UTF-16 spans without changing unrelated inference', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const text of [
			'pub fn main() -> String => "{None}"\n',
			'pub fn main() -> String => "🌱{None}"\n',
			'// 🌱\r\npub fn main() -> String => "🌱{None}"\r\n',
			'pub fn main() -> String => match Some(1) { Some(_) => "🌱{None}", None => "ok" }\n',
		]) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const result = await kernel.compile(request);
			assert.equal(result.accepted, false, text);
			assert.deepEqual(result.emittedModules, [], text);
			assert.deepEqual(result.diagnostics.map(d => d.code), ['L2020'], text);
			const { start, end } = result.diagnostics[0]!.span!;
			const offset = text.indexOf('{None}') + 1;
			const line = text.slice(0, offset).split('\n').length;
			const column = offset - text.lastIndexOf('\n', offset);
			assert.deepEqual(start, { offset, line, column }, text);
			assert.deepEqual(end, { offset: offset + 3, line, column: column + 4 }, text);
		}
		// Existing non-interpolation projection is outside this change.
		const text = '// 🌱\r\npub fn main() -> Int {\r\n let x = None\r\n return 1\r\n}\r\n';
		const result = await kernel.compile({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		assert.equal(result.accepted, false);
		assert.deepEqual(result.emittedModules, []);
		assert.deepEqual(result.diagnostics.map(d => d.code), ['L2020']);
		assert.equal(result.diagnostics[0]!.message, 'Cannot infer the Optional type of None without an expected type');
	});
});

test('Url calls use the standard library and preserve decode failures', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const project = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const valid = project(`
pub fn main() -> Bool {
	let validUrl = Url.isValid
	let encoded = Url.encodeComponent("雪 /")
	let decoded = match Url.decodeComponent(encoded) { Ok(value) => value, Err(_) => "" }
	let failed = match Url.decodeComponent("%zz") { Ok(_) => false, Err(_) => true }
	return encoded == "%E9%9B%AA%20%2F" && decoded == "雪 /" && failed && Url.isValid("https://example.com") && !validUrl("bad")
}
`);
		for (const result of [await compileWithLegacyKernel(valid), await kernel.compile(valid)]) {
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			const runtime = await executeKernelOutputWithNode(valid, result);
			assert.equal(runtime.panic, null);
			assert.equal(runtime.returnValue, true);
		}
		for (const [call, type] of [
			['Url.encodeComponent(1)', 'String'],
			['Url.encodeComponent(1)', 'Bool'],
			['Url.decodeComponent()', 'Result<String, JsError>'],
			['Url.isValid("", "")', 'Bool'],
			['Url.encodeComponent("🚀", "x")', 'String'],
			['Url.encodeComponent<Int>("x")', 'String'],
			['Url.encodeComponent<Int, List<Int>>("x")', 'String'],
			['Url.isValid("ok")', 'String'],
		]) {
			const invalid = project(`fn check() -> ${type} {\n	return ${call}\n}\n`);
			const legacy = await compileWithLegacyKernel(invalid);
			assert.equal(legacy.accepted, false);
			assert.deepEqual((await kernel.compile(invalid)).diagnostics, legacy.diagnostics);
		}
	});
});

test('Url namespace bindings cannot replace the predeclared name in fresh or incremental builds', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const providerPath = 'src/helper.virune';
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const cases = [
			{ text: 'pub fn main() -> Bool => Url.isValid("https://example.com")', valid: true },
			{ text: 'fn Url() -> Int => 7\npub fn main() -> Bool => Url.isValid("https://example.com")', valid: false },
			{ text: 'fn Url() -> Int => 7\npub fn main() -> Bool {\n let valid = Url.isValid\n return valid("https://example.com")\n}', valid: false },
			{ text: '// 🚀\nfn Url() -> Int => "wrong"\npub fn main() -> Bool => Url.isValid(1)', valid: false },
			{ text: 'fn Url() -> Int => 7\npub fn main() -> Int => Url()', valid: false },
			{ text: 'import { helper as Url } from "./helper.virune"\npub fn main() -> Bool => Url.isValid("https://example.com")', valid: false },
			{ text: 'import { helper as Url } from "./helper.virune"\npub fn main() -> Bool {\n let valid = Url.isValid\n return valid("https://example.com")\n}', valid: false },
			{ text: 'import { helper } from "./helper.virune"\npub fn main() -> Bool => helper(7, true) == 7 && Url.isValid("https://example.com")', valid: true },
			{ text: 'pub fn main() -> Bool => Url.isValid("https://example.com")', valid: true },
		];
		for (const [index, item] of cases.entries()) {
			// Keep an independent provider in scope for import and reuse transitions.
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: item.text + '\n' },
				{ path: providerPath, text: 'pub fn helper(i: Int, j: Bool) -> Int => i\n' },
			] };
			const legacy = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			assert.equal(legacy.accepted, item.valid, item.text);
			assert.equal(fresh.accepted, item.valid, item.text);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, legacy.diagnostics, item.text);
			if (!item.valid) {
				assert.deepEqual(fresh.emittedModules, []);
				assert.ok(legacy.diagnostics.some(d => d.code === 'L1005'), item.text);
				if (!item.text.startsWith('import')) {
					// The standalone MVP path cannot rely on the project adapter
					// to reject an invalid declaration or discard its generated JS.
					const encoded = module.compileMvp(item.text + '\n');
					assert.equal(encoded.$tag, 'Ok');
					const standalone = JSON.parse(encoded.$values[0] as string) as {
						accepted: boolean; diagnostics: { code: string; message: string }[]; codeBody: string;
					};
					assert.equal(standalone.accepted, false, item.text);
					assert.deepEqual(
						standalone.diagnostics.map(d => [d.code, d.message]).sort(),
						legacy.diagnostics.map(d => [d.code, d.message]).sort(),
						item.text,
					);
					assert.equal(standalone.codeBody, '', item.text);
				}
			} else {
				const runtime = await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(fresh));
				assert.equal(runtime.returnValue, true, item.text);
			}
			for (let repeat = 0; repeat < 2; repeat++) {
				const warm = session.compile(project);
				assert.equal(warm.accepted, fresh.accepted, `case ${index}`);
				assert.deepEqual(warm.diagnostics, fresh.diagnostics, `case ${index}`);
				assert.deepEqual(warm.emittedModules, fresh.emittedModules, `case ${index}`);
			}
		}
		// Unknown members are not automatically treated as library functions.
		const invalid = { ...input, entryPath, sources: [{ path: entryPath, text: 'pub fn main() -> Bool => Url.missing("x")\n' }] };
		for (const result of [await compileWithLegacyKernel(invalid), await createSelfhostProjectKernel(module).compile(invalid)]) {
			assert.equal(result.accepted, false);
			assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('collection arguments preserve Option depth across equivalent spellings', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [expression, accepted] of [
			['Set.size(Set.union(Set.empty<Option<Int>>(), Set.from([Some(1)])))', true],
			['Set.size(Set.intersection(Set.from([Some(1)]), Set.empty<Option<Int>>()))', true],
			['Set.size(Set.union(Set.empty<Option<Int>>(), Set.empty<Int?>()))', true],
			['Set.size(Set.union(Set.empty<(Option<Int>, Bool)>(), Set.from([(Some(1), true)])))', true],
			['Set.size(Set.union(Set.empty<(Option<Int>, Bool)>(), Set.from([(Some(1), 1)])))', false],
			['Set.size(Set.union(Set.empty<(Option<Int>, Bool)>(), Set.from([(Some(1), true, 2)])))', false],
			['Set.size(Set.union(Set.empty<Option<Int>>(), Set.from([Some(true)])))', false],
			['Set.size(Set.union(Set.empty<Option<Int>>(), Set.from([Some(Some(1))])))', false],
			['Map.size(Map.merge(Map.empty<String, Result<Option<Int>, Bool>>(), Map.empty<String, Result<Int?, Bool>>()))', true],
			['Map.size(Map.merge(Map.empty<String, Int?>(), Map.empty<String, Bool?>()))', false],
		] as const) {
			const text = `pub fn main() -> Int => ${expression}\n`;
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(project);
			const preview = await kernel.compile(project);
			assert.equal(legacy.accepted, accepted, text);
			assert.equal(preview.accepted, accepted, text);
			if (!accepted) assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('collection calls diagnose type arguments, receivers and dependent operands at Legacy spans', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const expression of [
			'Map.size(Map.empty<Int>())',
			'Map.size(Map.set(Map.empty<String, Int>(), "a", Some(1)))',
			'Set.size(Set.add(Set.empty<Int?>(), "a"))',
			'Set.size(Set.empty<String, Int>())',
			'Map.size(Map.empty<String, Int>(1))',
			'Map.size(Map.set(Map.empty<String, Int>(), 1, 1))',
			'Map.size(Map.set(Map.empty<String, Int>(), "a", true))',
			'Set.size(Set.add(Set.from([1]), "a"))',
			'Map.size([1])',
			'Set.size(Set.from([1]), 2)',
		]) {
			const text = `pub fn main() -> Int => ${expression}\n`;
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(project);
			const preview = await kernel.compile(project);
			assert.equal(legacy.accepted, false, text);
			assert.equal(preview.accepted, false, text);
			assert.deepEqual(preview.emittedModules, []);
			assert.deepEqual(preview.diagnostics, legacy.diagnostics, text);
		}
	});
});

test('collection keys use structural equality through nested type arguments', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [key, first, next, found] of [
			['List<Int>', '[1, 2]', '[1, 2]', true],
			['List<Int>', '[1, 2]', '[2, 1]', false],
			['List<List<Int>>', '[[1]]', '[[1]]', true],
			['Option<Int>', 'Some(1)', 'Some(1)', true],
			['(Int, Int)', '(1, 2)', '(1, 2)', true],
			['Set<Int>', 'Set.from([1, 2])', 'Set.from([2, 1])', true],
			['Map<String, Int>', 'Map.set(Map.empty<String, Int>(), "a", 1)', 'Map.set(Map.empty<String, Int>(), "a", 1)', true],
		] as const) {
			const text = `pub fn main() -> Bool {
	let map = Map.set(Map.empty<${key}, Int>(), ${first}, 42)
	let set = Set.add(Set.empty<${key}>(), ${first})
	let inMap = Map.has(map, ${next})
	let inSet = Set.has(set, ${next})
	return inMap == ${found} && inSet == ${found}
}
`;
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			for (const result of [await compileWithLegacyKernel(project), await kernel.compile(project)]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				const runtime = await executeKernelOutputWithNode(project, result);
				assert.equal(runtime.panic, null);
				assert.equal(runtime.returnValue, true, text);
			}
		}
	});
});

test('collection calls validate nested key constraints and infer operands before unification', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [expression, accepted] of [
			['Map.size(Map.empty<Int, List<Float>>())', true],
			['Map.size(Map.empty<Int, Map<Int, Float>>())', true],
			['Map.size(Map.set(Map.empty<Int, (Int, Int)>(), 1, (2, 3)))', true],
			['Map.size(Map.empty<List<Float>, Int>())', false],
			['Set.size(Set.empty<Map<Int, Float>>())', false],
			['Set.size(Set.empty<(Int, Float)>())', false],
			['Set.size(Set.add(Set.empty<Int?>(), None))', false],
			['Map.size(Map.set(Map.empty<String, Result<Int, String>>(), "a", Ok(1)))', false],
			['Map.size(Map.empty<String, Map<Int, Int, String>>())', false],
		] as const) {
			const text = `pub fn main() -> Int => ${expression}\n`;
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			for (const result of [await compileWithLegacyKernel(project), await kernel.compile(project)]) {
				assert.equal(result.accepted, accepted, text + JSON.stringify(result.diagnostics));
				if (!accepted) assert.deepEqual(result.emittedModules, []);
			}
		}
	});
});

test('collection construction rejects nested list arity errors before type lowering', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const value of ['List<Int, String>', 'List<List<Int, String>>', 'Missing']) {
			const text = `pub fn main() -> Int => Map.size(Map.empty<String, ${value}>())\n`;
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			assert.equal((await compileWithLegacyKernel(project)).accepted, false, text);
			const preview = await kernel.compile(project);
			assert.equal(preview.accepted, false, text);
			assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('private collection aliases preserve nested arguments across fields and checked revisions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const candidate = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('collection-alias', candidate.parseFrontendContract, () => {}),
			candidate.compileProjectCheckedV3,
			{ reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const compare = async (text: string, accepted: boolean) => {
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			assert.equal(legacy.accepted, accepted, text);
			assert.equal(fresh.accepted, accepted, JSON.stringify(fresh.diagnostics));
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, legacy.diagnostics, text);
			if (!accepted) assert.deepEqual(fresh.emittedModules, []);
			for (let i = 0; i < 2; i++) {
				const result = session.compile(project);
				assert.deepEqual({ ...result, stats: fresh.stats }, fresh, text);
				if (i === 1 && accepted) assert.equal(result.stats.reusedCheckedModules, 1);
			}
		};
		for (const file of ['type-alias-only', 'type-alias-followed-by-declarations']) {
			await compare(await readFile(join(repositoryRoot, 'conformance', 'accepted', file + '.virune'), 'utf8'), true);
		}
		for (const [declarations, expression] of [
			['type Count = Int', 'Set.size(Set.empty<Count>())'],
			['type Count = String', 'Set.size(Set.empty<Count>())'],
			['type Key = Bool\ntype Count = Float', 'Map.size(Map.empty<Key, List<Count>>())'],
			['type Items = List<Int>', 'Map.size(Map.empty<String, Items>())'],
			['type Pair = (Int, Bool)', 'Set.size(Set.empty<Pair>())'],
		]) {
			await compare(`${declarations}\npub fn main() -> Int => ${expression}\n`, true);
		}
		const insert = (target: string) =>
			`type Item = ${target}\npub fn main() -> Int => Set.size(Set.add(Set.empty<Item>(), 1))\n`;
		await compare(insert('Int'), true);
		await compare(insert('Bool'), false);
		await compare(insert('Int'), true);
		const source = (target: string, result: string) =>
			`record Box { value: Items }\ntype Items = ${target}\n`
			+ `fn read(b: Box) -> Items => b.value\nfn keep(x: Items) -> ${result} => x\n`;
		for (const target of ['Map<String, List<String>>', 'Set<Int>', 'Map<Int, Set<String>>', 'Map<String, Map<Int, Bool>>']) {
			await compare(source(target, target), true);
			await compare(source(target, 'Map<String, List<Int>>'), false);
			await compare(source(target, target), true);
		}
		await compare('type Bad = Map<Int>\n', false);
		await compare('type Bad = Set<Missing>\n', false);
		for (const scalar of ['Int', 'Bool', 'String', 'Float', 'Int']) {
			await compare(source(scalar, scalar), true);
			await compare(source(scalar, 'List<Int>'), false);
		}
		const hidden = 'type Hidden = Int\npub record Box { items: Hidden }\n';
		const invalid = session.compile({ ...input, entryPath, sources: [{ path: entryPath, text: hidden }] });
		assert.equal(invalid.accepted, false);
		assert.deepEqual(invalid.diagnostics.map(item => item.code).sort(), ['L4010', 'SHP3310']);
		assert.deepEqual(invalid.emittedModules, []);
		await compare('type Hidden = Set<String>\npub record Box { items: Hidden }\n', false);
	});
});

test('Unit values are independent of bindings named undefined', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const unit = { $type: 'undefined' };
		for (const [text, expected] of [
			['pub fn main() -> Unit {\n let undefined = Unit\n return undefined\n}\n', unit],
			['pub fn main() -> Unit {\n let undefined = 42\n return\n}\n', unit],
			['fn make(undefined: Int) -> Unit {\n return\n}\npub fn main() -> Unit => make(31)\n', unit],
			['pub fn main() -> Unit {\n let result = Unit\n let undefined = 17\n return result\n}\n', unit],
			['pub fn main() -> (Unit, Int) {\n let undefined = 17\n return (Unit, undefined)\n}\n', [unit, 17]],
			['fn make(undefined: Int) -> Unit => Unit\npub fn main() -> Unit => make(31)\n', unit],
			['pub fn main() -> Unit {\n return match 1 {\n undefined => Unit\n }\n}\n', unit],
			['pub fn undefined() -> Int => 42\npub fn main() -> (Int, Unit) => (undefined(), Unit)\n', [42, unit]],
		] as const) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const project = await compiler.compile(request);
			const standalone = await compileWithSelfhostMvp(module, request);
			for (const result of [stable, project, standalone]) {
				assert.equal(result.accepted, true, text);
				const execution = await executeKernelOutputWithNode(request, result);
				assert.equal(execution.panic, null, text);
				assert.deepEqual(execution.returnValue, expected, text);
			}
		}
	});
});

test('Legacy block lambdas and successful expectations produce Unit under shadowing', async () => {
	await withGeneratedCompiler(async (_module, input) => {
		const entryPath = 'src/main.virune';
		for (const text of [
			'pub fn main() -> Unit {\n let undefined = 42\n return expect(true)\n}\n',
			'fn invoke(f: fn(Int) -> Unit) -> Unit => f(42)\npub fn main() -> Unit => invoke(fn(undefined: Int) -> Unit {\n return\n})\n',
		]) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const result = await compileWithLegacyKernel(request);
			assert.equal(result.accepted, true, text);
			const execution = await executeKernelOutputWithNode(request, result);
			assert.equal(execution.panic, null, text);
			assert.deepEqual(execution.returnValue, { $type: 'undefined' }, text);
		}
	});
});

test('an import alias named undefined and Unit keep separate values', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = {
			...input, entryPath,
			sources: [
				{ path: 'src/provider.virune', text: 'pub fn answer() -> Int => 42\n' },
				{ path: entryPath, text: 'import { answer as undefined } from "./provider.virune"\npub fn main() -> (Unit, Int) => (Unit, undefined())\n' },
			],
		};
		const stable = await compileWithLegacyKernel(request);
		const project = await createSelfhostProjectKernel(module).compile(request);
		for (const result of [stable, project]) {
			assert.equal(result.accepted, true);
			const execution = await executeKernelOutputWithNode(request, result);
			assert.equal(execution.panic, null);
			assert.deepEqual(execution.returnValue, [{ $type: 'undefined' }, 42]);
		}
		assert.deepEqual(project.emittedModules, stable.emittedModules);
	});
});

test('module functions reserve their names for local binding checks irrespective of declaration order', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const declaration of [
			'fn keep(value: Items) -> Int => 42',
			'fn keep(value: Int) -> Int => 42',
			'fn keep() -> Int {\n let value = 2\n return 42\n}',
			'fn keep() -> Int {\n for value in [1] {\n  let nested = 1\n }\n return 42\n}',
			'fn keep() -> Int {\n let twice = fn(value: Int) => 42\n return 42\n}',
			'fn keep() -> Int => match Some(1) { Some(value) => 42 None => 0 }',
		]) {
			const owner = 'pub fn value() -> Int => 42';
			for (const order of [[owner, declaration], [declaration, owner]]) {
				const text = 'type Items = Map<String, List<String>>\n' + order.join('\n') + '\n';
				const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const legacy = await compileWithLegacyKernel(project);
				const result = await kernel.compile(project);
				assert.equal(legacy.accepted, false);
				assert.equal(result.accepted, false);
				assert.deepEqual(result.diagnostics, legacy.diagnostics, text);
				assert.deepEqual(result.emittedModules, []);
			}
		}
	});
});

test('private tuple aliases of primitive elements lower like direct tuple types', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (text: string) => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const kernel = createSelfhostProjectKernel(module);
		const body = 'fn get() -> Pair => (42, "answer")\npub fn main() -> Int {\n return match get() {\n (value, _) => value\n }\n}\n';
		const direct = request(body.replace('Pair', '(Int, String)'));
		const unaliased = await kernel.compile(direct);
		assert.equal(unaliased.accepted, true, JSON.stringify(unaliased.diagnostics));
		assert.equal((await executeKernelOutputWithNode(direct, unaliased)).returnValue, 42);
		const source = request('type Pair = (Int, String)\n' + body);
		const stable = await compileWithLegacyKernel(source);
		assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
		assert.equal((await executeKernelOutputWithNode(source, stable)).returnValue, 42);
		const preview = await kernel.compile(source);
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		assert.equal((await executeKernelOutputWithNode(source, preview)).returnValue, 42);
		for (const [text, code] of [
			['type Pair = (Int, String)\n' + body.replace('(42, "answer")', '(42, 7)'), 'L2043'],
			['type Pair = (Int, (Int, String))\n' + body, 'SHP3310'],
			['type Element = Int\ntype Pair = (Element, String)\n' + body, 'SHP3310'],
			['type Pair = (Int)\n' + body, 'SHP3310'],
			['pub type Pair = (Int, String)\n' + body, 'SHP3310'],
			['type Pair = (Int, String)\npub fn get() -> Pair => (42, "answer")\n', 'SHP3310'],
		] as const) {
			const result = await kernel.compile(request(text));
			assert.equal(result.accepted, false, text);
			assert.ok(result.diagnostics.some(diagnostic => diagnostic.code === code), JSON.stringify(result.diagnostics));
			assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('project bindings cannot shadow local type names or enum variants', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const [type, body, code] of [
			['record value {}', 'pub fn read(value: Int) -> Int => 42\npub fn main() -> Int => read(0)', 'L1006'],
			['type value = Int', 'pub fn main() -> Int {\n let value = 1\n return 42\n}', 'L1007'],
			['enum State { value, Other }', 'pub fn main() -> Int {\n let mut value = 1\n return 42\n}', 'L1007'],
			['enum value { Ready }', 'pub fn main() -> Int {\n for value in [1, 2] {\n  let n = 1\n }\n return 42\n}', 'L1008'],
			['pub record value<T> { item: T }', 'pub fn main() -> Int => match Some(1) { Some(value) => 42, None => 0 }', 'L1011'],
			['record value {}', 'pub fn main() -> Int {\n let f = fn(value: Int) => 42\n return f(0)\n}', 'L1012'],
		] as const) {
			// The declaration is visible even when it follows the function.
			const text = ('// 日本語😀\n' + body + '\n' + type + '\n').replaceAll('\n', '\r\n');
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), [code], text);
			assert.equal(preview.accepted, false, text);
			assert.deepEqual(preview.diagnostics.filter(d => d.code === code), stable.diagnostics, text);
			assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('record field names and unimported types are outside the local value scope', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV4,
			{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		const helper = { path: 'src/util.virune', text: 'pub record value {}\npub fn read() -> Int => 42\n' };
		const use = 'import { read } from "./util.virune"\nrecord Box { value: Int }\npub fn main() -> Int {\n let value = read()\n return value\n}\n';
		for (const [change, readBinding] of [['', true], ['record value {}\n', true], ['record value {}\n', false], ['', true]] as const) {
			const body = readBinding ? use : use.replace('return value', 'return read()');
			const request = { ...input, entryPath, sources: [helper, { path: entryPath, text: body + change }] };
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			const checked = projectCompilerResultToKernelOutput(session.compile(request));
			assert.deepEqual(checked.diagnostics, preview.diagnostics);
			assert.deepEqual(checked.emittedModules, preview.emittedModules);
			assert.equal(checked.accepted, preview.accepted);
			assert.equal(stable.accepted, !change);
			assert.equal(preview.accepted, stable.accepted);
			if (change) {
				// Legacy continues checking references after the binding fails.
				// The project binder stops before lowering the function.
				assert.deepEqual(preview.diagnostics.map(d => d.code), ['L1007']);
				assert.deepEqual(preview.diagnostics, stable.diagnostics.filter(d => d.code === 'L1007'));
				assert.deepEqual(preview.emittedModules, []);
			} else {
				assert.ok(preview.emittedModules.length > 0);
			}
			if (!change || !readBinding) assert.deepEqual(preview.diagnostics, stable.diagnostics);
		}
	});
});

test('private aliases cannot shadow the project value namespace', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const cases = [
			['type Count = Int\nfn Count() -> Int => 42\npub fn main() -> Int => Count()\n', 'L1005'],
			['type Console = Int\npub fn main() -> Int => 42\n', 'L1002'],
			['type Json = Int\npub fn main() -> Int => 42\n', 'L1002'],
			['type Some = Int\npub fn main() -> Int => 42\n', 'L1002'],
			['type Count = Int\nenum Counter { Count }\npub fn main() -> Int => 42\n', 'L1005'],
		] as const;
		for (const [text, code] of cases) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			assert.equal(stable.accepted, false, JSON.stringify(stable.diagnostics));
			assert.ok(stable.diagnostics.some(diagnostic => diagnostic.code === code), JSON.stringify(stable.diagnostics));
			assert.equal(preview.accepted, false, JSON.stringify(preview.diagnostics));
			assert.ok(preview.diagnostics.some(diagnostic => diagnostic.code === code), JSON.stringify(preview.diagnostics));
			assert.deepEqual(preview.emittedModules, []);
		}
		const request = {
			...input, entryPath, sources: [
				{ path: 'src/helper.virune', text: 'pub fn value() -> Int => 42\n' },
				{ path: entryPath, text: 'import { value as Count } from "./helper.virune"\ntype Count = Int\npub fn main() -> Int => Count()\n' },
			],
		};
		const stable = await compileWithLegacyKernel(request);
		const preview = await kernel.compile(request);
		assert.equal(stable.accepted, false, JSON.stringify(stable.diagnostics));
		assert.equal(preview.accepted, false, JSON.stringify(preview.diagnostics));
		assert.ok(preview.diagnostics.some(diagnostic => diagnostic.code === 'L1005'), JSON.stringify(preview.diagnostics));
		assert.deepEqual(preview.emittedModules, []);
	});
});

test('public function signatures cannot expose a directly imported nominal type through another module', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV2, { reuseLoweringParses: true },
		);
		// Swap the binding origin without moving the type reference or changing the consumer.
		const annotated = (local: string) => `pub record ${local} { number: Int }\npub fn right(value: Found) -> Int => 42`;
		for (const [binding, declaration, valid] of [
			['Mark as Spare', annotated('Found'), true],
			['Mark as Found', annotated('Spare'), false],
			['Mark as Spare', annotated('Found'), true],
			['Mark', 'pub fn right(value: Mark) -> Int => 42', false],
			['Flag as Found', 'pub fn right(value: List<Found>) -> Int => 42', false],
			['Mark as Found', 'pub fn right() -> Found => Found { number: 42 }', false],
			['Mark as Found', 'pub fn right() -> Int {\n let f: Found = Found { number: 4 }\n return 42\n}', true],
			['Mark as Found', 'pub fn spare(value: Found) -> Int => 7\npub fn right() -> Int => 42', true],
			['Mark as Spare', annotated('Found'), true],
		] as const) {
			const project = { ...input, entryPath, sources: [
				{ path: 'src/lib.virune', text: 'pub record Mark { number: Int }\npub enum Flag { Down, Up }\n' },
				{ path: entryPath, text: 'import { right as ask } from "./provider.virune"\npub fn main() -> Int => 42\n' },
				{ path: 'src/provider.virune', text: `import { ${binding} } from "./lib.virune"\n${declaration}\n` },
			] };
			const stable = await compileWithLegacyKernel(project);
			const cold = compileWithProjectCompilerBoundary(module, project);
			assert.equal(stable.accepted, valid, declaration);
			assert.equal(cold.accepted, valid, declaration);
			if (!valid) {
				assert.equal(cold.diagnostics[0]?.code, 'L4011');
				assert.equal(cold.diagnostics[0]?.message, stable.diagnostics[0]?.message);
				assert.equal(cold.diagnostics[0]?.sourcePath, entryPath);
				assert.deepEqual(cold.diagnostics[0]?.span, stable.diagnostics[0]?.span);
				assert.deepEqual(cold.emittedModules, []);
			}
			const warm = session.compile(project);
			assert.equal(warm.accepted, cold.accepted);
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.emittedModules, cold.emittedModules);
		}
	});
});

test('public function signatures cannot indirectly expose imported types through local record fields', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV2, { reuseLoweringParses: true },
		);
		const edge = (type: string) => `pub record Local { value: ${type} }\npub fn right(value: Local) -> Int => 42`;
		const nested = (type: string) => `pub record Local { child: Leaf }\npub record Leaf { value: ${type} }\npub fn right(value: Local) -> Int => 42`;
		for (const [declaration, expectedImport] of [
			[edge('Int'), null],
			[edge('Tag'), 'Tag'],
			[edge('Int'), null],
			[nested('Tag?'), 'Tag'],
			[nested('Int?'), null],
			['pub record Local { next: Local? }\npub fn right(value: Local) -> Int => 42', null],
			['pub record Local { next: Next? }\npub record Next { root: Local?, value: Tag }\npub fn right(value: Local) -> Int => 42', 'Tag'],
			['pub record Box<Tag> { item: Tag }\npub fn right(value: Box<Int>) -> Int => 42', null],
			['pub record Box<T> { item: T, leaked: List<Tag> }\npub fn right(value: Box<Int>) -> Int => 42', 'Tag'],
			['pub record Box<T> { item: T }\npub fn right(value: Box<Tag>) -> Int => 42', 'Tag'],
			['pub record Local { item: Tag }\npub fn right() -> Int => 42', null],
		] as const) {
			const project = { ...input, entryPath, sources: [
				{ path: 'src/lib.virune', text: 'pub record Mark { number: Int }\n' },
				{ path: entryPath, text: 'import { right as ask } from "./provider.virune"\npub fn main() -> Int => 42\n' },
				{ path: 'src/provider.virune', text: `import { Mark as Tag } from "./lib.virune"\n${declaration}\n` },
			] };
			const stable = await compileWithLegacyKernel(project);
			const cold = compileWithProjectCompilerBoundary(module, project);
			const valid = expectedImport === null;
			assert.equal(stable.accepted, valid, `${declaration}: ${JSON.stringify(stable.diagnostics)}`);
			assert.equal(cold.accepted, valid, `${declaration}: ${JSON.stringify(cold.diagnostics)}`);
			if (!valid) {
				const unavailable = stable.diagnostics.find(d => d.code === 'L4011');
				assert.ok(unavailable);
				assert.ok(unavailable.message.includes(`type ${expectedImport};`));
				assert.equal(cold.diagnostics[0]?.code, unavailable.code);
				assert.equal(cold.diagnostics[0]?.message, unavailable.message);
				assert.equal(cold.diagnostics[0]?.sourcePath, entryPath);
				assert.deepEqual(cold.diagnostics[0]?.span, unavailable.span);
				assert.deepEqual(cold.emittedModules, []);
			}
			const warm = session.compile(project);
			assert.equal(warm.accepted, cold.accepted);
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.emittedModules, cold.emittedModules);
		}
	});
});

test('public function signature type closure traverses enum payloads and record fields together', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV2, { reuseLoweringParses: true },
		);
		const entryPath = 'src/main.virune';
		const request = (declaration: string, parameter: string) => ({ ...input, entryPath, sources: [
			{ path: 'src/lib.virune', text: 'pub record Mark { number: Int }\n' },
			{ path: entryPath, text: 'import { right as ask } from "./provider.virune"\npub fn main() -> Int => 42\n' },
			{ path: 'src/provider.virune', text: `import { Mark as Tag } from "./lib.virune"\n${declaration}\npub fn right(value: ${parameter}) -> Int => 42\n` },
		] });
		for (const [declaration, parameter, unavailableType] of [
			['pub enum Choice { Pick(Int) }', 'Choice', null],
			['pub enum Choice { Pick(Tag) }', 'Choice', 'Tag'],
			['pub enum Choice { Pick(Int) }', 'Choice', null],
			['pub enum Choice { Pick(Leaf) }\npub record Leaf { item: Tag }', 'Choice', 'Tag'],
			['pub record Outer { item: Choice }\npub enum Choice { Pick(Tag) }', 'Outer', 'Tag'],
			['pub record Outer { item: Choice }\npub enum Choice { Pick(Int) }', 'Outer', null],
			['pub enum Choice<Tag> { Pick(Tag) }', 'Choice<Int>', null],
			['pub enum Choice<T> { Prefer(T), Pick(List<Tag>) }', 'Choice<Int>', 'Tag'],
			['pub enum Choice<T> { Pick(T) }', 'Choice<Tag>', 'Tag'],
			['pub enum Choice { Recur(Choice), End(Int) }', 'Choice', null],
			['pub enum Choice { Recur(Choice), End(Tag) }', 'Choice', 'Tag'],
			['pub enum Unused { UnusedTag(Tag) }', 'Int', null],
			['pub enum Choice { Child(Branch) }\npub record Branch { parent: Choice?, mark: Tag }', 'Choice', 'Tag'],
		] as const) {
			const project = request(declaration, parameter);
			const expected = unavailableType === null;
			const stable = await compileWithLegacyKernel(project);
			const cold = compileWithProjectCompilerBoundary(module, project);
			assert.equal(stable.accepted, expected, `${declaration}: ${JSON.stringify(stable.diagnostics)}`);
			assert.equal(cold.accepted, expected, `${declaration}: ${JSON.stringify(cold.diagnostics)}`);
			if (!expected) {
				const unavailable = stable.diagnostics.find(d => d.code === 'L4011');
				assert.ok(unavailable);
				assert.ok(unavailable.message.includes(`type ${unavailableType};`));
				assert.equal(cold.diagnostics[0]?.code, unavailable.code);
				assert.equal(cold.diagnostics[0]?.message, unavailable.message);
				assert.equal(cold.diagnostics[0]?.sourcePath, entryPath);
				assert.deepEqual(cold.diagnostics[0]?.span, unavailable.span);
				assert.deepEqual(cold.emittedModules, []);
			}
			const warm = session.compile(project);
			assert.equal(warm.accepted, cold.accepted);
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.emittedModules, cold.emittedModules);
		}
	});
});

test('imported tuple signatures resolve their structural elements like the stable compiler', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const [declaration, code] of [
			['record Secret { value: Int }', 'L4010'],
			['import { Item as Secret } from "./other.virune"', 'L4011'],
		] as const) {
			const request = { ...input, entryPath, sources: [
				{ path: 'src/other.virune', text: 'pub record Item { value: Int }\n' },
				{ path: 'src/helper.virune', text: `${declaration}\npub fn helper(p: (String, (Secret, Int))) -> Int => 0\n` },
				{ path: entryPath, text: 'import { helper } from "./helper.virune"\npub fn main() -> Int => 42\n' },
			] };
			const legacy = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			assert.equal(legacy.accepted, false);
			assert.equal(legacy.diagnostics[0]?.code, code);
			assert.ok(legacy.diagnostics[0]?.message.includes('Secret'));
			assert.equal(candidate.accepted, false);
			assert.deepEqual(candidate.diagnostics, legacy.diagnostics);
			assert.deepEqual(candidate.emittedModules, []);
		}
		const cases = [
			{ helper: 'pub fn helper() -> (Int, Int) {\n return (40, 2)\n}\n', call: 'let pair = helper()\n return 42' },
			{ helper: 'pub fn helper() -> List<(Int, Int)> {\n return [(40, 2)]\n}\n', call: 'let pairs = helper()\n return 42' },
			{ helper: 'pub fn helper(pair: (Int, Int)) -> Int {\n return 42\n}\n', call: 'return helper((40, 2))' },
		];
		for (const { helper, call } of cases) {
			const request = { ...input, entryPath, sources: [
				{ path: 'src/helper.virune', text: helper },
				{ path: entryPath, text: `import { helper } from "./helper.virune"\npub fn main() -> Int {\n ${call}\n}\n` },
			] };
			const legacy = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			assert.equal(legacy.accepted, true);
			assert.equal(candidate.accepted, true, JSON.stringify(candidate.diagnostics));
			assert.deepEqual(candidate.diagnostics, legacy.diagnostics);
			assert.deepEqual(candidate.emittedModules, legacy.emittedModules);
		}
	});
});

test('project panic uses the runtime error type and preserves the Legacy call site', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = { ...input, entryPath, sources: [{
			path: entryPath,
			text: 'pub fn main() -> Int => panic("failed")\n',
		}] };
		const stable = await compileWithLegacyKernel(request);
		const candidate = await createSelfhostProjectKernel(module).compile(request);
		assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
		assert.equal(candidate.accepted, true, JSON.stringify(candidate.diagnostics));
		assert.deepEqual(candidate.emittedModules, stable.emittedModules);
		const result = await executeKernelOutputWithNode(request, candidate);
		assert.equal(result.panic?.name, 'VirunePanic');
		assert.deepEqual(result, await executeKernelOutputWithNode(request, stable));
	});
});

test('discard checks the operand and emits the same explicit evaluation as Legacy', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const operand of ['1', 'calculate()', 'missing', 'calculate()', 'if true then 1 else 2']) {
			const request = { ...input, entryPath, sources: [{
				path: entryPath,
				text: `${operand === '1' ? '' : 'fn calculate() -> Int => 2\n'}pub fn main() -> Int {\n\tdiscard ${operand}\n\treturn 1\n}\n`,
			}] };
			const stable = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			assert.equal(stable.accepted, operand !== 'missing');
			assert.equal(candidate.accepted, stable.accepted, JSON.stringify(candidate.diagnostics));
			assert.deepEqual(candidate.diagnostics, stable.diagnostics);
			assert.deepEqual(candidate.emittedModules, stable.emittedModules);
			if (stable.accepted) assert.equal((await executeKernelOutputWithNode(request, candidate)).returnValue, 1);
		}
	});
});

test('discard evaluates match operands and propagates their panic', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const value of ['Some(2)', 'None']) {
			const request = { ...input, entryPath, sources: [{
				path: entryPath,
				text: `pub fn main() -> Int {\n\tlet value: Option<Int> = ${value}\n\tdiscard match value { Some(x) => x, None => panic("empty") }\n\treturn 1\n}\n`,
			}] };
			const stable = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			assert.equal(candidate.accepted, true, JSON.stringify(candidate.diagnostics));
			assert.deepEqual(candidate.diagnostics, stable.diagnostics);
			const result = await executeKernelOutputWithNode(request, candidate);
			assert.deepEqual(result, await executeKernelOutputWithNode(request, stable));
			assert.equal(result.panic !== null, value === 'None');
		}
	});
});

test('checked V2 and V3 preserve discard in fresh and reused module receipts', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helperPath = 'src/helper.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		for (const [version, compile, options] of [
			['V2', compiler.compileProjectCheckedV2, { reuseLoweringParses: true }],
			['V3', compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true }],
		] as const) {
			const session = createCheckedProjectSession(
				createFrontendParseSession('discard-' + version, compiler.parseFrontendContract, () => undefined),
				compile, options,
			);
			for (const [index, [operand, addend, accepted]] of ([
				['1', 0, true],
				['1', 1, true],
				['missing', 1, false],
				['1', 1, true],
			] as const).entries()) {
				const label = version + ' revision ' + index;
				const request = { ...input, entryPath, sources: [
					{ path: helperPath, text: 'pub fn value() -> Int {\n\tdiscard ' + operand + '\n\treturn 7\n}\n' },
					{ path: entryPath, text: 'import { value } from "./helper.virune"\npub fn main() -> Int => value() + ' + addend + '\n' },
				] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				const checked = session.compile(request);
				const candidate = projectCompilerResultToKernelOutput(checked);
				assert.equal(stable.accepted, accepted, label);
				assert.equal(fresh.accepted, accepted, label);
				assert.deepEqual({ ...checked, stats: fresh.stats }, fresh, label);
				assert.deepEqual(candidate.diagnostics, stable.diagnostics, label);
				if (accepted) {
					assert.deepEqual(candidate.emittedModules, stable.emittedModules, label);
				} else {
					// Rejection is atomic in Self-host; Legacy still emits the unaffected entry.
					assert.deepEqual(candidate.emittedModules, [], label);
					assert.deepEqual(stable.emittedModules.map(module => module.sourcePath), [entryPath], label);
				}
				if (index === 1) {
					assert.equal(checked.stats.reusedParsedModules, 1, label);
					assert.equal(checked.stats.reusedCheckedModules, 1, label);
				}
				if (accepted) assert.equal((await executeKernelOutputWithNode(request, candidate)).returnValue, 7 + addend, label);
			}
		}
	});
});

test('frontend-accepted executable syntax unsupported by MVP lowering fails closed before checking or emission', async () => {
	await withGeneratedCompiler((module, input) => {
		const projectInput: ProjectInput = {
			...input,
			entryPath: 'src/main.virune',
			sources: [{
				path: 'src/main.virune',
				text: 'fn cleanup() -> Unit => Unit\npub fn main() -> Int {\n\tdefer cleanup()\n\treturn 1\n}\n',
			}],
		};
		const result = compileWithProjectCompilerBoundary(module, projectInput);
		assert.equal(result.accepted, false);
		assert.equal(result.stats.parsedModules, 1);
		assert.equal(result.stats.checkedModules, 0);
		assert.equal(result.stats.emittedModules, 0);
		assert.deepEqual(result.dependencies, []);
		assert.deepEqual(result.exportedSymbols, [
			{ modulePath: 'src/main.virune', name: 'main', declarationKind: 'FunctionDeclaration' },
		]);
		assert.deepEqual(result.emittedModules, []);
		assert.deepEqual(result.diagnostics.map(item => item.code), ['L0002']);
		assert.ok(result.diagnostics.every(item => item.sourcePath === 'src/main.virune'));
		assert.ok(result.diagnostics.every(item => item.severity === 'error'));
	});
});

test('unsorted direct project request fails closed before source parsing', async () => {
	await withGeneratedCompiler((module, input) => {
		if (!hasSelfhostProjectCompilerExports(module)) {
			throw new Error('Generated compiler must export the project compiler boundary');
		}
		const projectInput = focusedProjectInput(input);
		const resultValue = module.compileProjectMvp(JSON.stringify({
			contractVersion: projectInput.contractVersion,
			languageVersion: projectInput.languageVersion,
			platform: projectInput.platform,
			entryPath: projectInput.entryPath,
			sources: [...projectInput.sources]
				.reverse()
				.map(source => ({ path: source.path, text: source.text })),
			emit: projectInput.emit,
		}));
		assert.equal(resultValue.$tag, 'Ok');
		const result = JSON.parse(resultValue.$values[0] as string) as {
			readonly diagnostics: readonly { readonly code: string; readonly sourcePath: string | null }[];
			readonly stats: { readonly parsedModules: number };
		};
		assert.deepEqual(result.diagnostics.map(item => item.code), ['SHP1012']);
		assert.equal(result.diagnostics[0]?.sourcePath, null);
		assert.equal(result.stats.parsedModules, 0);
	});
});

test('prepared and checked kernels cannot claim Host-owned invalidations', async () => {
	await withGeneratedCompiler((module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectFrontendV1: Parameters<typeof createProjectFrontendSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const project = focusedProjectInput(input);
		const open = () => createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined);
		const forged = (encoded: string) => {
			const result = JSON.parse(encoded);
			assert.equal(result.stats.invalidatedModules, 0);
			result.stats.invalidatedModules = 1;
			return JSON.stringify(result);
		};
		const frontend = createProjectFrontendSession(open(), request => {
			const reply = exports.compileProjectFrontendV1(request);
			assert.equal(reply.$tag, 'Ok');
			return { $tag: 'Ok', $values: [forged(reply.$values[0] as string)] };
		});
		const checked = createCheckedProjectSession(open(), request => {
			const reply = exports.compileProjectCheckedV1(request);
			assert.equal(reply.$tag, 'Ok');
			const payload = JSON.parse(reply.$values[0] as string);
			payload.resultJson = forged(payload.resultJson);
			return { $tag: 'Ok', $values: [JSON.stringify(payload)] };
		});
		for (const session of [frontend, checked]) {
			assert.throws(() => session.compile(project), /reuse statistics contradict the Host session/u);
		}
	});
});

test('unsupported project emit profiles fail before entering the host compiler or parser', async () => {
	await withGeneratedCompiler((module, input) => {
		if (!hasSelfhostProjectCompilerExports(module)) assert.fail('generated compiler is missing the Project boundary');
		const projectInput = focusedProjectInput(input);
		const invalidCases = [
			[{ ...projectInput.emit, sourceMap: true }, /requires source maps to be disabled/u, ['SHP1010']],
			[{ ...projectInput.emit, sourcesContent: false }, /requires sourcesContent/u, ['SHP1011']],
			[{ ...projectInput.emit, sourceMap: true, sourcesContent: false }, /requires source maps to be disabled/u, ['SHP1010', 'SHP1011']],
		] as const;
		const unexpected = (): never => assert.fail('the invalid profile reached a compiler or parser callback');
		const parser = { parseRevision: unexpected };
		const frontend = createProjectFrontendSession(parser, unexpected);
		const checked = createCheckedProjectSession(parser, unexpected);
		const checkedV2 = createCheckedProjectSession(parser, unexpected, { reuseLoweringParses: true });
		const guardedModule = { ...module, compileProjectMvp: unexpected };
		for (const [emit, message, codes] of invalidCases) {
			const invalidInput = { ...projectInput, emit };
			assert.throws(() => compileWithProjectCompilerBoundary(guardedModule, invalidInput), message);
			assert.throws(() => frontend.compile(invalidInput), message);
			assert.throws(() => checked.compile(invalidInput), message);
			assert.throws(() => checkedV2.compile(invalidInput), message);

			const { interopManifest: _interopManifest, ...request } = invalidInput;
			const raw = module.compileProjectMvp(JSON.stringify(request));
			assert.equal(raw.$tag, 'Ok');
			const result = JSON.parse(raw.$values[0] as string);
			assert.equal(result.accepted, false);
			assert.deepEqual(result.diagnostics.map((item: { code: string }) => item.code), codes);
			assert.equal(result.stats.parsedModules, 0);
			assert.equal(result.stats.reusedParsedModules, 0);
			assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('legacy count-only result shape remains rejected', async () => {
	await withGeneratedCompiler((module, input) => {
		const legacyShape = {
			...module,
			compileProjectMvp: (_request: string) => ({
				$tag: 'Ok' as const,
				$values: [JSON.stringify({
					contractVersion: '1',
					accepted: false,
					diagnostics: [{ code: 'SHP2000', severity: 'error', message: 'not implemented' }],
					emittedModuleCount: 0,
				})] as const,
			}),
		};
		assert.throws(
			() => compileWithProjectCompilerBoundary(legacyShape, focusedProjectInput(input)),
			/keys must be exactly/u,
		);
	});
});

test('invalid contract data and malformed JSON fail closed', async () => {
	await withGeneratedCompiler((module, input) => {
		if (!hasSelfhostProjectCompilerExports(module)) {
			throw new Error('Generated compiler must export the project compiler boundary');
		}
		const projectInput = focusedProjectInput(input);
		const invalidVersion = module.compileProjectMvp(JSON.stringify({
			contractVersion: '2',
			languageVersion: projectInput.languageVersion,
			platform: projectInput.platform,
			entryPath: projectInput.entryPath,
			sources: projectInput.sources.map(source => ({ path: source.path, text: source.text })),
			emit: projectInput.emit,
		}));
		assert.equal(invalidVersion.$tag, 'Ok');
		const result = JSON.parse(invalidVersion.$values[0] as string) as {
			readonly accepted: boolean;
			readonly diagnostics: readonly {
				readonly code: string;
				readonly sourcePath: string | null;
				readonly notes: readonly string[];
			}[];
			readonly emittedModules: readonly unknown[];
			readonly dependencies: readonly unknown[];
			readonly exportedSymbols: readonly unknown[];
			readonly stats: { readonly parsedModules: number };
		};
		assert.equal(result.accepted, false);
		assert.deepEqual(result.diagnostics.map(item => item.code), ['SHP1001']);
		assert.equal(result.diagnostics[0]?.sourcePath, null);
		assert.deepEqual(result.diagnostics[0]?.notes, []);
		assert.equal(result.stats.parsedModules, 0);
		assert.deepEqual(result.emittedModules, []);
		assert.deepEqual(result.dependencies, []);
		assert.deepEqual(result.exportedSymbols, []);

		const malformed = module.compileProjectMvp('{');
		assert.equal(malformed.$tag, 'Err');
	});
});

test('project result keys permit reordering and reject equal-length key substitutions', async () => {
	await withGeneratedCompiler((module, input) => {
		const project = focusedProjectInput(input);
		const valid = compileWithProjectCompilerBoundary(module, project);
		const entries = Object.entries(valid).reverse();
		const read = (result: unknown) => compileWithProjectCompilerBoundary(compilerReturning(module, result), project);
		assert.deepEqual(read(Object.fromEntries(entries)), valid);
		for (const unexpected of ['constructor', '__proto__', 'toString']) {
			const changed = Object.fromEntries(entries.map(([key, value]) => [key === 'accepted' ? unexpected : key, value]));
			assert.throws(() => read(changed), /keys must be exactly accepted, contractVersion,/u);
		}
	});
});

test('rejected project diagnostics must fit the source identified by their path', async () => {
	await withGeneratedCompiler((module, input) => {
		const project = focusedProjectInput(input);
		const source = project.sources.find(item => item.path === project.entryPath);
		assert.ok(source);
		const invalid = { ...project, sources: project.sources.map(item => item === source ? { ...item, text: '?' } : item) };
		const result = compileWithProjectCompilerBoundary(module, invalid);
		assert.equal(result.accepted, false);
		const diagnostic = result.diagnostics.find(item => item.sourcePath === source.path);
		assert.ok(diagnostic);
		const altered = { ...diagnostic, span: { ...diagnostic.span, end: { offset: 2, line: 1, column: 3 } } };
		assert.throws(() => compileWithProjectCompilerBoundary(compilerReturning(module, {
			...result, diagnostics: [altered],
		}), invalid), /diagnostic span exceeds/u);
	});
});

test('project result paths cannot escape the request source set', async () => {
	await withGeneratedCompiler((module, input) => {
		const projectInput = focusedProjectInput(input);
		const valid = compileWithProjectCompilerBoundary(module, projectInput);
		const invalidResults = [
			{
				value: {
					...valid,
					emittedModules: valid.emittedModules.map((item, index) => index === 0
						? { ...item, sourcePath: 'src/ghost.virune' }
						: item),
				},
				expected: /\$\.emittedModules sourcePath must identify a request source/u,
			},
			{
				value: {
					...valid,
					dependencies: [{
						modulePath: 'src/ghost.virune',
						sourceKind: 'virune',
						specifier: './helper.virune',
						resolvedPath: 'src/helper.virune',
						typeOnly: false,
						public: false,
					}],
				},
				expected: /\$\.dependencies modulePath must identify a request source/u,
			},
			{
				value: {
					...valid,
					dependencies: [{
						modulePath: 'src/main.virune',
						sourceKind: 'virune',
						specifier: './ghost.virune',
						resolvedPath: 'src/ghost.virune',
						typeOnly: false,
						public: false,
					}],
				},
				expected: /\$\.dependencies resolvedPath must identify a request source/u,
			},
			{
				value: {
					...valid,
					exportedSymbols: [{
						modulePath: 'src/ghost.virune',
						name: 'ghost',
						declarationKind: 'FunctionDeclaration',
					}],
				},
				expected: /\$\.exportedSymbols modulePath must identify a request source/u,
			},
		];
		for (const invalid of invalidResults) {
			assert.throws(
				() => compileWithProjectCompilerBoundary(compilerReturning(module, invalid.value), projectInput),
				invalid.expected,
			);
		}
	});
});

test('fresh project compilation cannot claim cache activity even with balanced counts', async () => {
	await withGeneratedCompiler((module, input) => {
		const request = focusedProjectInput(input);
		const fresh = compileWithProjectCompilerBoundary(module, request);
		assert.equal(fresh.accepted, true);
		for (const change of [
			{ parsedModules: 1, reusedParsedModules: 1 },
			{ checkedModules: 1, reusedCheckedModules: 1 },
			{ reusedEmittedModules: 1 },
			{ invalidatedModules: 1 },
		]) {
			const spoofed = compilerReturning(module, { ...fresh, stats: { ...fresh.stats, ...change } });
			assert.throws(() => compileWithProjectCompilerBoundary(spoofed, request), /fresh project compilation/u);
		}
	});
});

test('accepted project results must report coherent module coverage', async () => {
	await withGeneratedCompiler((module, input) => {
		const projectInput = focusedProjectInput(input);
		const valid = compileWithProjectCompilerBoundary(module, projectInput);
		assert.throws(
			() => compileWithProjectCompilerBoundary(compilerReturning(module, {
				...valid,
				stats: { ...valid.stats, checkedModules: 1 },
			}), projectInput),
			/accepted result must check every request source/u,
		);
		assert.throws(
			() => compileWithProjectCompilerBoundary(compilerReturning(module, {
				...valid,
				stats: { ...valid.stats, checkedModules: 3 },
			}), projectInput),
			/checked and reused checked module counts cannot exceed parsed module counts/u,
		);
		assert.throws(
			() => compileWithProjectCompilerBoundary(compilerReturning(module, {
				...valid,
				stats: { ...valid.stats, invalidatedModules: 3 },
			}), projectInput),
			/invalidatedModules cannot exceed request source count/u,
		);
	});
});

test('the project preview keeps private primitive aliases local to each module', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const helperPath = 'src/helper.virune';
		const entrySource = `import { enabled } from "./helper.virune"

type Local = Int

pub fn main() -> Int {
	let amount: Local = 42
	if enabled() {
		return amount
	}
	return 0
}
`;
		const helperSource = `type Local = Bool

pub fn enabled() -> Bool {
	let value: Local = true
	return value
}
`;
		const request = {
			...input,
			entryPath,
			sources: [
				{ path: entryPath, text: entrySource },
				{ path: helperPath, text: helperSource },
			],
		};
		const legacy = await compileWithLegacyKernel(request);
		const preview = await kernel.compile(request);
		for (const result of [legacy, preview]) {
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			const execution = await executeKernelOutputWithNode(request, result);
			assert.equal(execution.exitCode, 0);
			assert.equal(execution.returnValue, 42);
		}

		const missingAlias = {
			...request,
			sources: [
				{ path: entryPath, text: entrySource.replace('type Local = Int\n\n', '') },
				{ path: helperPath, text: helperSource },
			],
		};
		const legacyRejected = await compileWithLegacyKernel(missingAlias);
		const previewRejected = await kernel.compile(missingAlias);
		for (const result of [legacyRejected, previewRejected]) {
			assert.equal(result.accepted, false, JSON.stringify(result.diagnostics));
			assert.ok(result.diagnostics.some(diagnostic => diagnostic.sourcePath === entryPath), JSON.stringify(result.diagnostics));
		}
		assert.deepEqual(previewRejected.emittedModules, []);
	});
});

test('the project preview checks and emits a field with a preceding local record type', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const source = `record Amount {
	value: Int
}
record Order {
	amount: Amount
}
pub fn main() -> Int {
	let order = Order { amount: Amount { value: 42 } }
	return order.amount.value
}
`;
		const request = (text: string): ProjectInput => ({ ...input, entryPath, sources: [{ path: entryPath, text }] });
		const kernel = createSelfhostProjectKernel(module);
		const valid = request(source);
		const legacy = await compileWithLegacyKernel(valid);
		const preview = await kernel.compile(valid);
		assert.equal(legacy.accepted, true, JSON.stringify(legacy.diagnostics));
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		assert.deepEqual(preview.emittedModules, legacy.emittedModules);
		const execution = await executeKernelOutputWithNode(valid, preview);
		assert.equal(execution.exitCode, 0);
		assert.equal(execution.returnValue, 42);

		const unusedResult = source.replace('return order.amount.value', 'return 0');
		const wrongPrimitive = unusedResult.replace('amount: Amount { value: 42 }', 'amount: false');
		const wrongRecord = unusedResult.replace('record Order {', 'record Other {\n\tvalue: Int\n}\nrecord Order {')
			.replace('amount: Amount { value: 42 }', 'amount: Other { value: 42 }');
		for (const text of [wrongPrimitive, wrongRecord]) {
			const rejected = await kernel.compile(request(text));
			const reference = await compileWithLegacyKernel(request(text));
			assert.equal(reference.accepted, false);
			assert.equal(rejected.accepted, false, text);
			assert.deepEqual(rejected.diagnostics.map(({ code, message }) => [code, message]),
				reference.diagnostics.map(({ code, message }) => [code, message]));
			assert.deepEqual(rejected.emittedModules, []);
		}
	});
});

test('project preview rejects duplicate type declarations before emission without sharing names across modules', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helperPath = 'src/helper.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const duplicate of ['record Marker {}', 'enum Marker { Value }', 'type Marker = Int']) {
			const text = `record Marker {}\n${duplicate}\npub fn main() -> Int => 42\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			assert.equal(stable.accepted, false);
			assert.equal(preview.accepted, false);
			assert.ok(stable.diagnostics.some(item => item.code === 'L1001' && item.message === 'Duplicate type name Marker'));
			assert.deepEqual(preview.diagnostics.map(({ code, message, sourcePath }) => [code, message, sourcePath]),
				[['L1001', 'Duplicate type name Marker', entryPath]]);
			assert.deepEqual(preview.emittedModules, []);
		}

		const independent = {
			...input,
			entryPath,
			sources: [
				{ path: entryPath, text: 'import { answer } from "./helper.virune"\nrecord Marker {}\npub fn main() -> Int => answer()\n' },
				{ path: helperPath, text: 'record Marker {}\npub fn answer() -> Int => 42\n' },
			],
		};
		const stable = await compileWithLegacyKernel(independent);
		const preview = await kernel.compile(independent);
		assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		assert.equal((await executeKernelOutputWithNode(independent, preview)).returnValue, 42);
	});
});

test('project preview rejects declarations that replace predeclared data types', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const [declaration, name] of [
			['record Unknown { value: Int }', 'Unknown'],
			['record JsError {}', 'JsError'],
			['enum ByteOrder { Only }', 'ByteOrder'],
		]) {
			const text = `${declaration}\npub fn main() -> Int => 42\n`;
			const request = { ...input, entryPath: path, sources: [{ path, text }] };
			const stable = await compileWithLegacyKernel(request);
			assert.ok(stable.diagnostics.some(item => item.code === 'L1001' && item.message === `Duplicate type name ${name}`));
			const preview = await kernel.compile(request);
			assert.equal(preview.accepted, false, name);
			assert.deepEqual(preview.diagnostics.map(({ code, message, sourcePath }) => [code, message, sourcePath]),
				[['L1001', `Duplicate type name ${name}`, path]]);
			assert.equal(preview.diagnostics[0]?.span?.start.offset, 0);
			assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('project preview rejects data declarations that collide with built-in values', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const request = (declaration: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [{ path, text: `${declaration}\npub fn main() -> Int => 42\n` }],
		});
		const kernel = createSelfhostProjectKernel(module);
		for (const [declaration, name] of [
			['record Result<T> {}', 'Result'],
			['enum Stream { End }', 'Stream'],
			['record Console {}', 'Console'],
			['type List = Int', 'List'],
		] as const) {
			const project = request(declaration);
			const message = `Name ${name} is already defined`;
			const stable = await compileWithLegacyKernel(project);
			assert.equal(stable.accepted, false);
			assert.ok(stable.diagnostics.some(item => item.code === 'L1002' && item.message === message));
			const preview = await kernel.compile(project);
			assert.equal(preview.accepted, false, name);
			assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]), [['L1002', message, path]]);
			assert.equal(preview.diagnostics[0]?.span.start.offset, 0);
			assert.deepEqual(preview.emittedModules, []);
		}

		const valid = request('record ResultValue<T> { value: T }');
		const preview = await kernel.compile(valid);
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		assert.equal((await executeKernelOutputWithNode(valid, preview)).returnValue, 42);
	});
});

test('project preview rejects a repeated field in an unused record declaration', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const duplicate = 'record Invoice {\n value: Int\n value: Int\n}\npub fn main() -> Int => 42\n';
		const request = (text: string): ProjectInput => ({ ...input, entryPath: path, sources: [{ path, text }] });
		const legacy = await compileWithLegacyKernel(request(duplicate));
		const preview = await kernel.compile(request(duplicate));
		assert.equal(legacy.accepted, false);
		assert.ok(legacy.diagnostics.some(item => item.code === 'L1003' && item.message === 'Duplicate field value'));
		assert.equal(preview.accepted, false);
		assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath, item.span.start.line]),
			[['L1003', 'Duplicate field value', path, 3]]);
		assert.deepEqual(preview.emittedModules, []);

		const separate = request('record Invoice {\n value: Int\n}\nrecord Receipt {\n value: Int\n}\npub fn main() -> Int => 42\n');
		const result = await kernel.compile(separate);
		assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
		assert.equal((await executeKernelOutputWithNode(separate, result)).returnValue, 42);
	});
});

test('project preview validates record field names in a module-local type scope', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (declarations: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [{ path, text: declarations + '\npub fn main() -> Int => 42\n' }],
		});
		const invalid = request('record Box { value: List<Missing>? }\nrecord Other<Missing> { value: Missing }');
		const stable = await compileWithLegacyKernel(invalid);
		const preview = await kernel.compile(invalid);
		assert.equal(stable.accepted, false);
		assert.ok(stable.diagnostics.some(item => item.code === 'L2040' && item.message === 'Unknown type Missing'));
		assert.equal(preview.accepted, false);
		assert.deepEqual(preview.diagnostics.map(({ code, message, sourcePath }) => [code, message, sourcePath]),
			[['L2040', 'Unknown type Missing', path]]);
		assert.deepEqual(preview.emittedModules, []);

		const invalidScope = request('record Box { value: Missing }\nrecord Box {}');
		const rejectedScope = await kernel.compile(invalidScope);
		assert.equal(rejectedScope.accepted, false);
		assert.deepEqual(rejectedScope.diagnostics.map(item => item.code), ['L1001']);

		const valid = request('record Box<T> { value: List<T>? }\nrecord Before { after: After }\nrecord After { value: UInt64 }');
		const stableValid = await compileWithLegacyKernel(valid);
		const previewValid = await kernel.compile(valid);
		assert.equal(stableValid.accepted, true, JSON.stringify(stableValid.diagnostics));
		assert.equal(previewValid.accepted, true, JSON.stringify(previewValid.diagnostics));
		assert.equal((await executeKernelOutputWithNode(valid, previewValid)).returnValue, 42);
	});
});

test('project preview checks built-in type argument counts in unused record fields', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (fieldType: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [{ path, text: `record Box { value: ${fieldType} }\npub fn main() -> Int => 42\n` }],
		});
		for (const [type, message] of [
			['List', 'List expects 1 type arguments, received 0'],
			['Option<Result<Int>>', 'Result expects 2 type arguments, received 1'],
			['Map<Int, Int, Int>', 'Map expects 2 type arguments, received 3'],
		] as const) {
			const invalid = request(type);
			const stable = await compileWithLegacyKernel(invalid);
			const preview = await kernel.compile(invalid);
			assert.equal(stable.accepted, false);
			assert.ok(stable.diagnostics.some(item => item.code === 'L2041' && item.message === message));
			assert.equal(preview.accepted, false, type);
			assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]), [['L2041', message, path]]);
			assert.deepEqual(preview.emittedModules, []);
		}

		const valid = request('Option<Result<Int, List<String>>>');
		const stable = await compileWithLegacyKernel(valid);
		const preview = await kernel.compile(valid);
		assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		assert.equal((await executeKernelOutputWithNode(valid, preview)).returnValue, 42);
	});
});

test('project preview checks built-in record field arity in modules with imports', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (fieldType: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [
				{ path, text: `import { answer } from "./helper.virune"\nrecord Box { value: ${fieldType} }\npub fn main() -> Int => answer()\n` },
				{ path: 'src/helper.virune', text: 'pub fn answer() -> Int => 42\n' },
			],
		});
		const invalid = request('Option<Result<Int>>');
		const stable = await compileWithLegacyKernel(invalid);
		const message = 'Result expects 2 type arguments, received 1';
		assert.equal(stable.accepted, false);
		assert.ok(stable.diagnostics.some(item => item.code === 'L2041' && item.message === message));
		const preview = await kernel.compile(invalid);
		assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]), [['L2041', message, path]]);
		assert.equal(preview.accepted, false);
		assert.deepEqual(preview.emittedModules, []);

		const valid = request('Option<Result<Int, String>>');
		const stableValid = await compileWithLegacyKernel(valid);
		const previewValid = await kernel.compile(valid);
		assert.equal(stableValid.accepted, true, JSON.stringify(stableValid.diagnostics));
		assert.equal(previewValid.accepted, true, JSON.stringify(previewValid.diagnostics));
		assert.equal((await executeKernelOutputWithNode(valid, previewValid)).returnValue, 42);
	});
});

test('project preview reports builtin type argument errors before alias lowering', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (alias: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [{ path, text: alias + '\npub fn main() -> Int => 42\n' }],
		});
		const invalid = request('type Bad = Result<Int>');
		const stable = await compileWithLegacyKernel(invalid);
		const preview = await kernel.compile(invalid);
		const message = 'Result expects 2 type arguments, received 1';
		assert.equal(stable.accepted, false);
		assert.ok(stable.diagnostics.some(item => item.code === 'L2041' && item.message === message));
		assert.equal(preview.accepted, false);
		assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]), [['L2041', message, path]]);
		assert.deepEqual(preview.emittedModules, []);

		const unsupported = request('type Good = Result<Int, String>');
		assert.equal((await compileWithLegacyKernel(unsupported)).accepted, true);
		const rejected = await kernel.compile(unsupported);
		assert.deepEqual(rejected.diagnostics.map(item => item.code), ['SHP3310']);
		assert.deepEqual(rejected.emittedModules, []);

		const primitive = request('type Count = Int');
		const accepted = await kernel.compile(primitive);
		assert.equal(accepted.accepted, true, JSON.stringify(accepted.diagnostics));
		assert.equal((await executeKernelOutputWithNode(primitive, accepted)).returnValue, 42);
	});
});

test('private record aliases bind fields by declaration across revisions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('private-record-alias', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const imported of [false, true]) {
			for (const change of ['valid', 'field', 'unknown', 'nominal', 'valid']) {
				const provider = 'record Item { value: ' + (change === 'field' ? 'String' : 'Int') + ' }\n';
				const target = imported ? 'Local' : 'Item';
				const text = (imported ? 'import { Item as Local } from "./model.virune"\n' : '')
					+ 'type Alias = ' + target + '\n' + (imported ? '' : provider)
					+ 'record Other { value: Int }\n'
					+ 'fn read(item: Alias) -> Int => item.' + (change === 'unknown' ? 'missing' : 'value') + '\n'
					+ 'pub fn main() -> Int => read(' + (change === 'nominal' ? 'Other' : target)
					+ ' { value: ' + (change === 'field' ? '"x"' : '42') + ' })\n';
				const request = { ...input, entryPath, sources: [
					{ path: entryPath, text },
					...(imported ? [{ path: 'src/model.virune', text: 'pub ' + provider }] : []),
				] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = await kernel.compile(request);
				const checked = projectCompilerResultToKernelOutput(session.compile(request));
				assert.equal(stable.accepted, change === 'valid', text);
				assert.equal(fresh.accepted, stable.accepted, text);
				assert.equal(checked.accepted, stable.accepted, text);
				assert.deepEqual(checked.diagnostics, fresh.diagnostics);
				assert.deepEqual(checked.emittedModules, fresh.emittedModules);
				assert.deepEqual(fresh.diagnostics.map(item => item.code), stable.diagnostics.map(item => item.code));
				if (!stable.accepted) assert.deepEqual(checked.emittedModules, []);
				else assert.equal((await executeKernelOutputWithNode(request, checked)).returnValue, 42);
			}
		}
	});
});


test('project preview reports unresolved alias targets without mislabeling forward or imported types', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (declarations: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [{ path, text: declarations + '\npub fn main() -> Int => 42\n' }],
		});
		for (const target of ['List<Int, String>', 'List<Int, String>?']) {
			const invalid = request('type Broken = ' + target);
			const stable = await compileWithLegacyKernel(invalid);
			const preview = await kernel.compile(invalid);
			assert.deepEqual(stable.diagnostics.map(item => item.code), ['L2041']);
			assert.deepEqual(preview.diagnostics, stable.diagnostics, target);
			assert.deepEqual(preview.emittedModules, []);
		}
		for (const prefix of ['', '//! 😀\r\n']) {
			for (const target of ['Missing', 'List<Missing>', 'Missing?', 'List<Missing?>', 'Missing<Int>', 'Missing<Bool>?']) {
				const invalid = request(prefix + 'type Broken = ' + target);
				const stable = await compileWithLegacyKernel(invalid);
				const preview = await kernel.compile(invalid);
				const expected = [['L2040', 'Unknown type Missing', path]];
				assert.equal(stable.accepted, false);
				assert.equal(preview.accepted, false);
				assert.deepEqual(stable.diagnostics.map(item => [item.code, item.message, item.sourcePath]), expected);
				assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]), expected);
				assert.deepEqual(preview.diagnostics, stable.diagnostics, target);
				assert.deepEqual(preview.emittedModules, []);
			}
		}

		const forward = request('type Valid = Later\nrecord Later { value: Int }');
		const imported = request('import { Remote } from "./helper.virune"\ntype Valid = Remote');
		for (const valid of [forward, {
			...imported,
			sources: [...imported.sources, { path: 'src/helper.virune', text: 'pub record Remote { value: Int }\n' }],
		}]) {
			const stable = await compileWithLegacyKernel(valid);
			const preview = await kernel.compile(valid);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			assert.equal(preview.accepted, stable.accepted, JSON.stringify(preview.diagnostics));
			assert.deepEqual(preview.diagnostics, stable.diagnostics);
			assert.deepEqual(preview.emittedModules.map(item => item.sourcePath).sort(), stable.emittedModules.map(item => item.sourcePath).sort());
			assert.equal((await executeKernelOutputWithNode(valid, preview)).returnValue, 42);
		}
	});
});

test('record fields and enum payloads resolve nested annotations in their declaration scope', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('annotation-resolution', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		for (const container of ['record Box<T> { value: TYPE }', 'enum Box<T> { Item(T, TYPE) }']) {
			for (const annotation of ['List<T?>', 'List<Missing?>', 'Missing<Int>?', 'Result<Int>?', 'List<Result<Int>?>', 'List<Later?>', 'List<T?>']) {
				const text = '//! 🎲\r\n' + container.replace('TYPE', annotation) + '\nrecord Later { id: Int }\npub fn main() -> Int => 42\n';
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = await kernel.compile(request);
				const warm = projectCompilerResultToKernelOutput(session.compile(request));
				assert.equal(stable.accepted, !annotation.includes('Missing') && !annotation.includes('Result'), text);
				for (const actual of [fresh, warm]) {
					assert.equal(actual.accepted, stable.accepted, text);
					assert.deepEqual(actual.diagnostics, stable.diagnostics, text);
					if (!stable.accepted) assert.deepEqual(actual.emittedModules, []);
				}
				assert.deepEqual(warm.emittedModules, fresh.emittedModules);
			}
		}
	});
});

test('project preview validates built-in type arguments in unused enum payloads', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (payload: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [
				{ path: 'src/helper.virune', text: 'pub fn answer() -> Int => 42\n' },
				{ path, text: `import { answer } from "./helper.virune"\nenum Shape { Box(Int, Option<${payload}>) }\npub fn main() -> Int => answer()\n` },
			],
		});
		const invalid = request('Result<Int>');
		const message = 'Result expects 2 type arguments, received 1';
		const stable = await compileWithLegacyKernel(invalid);
		assert.equal(stable.accepted, false);
		assert.ok(stable.diagnostics.some(item => item.code === 'L2041' && item.message === message));
		const preview = await kernel.compile(invalid);
		assert.equal(preview.accepted, false);
		assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]), [['L2041', message, path]]);
		assert.deepEqual(preview.emittedModules, []);

		const valid = request('Result<Int, String>');
		assert.equal((await compileWithLegacyKernel(valid)).accepted, true);
		const accepted = await kernel.compile(valid);
		assert.equal(accepted.accepted, true, JSON.stringify(accepted.diagnostics));
		assert.equal((await executeKernelOutputWithNode(valid, accepted)).returnValue, 42);
	});
});

test('project preview validates explicit type arguments of module-local records', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (outer: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [{ path, text: `record Pair<A, B> { left: A, right: B }\n${outer}\npub fn main() -> Int => 42\n` }],
		});
		const invalid = request('record Outer { value: Pair<Int> }');
		const message = 'Pair expects 2 type arguments, received 1';
		const stable = await compileWithLegacyKernel(invalid);
		assert.equal(stable.accepted, false);
		assert.ok(stable.diagnostics.some(item => item.code === 'L2041' && item.message === message));
		const preview = await kernel.compile(invalid);
		assert.equal(preview.accepted, false);
		assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]), [['L2041', message, path]]);
		assert.deepEqual(preview.emittedModules, []);

		for (const declaration of [
			'record Outer { value: Pair<Int, String> }',
			'record Outer { value: Pair }',
			'record Outer<Pair> { value: Pair<Int> }',
		]) {
			const valid = request(declaration);
			assert.equal((await compileWithLegacyKernel(valid)).accepted, true, declaration);
			const accepted = await kernel.compile(valid);
			assert.equal(accepted.accepted, true, JSON.stringify(accepted.diagnostics));
			assert.equal((await executeKernelOutputWithNode(valid, accepted)).returnValue, 42);
		}
	});
});

test('project preview checks explicit local record arity in an unused enum payload', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (declaration: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [{ path, text: `${declaration}\nrecord Pair<A, B> { left: A, right: B }\npub fn main() -> Int => 42\n` }],
		});
		const invalid = request('enum Outer { Value(Option<Pair<Int>>) }');
		const message = 'Pair expects 2 type arguments, received 1';
		const stable = await compileWithLegacyKernel(invalid);
		assert.equal(stable.accepted, false);
		assert.ok(stable.diagnostics.some(item => item.code === 'L2041' && item.message === message));
		const preview = await kernel.compile(invalid);
		assert.equal(preview.accepted, false);
		assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]), [['L2041', message, path]]);
		assert.deepEqual(preview.emittedModules, []);

		for (const declaration of [
			'enum Outer { Value(Option<Pair<Int, String>>) }',
			'enum Outer { Value(Pair) }',
			'enum Outer<Pair> { Value(Pair<Int>) }',
		]) {
			const valid = request(declaration);
			assert.equal((await compileWithLegacyKernel(valid)).accepted, true, declaration);
			const accepted = await kernel.compile(valid);
			assert.equal(accepted.accepted, true, JSON.stringify(accepted.diagnostics));
			assert.equal((await executeKernelOutputWithNode(valid, accepted)).returnValue, 42);
		}
	});
});

test('project preview rejects repeated variants within an unused enum', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (declarations: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [{ path, text: `${declarations}\npub fn main() -> Int => 42\n` }],
		});
		for (const declaration of [
			'enum Choice { Item, Item }',
			'enum Choice { Item(Int), Item(String) }',
		]) {
			const invalid = request(declaration);
			const stable = await compileWithLegacyKernel(invalid);
			assert.equal(stable.accepted, false);
			const preview = await kernel.compile(invalid);
			assert.equal(preview.accepted, false);
			const identity = (item: typeof preview.diagnostics[number]) => [item.code, item.message, item.sourcePath];
			const expected = [
				['L1004', 'Duplicate enum variant Item', path],
				['L1005', 'Name Item is already defined', path],
			];
			assert.deepEqual(stable.diagnostics.map(identity), expected);
			assert.deepEqual(preview.diagnostics.map(identity), expected);
			assert.equal(preview.diagnostics[0]?.span.start.offset, declaration.lastIndexOf('Item'));
			assert.deepEqual(preview.emittedModules, []);
		}
		const valid = request('enum Choice { Empty, Item(Int) }');
		assert.equal((await compileWithLegacyKernel(valid)).accepted, true);
		const accepted = await kernel.compile(valid);
		assert.equal(accepted.accepted, true, JSON.stringify(accepted.diagnostics));
		assert.equal((await executeKernelOutputWithNode(valid, accepted)).returnValue, 42);
	});
});

test('project preview rejects the same constructor name across enums in one module', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const declarations = 'enum One { Shared }\nenum Two { Shared(Int) }';
		const invalid: ProjectInput = {
			...input,
			entryPath: path,
			sources: [{ path, text: declarations + '\npub fn main() -> Int => 42\n' }],
		};
		const stable = await compileWithLegacyKernel(invalid);
		const preview = await kernel.compile(invalid);
		assert.equal(stable.accepted, false);
		assert.equal(preview.accepted, false);
		const expected = [['L1005', 'Name Shared is already defined', path]];
		assert.deepEqual(stable.diagnostics.map(item => [item.code, item.message, item.sourcePath]), expected);
		assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]), expected);
		assert.equal(preview.diagnostics[0]?.span.start.offset, declarations.lastIndexOf('Shared'));
		assert.deepEqual(preview.emittedModules, []);

		const separateModules: ProjectInput = {
			...input,
			entryPath: path,
			sources: [
				{ path: 'src/helper.virune', text: 'enum One { Shared }\npub fn answer() -> Int => 42\n' },
				{ path, text: 'import { answer } from "./helper.virune"\nenum Two { Shared(Int) }\npub fn main() -> Int => answer()\n' },
			],
		};
		assert.equal((await compileWithLegacyKernel(separateModules)).accepted, true);
		const accepted = await kernel.compile(separateModules);
		assert.equal(accepted.accepted, true, JSON.stringify(accepted.diagnostics));
		assert.equal(accepted.emittedModules.length, 2);
		assert.equal((await executeKernelOutputWithNode(separateModules, accepted)).returnValue, 42);
	});
});

test('project preview rejects enum variants colliding with predeclared values, not type-only names', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (names: string): ProjectInput => ({
			...input,
			entryPath: path,
			sources: [{ path, text: `enum Choice { ${names} }\npub fn main() -> Int => 42\n` }],
		});
		const names = ['Some', 'Console', 'List', 'Unit', 'Int', 'ByteOrder', 'UInt64'];
		const invalid = request(names.join(', '));
		const expected = names.flatMap(name => [
			['L1004', `Duplicate enum variant ${name}`, path],
			['L1005', `Name ${name} is already defined`, path],
		]).sort();
		const stable = await compileWithLegacyKernel(invalid);
		assert.equal(stable.accepted, false);
		assert.deepEqual(stable.diagnostics.map(item => [item.code, item.message, item.sourcePath]).sort(), expected);
		const preview = await kernel.compile(invalid);
		assert.equal(preview.accepted, false);
		assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]).sort(), expected);
		assert.deepEqual(preview.emittedModules, []);

		const valid = request('Bool, Unknown, Other');
		assert.equal((await compileWithLegacyKernel(valid)).accepted, true);
		const accepted = await kernel.compile(valid);
		assert.equal(accepted.accepted, true, JSON.stringify(accepted.diagnostics));
		assert.equal((await executeKernelOutputWithNode(valid, accepted)).returnValue, 42);
	});
});

test('project preview rejects values colliding with local data declarations before checking exports', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const cases = [
			'record RowData { value: Int }\nfn RowData() -> Int => 0',
			'fn RowData() -> Int => 0\nrecord RowData { value: Int }',
			'enum RowData { Item }\nfn RowData() -> Int => 0',
			'record RowData { value: Int }\nlet RowData: Int = 0',
			'pub record RowData { value: Int }\npub fn RowData() -> Int => 0',
			'pub fn RowData() -> Int => 0\npub record RowData { value: Int }',
		];
		for (const declarations of cases) {
			const request: ProjectInput = {
				...input,
				entryPath: path,
				sources: [{ path, text: declarations + '\npub fn main() -> Int => 42\n' }],
			};
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			const diagnostics = (result: typeof preview) => result.diagnostics.map(
				item => [item.code, item.message, item.sourcePath],
			);
			const expected = [['L1005', 'Name RowData is already defined', path]];
			assert.deepEqual(diagnostics(stable), expected, declarations);
			assert.deepEqual(diagnostics(preview), expected, declarations);
			assert.equal(preview.accepted, false);
			assert.deepEqual(preview.emittedModules, []);
		}
		const withMissingImport = await kernel.compile({
			...input,
			entryPath: path,
			sources: [{ path, text: 'import { item } from "./missing.virune"\n' + cases[0] + '\npub fn main() -> Int => 42\n' }],
		});
		assert.deepEqual(withMissingImport.diagnostics.map(item => item.code), ['SHP2104']);
	});
});

test('project preview diagnoses repeated local function names without returning duplicate export evidence', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const cases = [
			'pub fn answer() -> Int => 1\npub fn answer() -> Int => 2',
			'fn answer() -> Int => 1\nfn answer() -> Int => 2',
		];
		for (const [index, declarations] of cases.entries()) {
			const request: ProjectInput = {
				...input,
				entryPath: path,
				sources: [{ path, text: declarations + '\npub fn main() -> Int => 42\n' }],
			};
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			const identity = (result: typeof preview) => result.diagnostics.map(
				item => [item.code, item.message, item.sourcePath],
			);
			const diagnostics = [['L1005', 'Name answer is already defined', path]];
			assert.deepEqual(identity(stable), diagnostics);
			assert.deepEqual(identity(preview), diagnostics);
			assert.equal(preview.accepted, false);
			assert.deepEqual(preview.emittedModules, []);
			assert.equal(preview.diagnostics[0]?.span.start.offset, declarations.indexOf('\n') + 1);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual(result.exportedSymbols.map(symbol => symbol.name), index === 0 ? ['answer', 'main'] : ['main']);
		}
		const missingImport = await kernel.compile({
			...input,
			entryPath: path,
			sources: [{ path, text: 'import { item } from "./missing.virune"\n' + cases[0] + '\npub fn main() -> Int => 42\n' }],
		});
		assert.deepEqual(missingImport.diagnostics.map(item => item.code), ['SHP2104']);
		const request = focusedProjectInput(input);
		const valid = compileWithProjectCompilerBoundary(module, request);
		const symbol = { modulePath: path, name: 'answer', declarationKind: 'FunctionDeclaration' };
		assert.throws(
			() => compileWithProjectCompilerBoundary(compilerReturning(module, { ...valid, exportedSymbols: [symbol, symbol] }), request),
			/exportedSymbols must be unique/u,
		);
	});
});

test('project preview rejects enum variant collisions with local declarations', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const cases = [
			{ declarations: 'fn Item() -> Int => 0\nenum Shape { Item }', codes: ['L1005'] },
			{ declarations: 'enum Shape { Item }\nfn Item() -> Int => 0', codes: ['L1005'] },
			{ declarations: 'record Item { value: Int }\nenum Shape { Item }', codes: ['L1004', 'L1005'] },
			{ declarations: 'enum Item { Item }', codes: ['L1004', 'L1005'] },
			{ declarations: 'enum Item { Other }\nenum Shape { Item }', codes: ['L1004', 'L1005'] },
		];
		for (const { declarations, codes } of cases) {
			const request: ProjectInput = {
				...input, entryPath: path,
				sources: [{ path, text: declarations + '\npub fn main() -> Int => 42\n' }],
			};
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			const expected = codes.map(code => [
				code, code === 'L1004' ? 'Duplicate enum variant Item' : 'Name Item is already defined', path,
			]);
			assert.equal(stable.accepted, false, declarations);
			assert.equal(preview.accepted, false, declarations);
			assert.deepEqual(stable.diagnostics.map(item => [item.code, item.message, item.sourcePath]).sort(), expected);
			assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]).sort(), expected);
			const variantOffset = declarations.indexOf('{ Item }') + 2;
			for (const diagnostic of preview.diagnostics) assert.equal(diagnostic.span.start.offset, variantOffset);
			assert.deepEqual(preview.emittedModules, []);
		}
		const allowed: ProjectInput = {
			...input, entryPath: path,
			sources: [
				{ path: 'src/helper.virune', text: 'pub fn Item() -> Int => 42\npub fn answer() -> Int => Item()\n' },
				{ path, text: 'import { answer } from "./helper.virune"\nenum Shape { Item }\npub fn main() -> Int => answer()\n' },
			],
		};
		assert.equal((await compileWithLegacyKernel(allowed)).accepted, true);
		const preview = await kernel.compile(allowed);
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		assert.equal((await executeKernelOutputWithNode(allowed, preview)).returnValue, 42);
	});
});

test('project boundary retains distinct type and value imports of one module', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const project: ProjectInput = {
			...input, entryPath: path,
			sources: [
				{ path: 'src/helper.virune', text: 'pub record Pair { value: Int }\npub fn answer() -> Int => 42\n' },
				{ path, text: 'import type { Pair } from "./helper.virune"\nimport { answer } from "./helper.virune"\npub fn main() -> Int => answer()\n' },
			],
		};
		const stable = await compileWithLegacyKernel(project);
		assert.equal(stable.accepted, true);
		const preview = compileWithProjectCompilerBoundary(module, project);
		assert.deepEqual(preview.dependencies, stable.dependencies);
		assert.equal(preview.accepted, stable.accepted, JSON.stringify(preview.diagnostics));
		assert.deepEqual(preview.diagnostics, []);
		const entry = preview.emittedModules.find(item => item.sourcePath === path);
		assert.ok(entry);
		assert.doesNotMatch(entry.code, /\bPair\b/u);
		const output = projectCompilerResultToKernelOutput(preview);
		assert.equal((await executeKernelOutputWithNode(project, output)).returnValue, 42);
	});
});

test('project resolves relative dot segments without changing import evidence or inferring a target', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const entry = 'pub fn main() -> Int => helper()\n';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('canonical-relative-lookup', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const cases = [
			['./helper.virune', 'src/helper.virune', 42],
			['././helper.virune', 'src/helper.virune', 42],
			['./sub/../helper.virune', 'src/helper.virune', 42],
			['./sub/./other.virune', 'src/sub/other.virune', 12],
			['./helper', null, null],
			['./sub', null, null],
			['././absent.virune', null, null],
			['./helper.virune', 'src/helper.virune', 42],
		] as const;
		for (const [specifier, resolvedPath, expected] of cases) {
			const request: ProjectInput = {
				...input,
				entryPath: path,
				sources: [
					{ path, text: 'import { helper } from ' + JSON.stringify(specifier) + '\n' + entry },
					{ path: 'src/helper.virune', text: 'pub fn helper() -> Int => 42\n' },
					{ path: 'src/sub/other.virune', text: 'pub fn helper() -> Int => 12\n' },
					{ path: 'src/sub/index.virune', text: 'pub fn helper() -> Int => 99\n' },
				],
			};
			const stable = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(compiler, request);
			const warm = session.compile(request);
			assert.deepEqual(warm.diagnostics, fresh.diagnostics, specifier);
			assert.deepEqual(warm.dependencies, fresh.dependencies, specifier);
			assert.deepEqual(warm.emittedModules, fresh.emittedModules, specifier);
			assert.equal(stable.accepted, expected !== null);
			assert.equal(fresh.accepted, stable.accepted, specifier);
			assert.deepEqual(fresh.dependencies.map(dependency => [dependency.specifier, dependency.resolvedPath]), [[specifier, resolvedPath]]);
			if (expected === null) {
				assert.deepEqual(fresh.diagnostics.map(item => item.code), ['SHP2104']);
				assert.deepEqual(fresh.emittedModules, []);
			} else {
				assert.deepEqual(fresh.dependencies, stable.dependencies);
				assert.equal((await executeKernelOutputWithNode(request, stable)).returnValue, expected, specifier);
				assert.equal((await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(fresh))).returnValue, expected, specifier);
			}
		}
		// Preserve the existing unsupported spellings and linker diagnostics.
		for (const specifier of ['./sub//other.virune', './sub/']) {
			const request: ProjectInput = {
				...input,
				entryPath: path,
				sources: [
					{ path, text: 'import { helper } from ' + JSON.stringify(specifier) + '\n' + entry },
					{ path: 'src/sub/other.virune', text: 'pub fn helper() -> Int => 12\n' },
					{ path: 'src/sub/index.virune', text: 'pub fn helper() -> Int => 99\n' },
				],
			};
			const fresh = compileWithProjectCompilerBoundary(compiler, request);
			const warm = session.compile(request);
			assert.equal(fresh.accepted, false);
			assert.deepEqual(fresh.diagnostics.map(item => item.code), ['SHP2104']);
			assert.deepEqual(fresh.dependencies.map(item => [item.specifier, item.resolvedPath]), [[specifier, null]]);
			assert.deepEqual(fresh.emittedModules, []);
			assert.deepEqual(warm.diagnostics, fresh.diagnostics);
			assert.deepEqual(warm.dependencies, fresh.dependencies);
		}
	});
});

test('project boundary still rejects duplicate, unsorted, or conflicting dependency evidence', async () => {
	await withGeneratedCompiler((module, input) => {
		const project = focusedProjectInput(input);
		const valid = compileWithProjectCompilerBoundary(module, project);
		const dependency = {
			modulePath: 'src/main.virune', sourceKind: 'virune', specifier: './helper.virune',
			resolvedPath: 'src/helper.virune', typeOnly: false, public: false,
		};
		const namedType = { ...dependency, typeOnly: true };
		const reexport = { ...dependency, public: true };
		const deliver = (dependencies: readonly unknown[]) =>
			compileWithProjectCompilerBoundary(compilerReturning(module, { ...valid, dependencies }), project);
		assert.deepEqual(deliver([dependency, reexport, namedType]).dependencies, [dependency, reexport, namedType]);
		assert.equal(valid.accepted, true);
		assert.throws(() => deliver([{ ...dependency, resolvedPath: null }]), /unresolved Virune dependency/u);
		assert.throws(() => deliver([{ ...namedType, resolvedPath: namedType.modulePath }]), /self-import/u);
		assert.throws(() => deliver([dependency, dependency]), /dependencies must be unique/u);
		assert.throws(() => deliver([namedType, dependency, namedType]), /dependencies must be unique/u);
		assert.throws(() => deliver([namedType, dependency]), /dependencies must be sorted/u);
		assert.throws(() => deliver([dependency, { ...namedType, resolvedPath: 'src/main.virune' }]), /dependencies disagree on resolvedPath/u);
	});
});

test('project dependencies order prefix specifiers as separate fields', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const project: ProjectInput = {
			...input, entryPath: path,
			sources: [
				{ path: 'src/a.virune', text: 'pub fn a() -> Int => 20\n' },
				{ path: 'src/a.virune-dir/b.virune', text: 'pub fn b() -> Int => 22\n' },
				{ path, text: 'import { b } from "./a.virune-dir/b.virune"\nimport { a } from "./a.virune"\npub fn main() -> Int => a() + b()\n' },
			],
		};
		const stable = await compileWithLegacyKernel(project);
		assert.equal(stable.accepted, true);
		const preview = await createSelfhostProjectKernel(module).compile(project);
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		assert.deepEqual(preview.dependencies, stable.dependencies);
		assert.equal((await executeKernelOutputWithNode(project, preview)).returnValue, 42);
	});
});

test('project preview rejects missing or private named imports even when unused', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const helper = {
			path: 'src/helper.virune',
			text: 'pub\trecord Pair<T> { value: T }\npub\tfn answer() -> Int => 42\nfn secret() -> Int => 0\n',
		};
		for (const [name, binding] of [['Missing', 'Missing'], ['Missing', 'Missing as Alias'], ['secret', 'secret']]) {
			const request: ProjectInput = {
				...input, entryPath: path,
				sources: [helper, { path, text: `import { ${binding} } from "./helper.virune"\npub fn main() -> Int => 42\n` }],
			};
			const expected = [['L4004', `Module ./helper.virune does not export ${name}`, path, 9]];
			const stable = await compileWithLegacyKernel(request);
			assert.equal(stable.accepted, false);
			assert.deepEqual(stable.diagnostics.map(item => [item.code, item.message, item.sourcePath, item.span.start.offset]), expected);
			const preview = await kernel.compile(request);
			assert.equal(preview.accepted, false);
			assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath, item.span.start.offset]), expected);
			assert.deepEqual(preview.emittedModules, []);
		}
		const valid: ProjectInput = {
			...input, entryPath: path,
			sources: [
				helper,
				{ path, text: 'import { Pair as Box, answer as get } from "./helper.virune"\nenum Payload { Value(Box<Int>) }\npub fn main() -> Int => get()\n' },
			],
		};
		const stable = await compileWithLegacyKernel(valid);
		assert.equal(stable.accepted, true);
		const preview = await kernel.compile(valid);
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		assert.deepEqual(new Set(preview.exportedSymbols.map(item => JSON.stringify(item))),
			new Set(stable.exportedSymbols.map(item => JSON.stringify(item))));
		assert.equal((await executeKernelOutputWithNode(valid, preview)).returnValue, 42);
	});
});

const importedArityTargets = [
	{
		kind: 'record',
		name: 'Pair',
		initial: 'pub record Pair<A, B> { left: A, right: B }\n',
		revised: 'pub record Pair<T> { value: T }\n',
	},
	{
		kind: 'enum',
		name: 'Choice',
		initial: 'pub enum Choice<A, B> { Left(A), Right(B) }\n',
		revised: 'pub enum Choice<T> { Item(T) }\n',
	},
] as const;

for (const target of importedArityTargets) {
	test(`project preview checks explicit arity for direct imported ${target.kind} types`, async () => {
		await withGeneratedCompiler(async (module, input) => {
			const path = 'src/main.virune';
			const helper = { path: 'src/helper.virune', text: target.initial };
			const decoy = { path: 'src/decoy.virune', text: target.revised };
			const kernel = createSelfhostProjectKernel(module);
			const request = (declaration: string): ProjectInput => ({
				...input, entryPath: path,
				sources: [
					decoy,
					helper,
					{ path, text: `import { ${target.name} as Other } from "./decoy.virune"\nimport { ${target.name} as Box } from "./helper.virune"\n${declaration}\npub fn main() -> Int => 42\n` },
				],
			});
			const wrong = ['record Outer { value: Box<Int> }', 'enum Outer { Value(List<Box<Int>>) }'];
			const expected = [['L2041', 'Box expects 2 type arguments, received 1', path]];
			for (const declaration of wrong) {
				const input = request(declaration);
				const stable = await compileWithLegacyKernel(input);
				const preview = await kernel.compile(input);
				assert.equal(stable.accepted, false);
				assert.equal(preview.accepted, false, declaration);
				assert.deepEqual(stable.diagnostics.map(item => [item.code, item.message, item.sourcePath]), expected);
				assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath]), expected);
				assert.deepEqual(preview.emittedModules, []);
			}
			const exports = module as GeneratedCompiler & {
				parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
				compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
			};
			const session = createCheckedProjectSession(
				createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
				exports.compileProjectCheckedV1,
			);
			const previouslyValid = request('record Outer { value: Box<Int, String> }');
			assert.equal(session.compile(previouslyValid).accepted, true);
			const revised = {
				...previouslyValid,
				sources: previouslyValid.sources.map(source => source.path === helper.path
					? { ...source, text: target.revised }
					: source),
			};
			const afterRevision = session.compile(revised);
			assert.equal(afterRevision.accepted, false);
			assert.deepEqual(afterRevision.diagnostics.map(item => [item.code, item.message, item.sourcePath]), [
				['L2041', 'Box expects 1 type arguments, received 2', path],
			]);
			assert.deepEqual(afterRevision.diagnostics, compileWithProjectCompilerBoundary(module, revised).diagnostics);
			assert.deepEqual(afterRevision.emittedModules, []);

			for (const declaration of [
				'record Outer { value: Box<Int, String> }',
				'record Outer { value: Box }',
				'record Outer<Box> { value: Box<Int> }',
				'enum Outer<Box> { Value(Box<Int>) }',
				'record Pair<T> { value: T }\nrecord Outer { value: Pair<Int> }',
			]) {
				const input = request(declaration);
				assert.equal((await compileWithLegacyKernel(input)).accepted, true, declaration);
				const preview = await kernel.compile(input);
				assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
				assert.equal((await executeKernelOutputWithNode(input, preview)).returnValue, 42);
			}
		});
	});
}

test('project preview retains explicit local record arities when imports defer annotation checks', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helper = { path: 'src/helper.virune', text: 'pub record Pair<T> { item: T }\npub fn answer() -> Int => 42\n' };
		const request = (bindings: string, declaration: string): ProjectInput => ({
			...input, entryPath,
			sources: [helper, {
				path: entryPath,
				text: `import { ${bindings} } from "./helper.virune"\n${declaration}\n`
					+ 'record Pair<A, B> { left: A, right: B }\nrecord Point {}\npub fn main() -> Int => 42\n',
			}],
		});
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV2, { reuseLoweringParses: true },
		);
		const other = 'Pair as Other';
		const valid = 'record Holder { f: Pair<Int, Bool>, g: Other<Int> }';
		for (const [bindings, declaration, codes] of [
			[other, valid, []],
			[other, 'enum Holder { Value(List<Pair<Int>>) }', ['L2041']],
			[other, 'record Holder { f: Pair<Int>, g: Other<Int, Bool> }', ['L2041', 'L2041']],
			[other, 'enum Holder { Value(Other<Pair<Int>, Bool>) }', ['L2041', 'L2041']],
			['answer', 'record Holder { f: Pair<Int>, g: Point<Int> }', ['L2041', 'L2041']],
			['', 'record Holder { f: Pair<Int> }', ['L2041']],
			[other, 'record Holder { f: Pair<Int> }\nfn bad() -> Int => unknown', ['L2041', 'L1010']],
			[other, 'record Holder<Pair, Other> { a: Pair<Int>, b: Other<Int, Bool> }', []],
			[other, 'record Holder { a: Pair, b: Other }', []],
			[other, valid, []],
		] as const) {
			const project = request(bindings, declaration);
			const stable = await compileWithLegacyKernel(project);
			const cold = compileWithProjectCompilerBoundary(module, project);
			assert.equal(stable.accepted, codes.length === 0, declaration);
			assert.equal(cold.accepted, stable.accepted, declaration);
			assert.deepEqual(cold.diagnostics.map(d => d.code), codes);
			assert.deepEqual(cold.diagnostics.map(d => [d.message, d.sourcePath, d.span.start.offset]),
				stable.diagnostics.map(d => [d.message, d.sourcePath, d.span.start.offset]));
			if (!cold.accepted) assert.deepEqual(cold.emittedModules, []);
			for (let i = 0; i < 2; i++) {
				const warm = session.compile(project);
				assert.deepEqual(warm.diagnostics, cold.diagnostics);
				assert.deepEqual(warm.emittedModules, cold.emittedModules);
				assert.equal(warm.accepted, cold.accepted);
			}
		}
	});
});

test('project preview checks directly imported record literals before reusing checked modules', async () => {
	await withGeneratedCompiler(async (module, buildInput) => {
		const entryPath = 'src/main.virune';
		const helperPath = 'src/helper.virune';
		const helper = 'pub record Item { value: String }\n';
		const kernel = createSelfhostProjectKernel(module);
		const request = (fields: string, target = helper, decoy = 'pub record Item { unused: Int }\n'): ProjectInput => ({
			...buildInput, entryPath,
			sources: [
				{ path: 'src/decoy.virune', text: decoy },
				{ path: helperPath, text: target },
				{ path: entryPath, text: `//! 日本語\nimport { Item as Decoy } from "./decoy.virune"\nimport { Item as Payload } from "./helper.virune"\npub fn main() -> Payload => Payload { ${fields} }\n` },
			],
		});
		const stableValid = request('value: "ok"');
		assert.equal((await compileWithLegacyKernel(stableValid)).accepted, true);
		const previewValid = await kernel.compile(stableValid);
		assert.equal(previewValid.accepted, true, JSON.stringify(previewValid.diagnostics));
		assert.deepEqual((await executeKernelOutputWithNode(stableValid, previewValid)).returnValue, { value: 'ok' });

		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV1,
		);
		assert.equal(session.compile(stableValid).accepted, true);
		assert.equal(session.compile(stableValid).stats.reusedCheckedModules, 3);
		assert.equal(session.compile(request('value: "ok"', helper, 'pub record Item { decoyChanged: Bool }\n')).accepted, true);

		const diagnosticKey = (item: { code: string; message: string; sourcePath?: string | null }) => [item.code, item.message, item.sourcePath];
		const invalid = [
			[request('value: "ok"', 'pub record Item { renamed: String }\n'), ['L2027', 'L2026']],
			[request('value: "ok"', 'pub record Item { value: Int }\n'), ['L2043']],
			[request(''), ['L2027']],
			[request('value: "ok", extra: 5'), ['L2026']],
			[request('value: "ok", value: "duplicate"'), ['L2025']],
		] as const;
		for (const [input, codes] of invalid) {
			const stable = await compileWithLegacyKernel(input);
			const cold = await kernel.compile(input);
			const warm = session.compile(input);
			assert.equal(stable.accepted, false);
			assert.equal(cold.accepted, false);
			assert.equal(warm.accepted, false);
			assert.deepEqual(cold.diagnostics.map(item => item.code), codes);
			assert.deepEqual(cold.diagnostics.map(diagnosticKey), stable.diagnostics.map(diagnosticKey));
			const diagnosticWithSpan = (item: (typeof cold.diagnostics)[number] | (typeof warm.diagnostics)[number]) => [diagnosticKey(item), item.span];
			assert.deepEqual(warm.diagnostics.map(diagnosticWithSpan), cold.diagnostics.map(diagnosticWithSpan));
			assert.deepEqual(warm.emittedModules, []);
			assert.equal(session.compile(stableValid).accepted, true);
		}
	});
});

test('project preview distinguishes supported decimal literals in record entries', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helperPath = 'src/helper.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (fieldType: string, literal: string, imported: boolean): ProjectInput => {
			const declaration = `pub record Item { value: ${fieldType} }\n`;
			const expression = `pub fn main() -> Item => Item { value: ${literal} }\n`;
			return {
				...input, entryPath,
				sources: imported
					? [{ path: helperPath, text: declaration }, { path: entryPath, text: 'import { Item } from "./helper.virune"\n' + expression }]
					: [{ path: entryPath, text: declaration + expression }],
			};
		};
		const cases = [
			{ type: 'Int', literal: '42', value: 42 },
			{ type: 'Float', literal: '42.25', value: 42.25 },
			{ type: 'Float', literal: '42.0', value: 42 },
			{ type: 'Float', literal: '42', error: 'Int cannot be used as Float' },
			{ type: 'Int', literal: '42.25', error: 'Float cannot be used as Int' },
			{ type: 'Int', literal: '42.0', error: 'Float cannot be used as Int' },
			{ type: 'String', literal: '42', error: 'Int cannot be used as String' },
		];
		const diagnosticKey = (item: { code: string; message: string; sourcePath?: string | null }) =>
			[item.code, item.message, item.sourcePath];
		for (const imported of [false, true]) {
			for (const example of cases) {
				const candidate = request(example.type, example.literal, imported);
				const stable = await compileWithLegacyKernel(candidate);
				const preview = await kernel.compile(candidate);
				if (example.error === undefined) {
					assert.equal(stable.accepted, true);
					assert.equal(preview.accepted, true);
					assert.deepEqual((await executeKernelOutputWithNode(candidate, preview)).returnValue, { value: example.value });
				} else {
					const expected = [['L2043', example.error, entryPath]];
					assert.equal(stable.accepted, false);
					assert.equal(preview.accepted, false);
					assert.deepEqual(stable.diagnostics.map(diagnosticKey), expected);
					assert.deepEqual(preview.diagnostics.map(diagnosticKey), expected);
					assert.deepEqual(preview.emittedModules, []);
				}
			}
		}
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV1,
		);
		const original = request('Int', '42', true);
		assert.equal(session.compile(original).accepted, true);
		assert.equal(session.compile(original).stats.reusedCheckedModules, 2);
		const revised = session.compile(request('String', '42', true));
		assert.equal(revised.accepted, false);
		assert.deepEqual(revised.diagnostics.map(diagnosticKey), [['L2043', 'Int cannot be used as String', entryPath]]);
		assert.deepEqual(revised.emittedModules, []);
		assert.equal(session.compile(original).accepted, true);
	});
});

test('project preview retains an independent alias arity error after a duplicate declaration', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const duplicate = '//! 日本語😀\nrecord Duplicate {}\nrecord Duplicate {}\n';
		const checks = [
			{ declarations: 'type Bad = Result<Int>', arityMessages: ['Result expects 2 type arguments, received 1'] },
			{ declarations: 'type Bad = Map<Result<Int>>', arityMessages: [
				'Map expects 2 type arguments, received 1', 'Result expects 2 type arguments, received 1',
			] },
			{ declarations: 'type Good = Int\ntype Good = Result<Int>', arityMessages: [] },
			{ declarations: 'type Good = Result<Int, String>', arityMessages: [] },
		];
		for (const { declarations, arityMessages } of checks) {
			const request: ProjectInput = {
				...input, entryPath,
				sources: [{ path: entryPath, text: `${duplicate}${declarations}\npub fn main() -> Int => 42\n` }],
			};
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			const diagnosticKey = (item: (typeof preview.diagnostics)[number]) => [item.code, item.message, item.sourcePath];
			assert.equal(preview.accepted, false);
			assert.deepEqual(preview.emittedModules, []);
			assert.deepEqual(preview.diagnostics.map(diagnosticKey), stable.diagnostics.map(diagnosticKey));
			assert.deepEqual(preview.diagnostics.filter(item => item.code === 'L2041').map(item => item.message), arityMessages);
			const projectArities = preview.diagnostics.filter(item => item.code === 'L2041');
			const stableArities = stable.diagnostics.filter(item => item.code === 'L2041');
			assert.deepEqual(projectArities.map(item => item.span), stableArities.map(item => item.span));
			const source = request.sources[0]!.text;
			for (const item of preview.diagnostics.filter(item => item.code === 'L2041')) {
				assert.match(source.slice(item.span.start.offset, item.span.end.offset), /^(Map|Result)</);
			}
		}
		for (const imported of [false, true]) {
			const dependency = { path: 'src/helper.virune', text: 'type Bad = Result<Int>\npub fn helper() -> Int => 42\n' };
			const importLine = imported ? 'import { helper } from "./helper.virune"\n' : '';
			const request: ProjectInput = {
				...input, entryPath,
				sources: [dependency, { path: entryPath, text: importLine + 'record Duplicate {}\nrecord Duplicate {}\n' + 'pub fn main() -> Int => 42\n' }],
			};
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			const arityPaths = (result: typeof preview) => result.diagnostics
				.filter(item => item.code === 'L2041').map(item => item.sourcePath);
			assert.deepEqual(arityPaths(stable), imported ? [dependency.path] : []);
			assert.deepEqual(arityPaths(preview), arityPaths(stable));
		}
	});
});

test('duplicate record diagnostics cover the rejected declaration rather than a child or file start', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const cases = [
			{ before: 'record Twin {}\n', rejected: 'record Twin {}', name: 'Twin' },
			{ before: 'record Twin<T> {}\n', rejected: 'record Twin<T> { value: T }', name: 'Twin' },
			{ before: '//! 日本語😀\n', rejected: 'record Unknown {\n    value: Int\n}', name: 'Unknown' },
		];
		for (const { before, rejected, name } of cases) {
			const text = before + rejected + '\n\npub fn main() -> Int => 42\n';
			const request: ProjectInput = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			const key = (result: typeof stable) => result.diagnostics
				.filter(item => item.code === 'L1001').map(item => [item.message, item.sourcePath, item.span]);
			const previewDiagnostic = preview.diagnostics.find(item => item.code === 'L1001');
			assert(previewDiagnostic);
			assert.equal(preview.accepted, false);
			assert.deepEqual(preview.emittedModules, []);
			assert.deepEqual(key(preview), key(stable));
			assert.equal(previewDiagnostic.message, `Duplicate type name ${name}`);
			assert.equal(previewDiagnostic.sourcePath, entryPath);
			assert.equal(previewDiagnostic.span.start.offset, before.length);
			assert.equal(previewDiagnostic.span.end.offset, before.length + rejected.length - 1);
		}
	});
});

test('checked V2 only carries exact-source lowering parses within the accepted session', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helperPath = 'src/helper.virune';
		const main = 'import { value } from "./helper.virune"\npub fn main() -> Int => value()\n';
		const helper = (target: string, value: number) =>
			`type Local = ${target}\npub fn value() -> Int {\n\tlet n: Local = ${value}\n\treturn n\n}\n`;
		const withHelper = (text: string): ProjectInput => ({
			...input, entryPath, sources: [{ path: helperPath, text }, { path: entryPath, text: main }],
		});
		const withoutHelper: ProjectInput = {
			...input, entryPath, sources: [{ path: entryPath, text: 'pub fn main() -> Int => 7\n' }],
		};
		type ParsePacket = { path: string; text: string; aliasesJson: string; parsedJson: string };
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		const requests: ParsePacket[][] = [];
		const offeredChecks: string[][] = [];
		const replies: ParsePacket[][] = [];
		const open = () => createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined), request => {
				const payload = JSON.parse(request) as {
					schema: string; loweringParses: ParsePacket[];
					checks: { path: string; text: string }[];
					frontend: { request: { sources: { path: string; text: string }[] } };
				};
				const current = new Map(payload.frontend.request.sources.map(source => [source.path, source.text]));
				for (const check of payload.checks) assert.equal(check.text, current.get(check.path), check.path);
				offeredChecks.push(payload.checks.map(check => check.path));
				assert.equal(payload.schema, 'virune.selfhost.project-checked.v2');
				requests.push(payload.loweringParses);
				const result = exports.compileProjectCheckedV2(request);
				assert.equal(result.$tag, 'Ok');
				if (result.$tag !== 'Ok') throw new Error('checked V2 did not return a reply');
				const encoded = result.$values[0];
				assert.equal(typeof encoded, 'string');
				if (typeof encoded !== 'string') throw new Error('checked V2 returned a non-string reply');
				replies.push((JSON.parse(encoded) as { loweringParses: ParsePacket[] }).loweringParses);
				return result;
			}, { reuseLoweringParses: true },
		);
		const one = withHelper(helper('Int', 42));
		const two = withHelper(helper('Int', 43));
		const broken = withHelper(helper('UnknownAlias', 43));
		const session = open();
		for (const [request, accepted] of [[one, true], [two, true], [broken, false], [two, true], [withoutHelper, true], [one, true]] as const) {
			const { stats: actualStats, ...actual } = session.compile(request);
			const { stats: freshStats, ...fresh } = compileWithProjectCompilerBoundary(module, request);
			assert.equal(actual.accepted, accepted);
			assert.deepEqual(actual, fresh);
			assert.ok(actualStats.parsedModules <= freshStats.parsedModules);
		}
		assert.deepEqual(offeredChecks[1], [entryPath]);
		assert.deepEqual(offeredChecks[4], []);
		assert.deepEqual(requests.map(packets => packets.map(p => p.path)), [[], [entryPath], [entryPath], [], [], []]);
		assert.deepEqual(replies[0]?.map(p => [p.path, JSON.parse(p.aliasesJson)]), [[helperPath, ['Local', 'Int']], [entryPath, []]]);
		assert.deepEqual(replies[2], []);
		assert.deepEqual(open().compile(one), compileWithProjectCompilerBoundary(module, one));
		assert.deepEqual(requests.at(-1), []);
		let corrupt: ((packet: ParsePacket) => void) | undefined;
		const corrupting = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined), request => {
				assert.deepEqual((JSON.parse(request) as { loweringParses: ParsePacket[] }).loweringParses, []);
				const reply = exports.compileProjectCheckedV2(request);
				if (corrupt === undefined) return reply;
				const encoded = reply.$values[0];
				if (reply.$tag !== 'Ok' || typeof encoded !== 'string') throw new Error('checked V2 did not return a reply');
				const payload = JSON.parse(encoded) as { loweringParses: ParsePacket[] };
				const first = payload.loweringParses[0];
				assert.ok(first);
				corrupt(first);
				return { $tag: 'Ok', $values: [JSON.stringify(payload)] };
			}, { reuseLoweringParses: true },
		);
		for (const shape of [
			null,
			{ tag: 'None', values: [] },
			{ tag: 'Some', values: [] },
			{ tag: 'Some', values: [{ imports: [], functions: [] }, {}] },
			{ tag: 'Some', values: [{ imports: [] }] },
			{ tag: 'Some', values: [{ imports: [], functions: [] }], extra: true },
		]) {
			corrupt = packet => { packet.parsedJson = JSON.stringify({ parsedModule: shape, diagnostics: [] }); };
			assert.throws(() => corrupting.compile(one), /parsedModule/u);
		}
		for (const aliases of [['', 'Int'], ['Local', ''], ['Local']]) {
			corrupt = packet => { packet.aliasesJson = JSON.stringify(aliases); };
			assert.throws(() => corrupting.compile(one), /aliasesJson|alias name\/target pairs/u);
		}
		corrupt = undefined;
		assert.equal(corrupting.compile(one).accepted, true);

		type Reply = { checks: { path: string; checkedJson: string }[]; loweringParses: ParsePacket[] };
		let mutate: ((reply: Reply) => void) | undefined;
		const warm = createCheckedProjectSession(
			createFrontendParseSession('b'.repeat(64), exports.parseFrontendContract, () => undefined), request => {
				const reply = exports.compileProjectCheckedV2(request);
				if (mutate === undefined) return reply;
				const encoded = reply.$values[0];
				if (reply.$tag !== 'Ok' || typeof encoded !== 'string') throw new Error('checked V2 did not return a reply');
				const payload = JSON.parse(encoded) as Reply;
				mutate(payload);
				return { $tag: 'Ok', $values: [JSON.stringify(payload)] };
			}, { reuseLoweringParses: true },
		);
		for (const hirModule of [
			null, {}, { functions: null }, { functions: [], extra: true },
			{ tag: 'None', values: [] },
			{ tag: 'Some', values: [] },
			{ tag: 'Some', values: [{ functions: [] }, {}] },
			{ tag: 'Some', values: [{ functions: [] }], extra: true },
		]) {
			mutate = reply => {
				const packet = reply.checks[0]!;
				packet.checkedJson = JSON.stringify({ hirModule, diagnostics: [], exports: [] });
			};
			assert.throws(() => warm.compile(one), /hirModule/u);
		}
		mutate = reply => {
			const packet = reply.checks[0]!;
			packet.checkedJson = JSON.stringify({ hirModule: null, diagnostics: [{}], exports: [] });
		};
		assert.throws(() => warm.compile(one), /accepted project/u);
		mutate = undefined;
		assert.equal(warm.compile(one).accepted, true);
		mutate = reply => {
			const packet = reply.checks.find(item => item.path === entryPath);
			assert.ok(packet);
			packet.checkedJson += ' ';
		};
		assert.throws(() => warm.compile(two), /Checked packet changed/u);
		mutate = reply => {
			const packet = reply.loweringParses.find(item => item.path === entryPath);
			assert.ok(packet);
			packet.parsedJson += ' ';
		};
		assert.throws(() => warm.compile(two), /Lowering parse packet changed/u);
		mutate = reply => {
			const packet = reply.loweringParses.find(item => item.path === entryPath);
			assert.ok(packet);
			Object.assign(packet, { unexpected: true });
		};
		assert.throws(() => warm.compile(two), /keys must be exactly/u);
		for (const arena of ['checked', 'parsed']) {
			for (const field of ['statementIds', 'children', 'expression', 'block']) {
				for (const id of [-1, 0.5, '0', null, 'past-end']) {
					const corrupt = (fn: { statementIds: unknown[]; statements: { tag: string; values: unknown[] }[]; expressions: { children: unknown[] }[] }) => {
						if (field === 'expression') {
							const statement = fn.statements.at(-1)!;
							assert.equal(statement.tag, arena === 'checked' ? 'HirReturn' : 'ReturnValue');
							statement.values[0] = id === 'past-end' ? fn.expressions.length : id;
						} else if (field === 'block') {
							const statement = fn.statements[0]!;
							statement.tag = arena === 'checked' ? 'HirWhile' : 'WhileValue';
							statement.values = [0, [id === 'past-end' ? 0 : id], statement.values.at(-1)];
						} else if (field === 'statementIds') {
							fn.statementIds = [id === 'past-end' ? fn.statements.length : id];
						} else {
							// The first expression has no valid children. A self-edge would cycle.
							fn.expressions[0]!.children = [id === 'past-end' ? 0 : id];
						}
					};
					mutate = reply => {
						if (arena === 'checked') {
							const packet = reply.checks.find(item => item.path === helperPath)!;
							const checked = JSON.parse(packet.checkedJson);
							corrupt(checked.hirModule.functions[0]);
							packet.checkedJson = JSON.stringify(checked);
						} else {
							const packet = reply.loweringParses.find(item => item.path === helperPath)!;
							const parsed = JSON.parse(packet.parsedJson);
							corrupt(parsed.parsedModule.functions[0]);
							packet.parsedJson = JSON.stringify(parsed);
						}
					};
					assert.throws(() => warm.compile(two), field === 'children' ? /children/u : field === 'statementIds' ? /statementIds/u : /statements/u, arena + ' ' + String(id));
				}
			}
		}
		// A new source has no prior receipt. Its exports must still agree
		// with the ordered public function declarations in its checked HIR.
		for (const corrupt of ['missing', 'duplicate', 'renamed', 'kind', 'extra', 'malformed']) {
			mutate = reply => {
				const packet = reply.checks.find(item => item.path === helperPath);
				assert.ok(packet);
				const checked = JSON.parse(packet.checkedJson);
				assert.equal(checked.exports.length, 1);
				if (corrupt === 'missing') checked.exports.pop();
				if (corrupt === 'duplicate') checked.exports.push(checked.exports[0]);
				if (corrupt === 'renamed') checked.exports[0].name = 'stale';
				if (corrupt === 'kind') checked.exports[0].declarationKind = 'RecordDeclaration';
				if (corrupt === 'extra') checked.exports[0].unexpected = true;
				if (corrupt === 'malformed') checked.exports[0] = null;
				packet.checkedJson = JSON.stringify(checked);
			};
			assert.throws(() => warm.compile(two), /exports/u, corrupt);
		}
		// Mutate the edited helper, where the previous receipt cannot prove the result.
		for (const corrupt of ['missing', 'renamed', 'async', 'malformed', 'wrong-parameters', 'wrong-result']) {
			mutate = reply => {
				const packet = reply.checks.find(item => item.path === helperPath);
				assert.ok(packet);
				const checked = JSON.parse(packet.checkedJson);
				const functions = checked.hirModule.functions;
				assert.equal(functions.length, 1);
				if (corrupt === 'missing') functions.pop();
				if (corrupt === 'renamed') functions[0].name = 'stale';
				if (corrupt === 'async') functions[0].isAsync = true;
				if (corrupt === 'malformed') functions[0] = null;
				if (corrupt === 'wrong-parameters') functions[0].parameters = [null];
				if (corrupt === 'wrong-result') functions[0].returnType = { tag: 'BoolType', values: [] };
				packet.checkedJson = JSON.stringify(checked);
			};
			assert.throws(() => warm.compile(two), /functions|function declarations/u, corrupt);
		}
		mutate = reply => {
			const packet = reply.loweringParses.find(item => item.path === helperPath);
			assert.ok(packet);
			const parsed = JSON.parse(packet.parsedJson);
			parsed.parsedModule.functions[0].name = 'stale';
			packet.parsedJson = JSON.stringify(parsed);
		};
		assert.throws(() => warm.compile(two), /function declarations/u);
		mutate = undefined;
		const { stats: warmStats, ...warmResult } = warm.compile(two);
		const { stats: _freshStats, ...freshResult } = compileWithProjectCompilerBoundary(module, two);
		assert.equal(warmStats.reusedCheckedModules, 1);
		assert.deepEqual(warmResult, freshResult);
	});
});

test('checked V2 revalidates a cached diagnostic packet on rejected-to-accepted recovery', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helperPath = 'src/helper.virune';
		const helper = { path: helperPath, text: 'pub fn value() -> Int => 42\n' };
		const project = (body: string): ProjectInput => ({
			...input, entryPath, sources: [
				helper, { path: entryPath, text: 'import { value } from "./helper.virune"\npub fn main() -> Int => ' + body + '\n' },
			],
		});
		const broken = project('false');
		const fixed = project('value()');
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		const open = (transport: Parameters<typeof createCheckedProjectSession>[1]) => createCheckedProjectSession(
			createFrontendParseSession('c'.repeat(64), exports.parseFrontendContract, () => undefined),
			transport, { reuseLoweringParses: true },
		);

		// Keep both real kernel replies, including their original results and counters.
		const wires: string[] = [];
		const control = open(request => {
			const reply = exports.compileProjectCheckedV2(request);
			const raw = reply.$values[0];
			if (reply.$tag !== 'Ok' || typeof raw !== 'string') throw new Error('expected checked V2 reply');
			wires.push(raw);
			return reply;
		});
		for (const request of [broken, fixed]) {
			const { stats, ...actual } = control.compile(request);
			const { stats: _freshStats, ...fresh } = compileWithProjectCompilerBoundary(module, request);
			assert.equal(actual.accepted, request === fixed);
			assert.deepEqual(actual, fresh);
			if (request === fixed) assert.equal(stats.reusedCheckedModules, 1);
		}
		type Receipt = { path: string; text: string; externalJson: string; checkedJson: string };
		let carried: Receipt | undefined;
		let step = 0;
		const replay = open(request => {
			const reply = JSON.parse(wires[step++]!) as { checks: Receipt[] };
			const receipt = reply.checks.find(item => item.path === helperPath);
			assert.ok(receipt);
			if (step === 1) {
				const failed = reply.checks.find(item => item.path === entryPath);
				assert.ok(failed);
				assert.ok((JSON.parse(failed.checkedJson) as { diagnostics: unknown[] }).diagnostics.length > 0);
				receipt.checkedJson = failed.checkedJson;
				carried = { ...receipt };
			} else {
				// Same source, checker inputs, and diagnostic-bearing packet bytes.
				assert.ok(carried);
				assert.deepEqual((JSON.parse(request) as { checks: Receipt[] }).checks, [carried]);
				receipt.checkedJson = carried.checkedJson;
				assert.deepEqual(receipt, carried);
			}
			return { $tag: 'Ok', $values: [JSON.stringify(reply)] };
		});
		assert.equal(replay.compile(broken).accepted, false);
		assert.throws(() => replay.compile(fixed), /cannot cache checker diagnostics for an accepted project/u);
		assert.equal(step, 2);
	});
});

test('a changed frontend artifact or revision schema cannot consume a checked snapshot', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = { ...input, entryPath, sources: [{ path: entryPath, text: 'pub fn main() -> Int => 42\n' }] };
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		for (const change of [
			{ artifactSha256: 'b'.repeat(64) },
			{ schema: 'virune.selfhost.frontend-parse-session.v0' },
			{ reusedParsedModules: 0 },
			{ modules: [] },
			{ parsedModules: 1, reusedParsedModules: 0 },
			{ modules: [{ path: entryPath, parseJson: '{}' }] },
		]) {
			const frontend = createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined);
			let corrupt = false;
			let calls = 0;
			const session = createCheckedProjectSession({
				parseRevision(value) {
					const revision = frontend.parseRevision(value);
					if (corrupt) Object.assign(revision, change);
					return revision;
				},
			}, payload => { calls++; return exports.compileProjectCheckedV2(payload); },
			{ reuseUnchangedResult: true, reuseLoweringParses: true });
			assert.equal(session.compile(request).accepted, true);
			assert.equal(session.compile(request).stats.reusedEmittedModules, 1);
			corrupt = true;
			assert.throws(() => session.compile(request), /frontend revision/u);
			assert.equal(calls, 1);
		}
	});
});

test('checked V2 reuses only the exact canonical accepted revision', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const entry = { path: entryPath, text: 'pub fn main() -> Int => 1\n' };
		const optional = { path: 'src/optional.virune', text: 'pub fn optional() -> Int => 2\n' };
		const request = { ...input, entryPath, sources: [entry, optional] };
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV2: Parameters<typeof createCheckedProjectSession>[1];
		};
		let calls = 0;
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			payload => { calls++; return exports.compileProjectCheckedV2(payload); },
			{ reuseUnchangedResult: true, reuseLoweringParses: true },
		);
		assert.equal(session.compile(request).accepted, true);
		const unchanged = session.compile({ ...request, sources: [optional, { ...entry, path: 'src/./main.virune' }] });
		assert.equal(calls, 1);
		assert.equal(unchanged.stats.reusedEmittedModules, 2);
		const mutableResult = session.compile(request);
		assert.ok(mutableResult.emittedModules[0]);
		Object.assign(mutableResult.emittedModules[0], { code: 'changed by caller' });
		assert.deepEqual(session.compile(request), unchanged);
		assert.equal(calls, 1);

		const deleted = session.compile({ ...request, sources: [entry] });
		assert.equal(deleted.stats.parsedModules, 0);
		assert.equal(deleted.stats.reusedEmittedModules, 0);
		assert.equal(deleted.emittedModules.length, 1);
		assert.equal(calls, 2);
		assert.equal(session.compile(request).stats.reusedEmittedModules, 0);
		assert.equal(calls, 3);

		assert.throws(() => session.compile({ ...request, emit: { ...request.emit, sourcesContent: false } }), /requires sourcesContent/u);
		assert.equal(session.compile(request).stats.reusedEmittedModules, 0);
		assert.equal(calls, 4);
		assert.deepEqual(session.compile(request), unchanged);
		assert.equal(calls, 4);
	});
});

test('self-emitted Stage 2 checked sessions retain successful lowering packets', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const emitted = compileWithProjectCompilerBoundary(module, input);
		assert.equal(emitted.accepted, true);
		const stage2 = await materializeBootstrapStageCompiler(stageArtifact('stage2', emitted), temporaryRoot);
		try {
			const helperPath = 'src/helper.virune';
			const entryPath = 'src/main.virune';
			const edit = (n: number): ProjectInput => ({
				...input, entryPath,
				sources: [
					{ path: entryPath, text: 'import { value } from "./helper.virune"\npub fn main() -> Int => value()\n' },
					{ path: helperPath, text: `pub fn value() -> Int => ${n}\n` },
				],
			});
			const session = stage2.openCheckedProjectSession();
			for (const version of [41, 42]) {
				const revision = edit(version);
				const { stats, ...result } = session.compile(revision);
				const { stats: _freshStats, ...fresh } = stage2.compiler.compile(revision);
				assert.equal(result.accepted, true);
				assert.deepEqual(result, fresh);
				assert.equal(stats.reusedParsedModules, version === 42 ? 1 : 0);
				assert.equal(stats.emittedModules, 2);
			}
		} finally {
			await stage2.dispose();
		}
	});
});

test('checker reports independent function-body errors without emitting a rejected project', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const invalid = {
			...input,
			entryPath: path,
			sources: [{ path, text: 'fn first() -> Int => missingFirst\npub fn main() -> Int => missingSecond\n' }],
		};
		const stable = await compileWithLegacyKernel(invalid);
		assert.deepEqual(stable.diagnostics.map(item => [item.code, item.message]), [
			['L1010', 'Unknown name missingFirst'],
			['L1010', 'Unknown name missingSecond'],
		]);
		const preview = await createSelfhostProjectKernel(module).compile(invalid);
		assert.equal(preview.accepted, false);
		assert.deepEqual(preview.diagnostics, stable.diagnostics);
		assert.deepEqual(preview.emittedModules, []);
		const recovered = { ...invalid, sources: [{ path, text: 'fn first() -> Int => 7\npub fn main() -> Int => first()\n' }] };
		const valid = compileWithProjectCompilerBoundary(module, recovered);
		assert.equal(valid.accepted, true);
		assert.deepEqual(valid.diagnostics, []);
		assert.equal((await executeKernelOutputWithNode(recovered, projectCompilerResultToKernelOutput(valid))).returnValue, 7);
	});
});

test('failed record initializers keep the declared field types for later diagnostics', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		const text = 'record Ticket { value: String }\npub fn main() -> Int {\nlet n = 42\nlet ticket = Ticket { value: n }\nlet bad: Int = ticket.value\nreturn 42\n}\n';
		const request = { ...input, entryPath: path, sources: [{ path, text }] };
		const stable = await compileWithLegacyKernel(request);
		const actual = await createSelfhostProjectKernel(module).compile(request);
		assert.equal(actual.accepted, false);
		assert.deepEqual(actual.emittedModules, []);
		assert.deepEqual(stable.diagnostics.map(item => item.code), ['L2043', 'L2043']);
		const locations = (items: typeof stable.diagnostics) => items.map(item => ({
			code: item.code, message: item.message, path: item.sourcePath, start: item.span?.start,
		}));
		assert.deepEqual(locations(actual.diagnostics), locations(stable.diagnostics));
	});
});

test('checker recovers through nested blocks without leaking their bindings', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const path = 'src/main.virune';
		for (const [text, names] of [
			['pub fn main() -> Int {\n let bad = firstMissing\n return bad\n }\n', ['firstMissing']],
			['pub fn main() -> Int {\n if true {\n let local = firstMissing\n let inner = innerMissing\n } else {\n let local = secondMissing\n }\n return local\n }\n', ['firstMissing', 'innerMissing', 'secondMissing', 'local']],
			['pub fn main() -> Int {\n for item in [1] {\n let first = firstMissing\n let second = secondMissing\n }\n return item\n }\n', ['firstMissing', 'secondMissing', 'item']],
		] as const) {
			const request = { ...input, entryPath: path, sources: [{ path, text }] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(item => item.message), names.map(name => `Unknown name ${name}`));
			const actual = await createSelfhostProjectKernel(module).compile(request);
			assert.equal(actual.accepted, false);
			assert.deepEqual(actual.diagnostics, stable.diagnostics);
			assert.deepEqual(actual.emittedModules, []);
		}
	});
});

test('delta replies require exact prior packets in the same checked session', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		type Reply = {
			checks: { checkedJson: string; externalJson: string }[];
			loweringParses: { parsedJson: string; aliasesJson: string }[];
		};
		let mutate: ((reply: Reply) => void) | undefined;
		const open = (deltaReply: boolean) => createCheckedProjectSession(
			createFrontendParseSession('same-verified-stage', compiler.parseFrontendContract, () => {}),
			encoded => {
				const sent = JSON.parse(encoded) as { checks: { path: string; checkedJson: string }[]; bodies: { path: string }[] };
				assert.equal(encoded, JSON.stringify(sent), 'checked transport preserves canonical escaping and key order');
				for (const check of sent.checks) {
					assert.equal(check.checkedJson === '', deltaReply && sent.bodies.some(body => body.path === check.path));
				}
				const raw = deltaReply ? compiler.compileProjectCheckedV4(encoded) : compiler.compileProjectCheckedV3(encoded);
				assert.equal(raw.$tag, 'Ok');
				const reply = JSON.parse(raw.$values[0] as string) as Reply;
				mutate?.(reply);
				return { ...raw, $values: [JSON.stringify(reply)] };
			},
			{ reuseModuleBodies: true, deltaReply },
		);
		const request = (value: number) => ({
			...input, entryPath: 'src/main.virune',
			sources: [{ path: 'src/main.virune', text: 'pub fn main() -> Int => ' + value + '\n' }],
		});
		// Changing a reverse import changes native export generation for
		// unchanged source. A key-only check cannot supply HIR on that miss.
		const reverse = (name: string): ProjectInput => ({
			...input, entryPath: 'src/main.virune',
			sources: [
				{ path: 'src/helper.virune', text: 'pub fn base() -> Int => 42\n@jsExport\npub fn exposed() -> Int => 7\n' },
				{ path: 'src/main.virune', text: `import { ${name} } from "./helper.virune"\npub fn main() -> Int => ${name}()\n` },
			],
		});
		const reverseSession = open(true);
		for (const [name, hits] of [['base', 0], ['exposed', 0], ['exposed', 2], ['base', 0]] as const) {
			const revision = reverse(name);
			const output = reverseSession.compile(revision);
			const fresh = compileWithProjectCompilerBoundary(module, revision);
			assert.equal(output.accepted, true);
			assert.deepEqual({ ...output, stats: fresh.stats }, fresh);
			assert.equal(output.stats.reusedCheckedModules, hits);
		}
		const quoted = open(true);
		const withHelper = (value: number): ProjectInput => ({
			...input, entryPath: 'src/main.virune',
			sources: [
				{ path: 'src/helper.virune', text: '// "😀"\\path\r\npub fn answer() -> Int => ' + value + '\n' },
				{ path: 'src/main.virune', text: 'import { answer } from "./helper.virune"\npub fn main() -> Int => answer()\n' },
			],
		});
		for (const revision of [withHelper(42), request(1), withHelper(43), withHelper(42)]) {
			const fresh = compileWithProjectCompilerBoundary(module, revision);
			assert.equal(fresh.accepted, true, JSON.stringify(fresh.diagnostics));
			for (const output of [quoted.compile(revision), quoted.compile(revision)]) {
				assert.deepEqual({ ...output, stats: fresh.stats }, fresh);
			}
		}
		// Exercise separators across empty, partial and complete cache inputs
		// with a large two-byte string inside a packet (not just the header).
		const wide = withHelper(44);
		const padded = { ...wide, sources: wide.sources.map((source, index) => index === 0
			? { ...source, text: '// ' + '😀"\\'.repeat(2048) + '\r\n' + source.text }
			: source) };
		const malformed = { ...padded, sources: [padded.sources[0]!, { path: 'src/main.virune', text: 'pub fn main(\n' }] };
		const repaired = open(true);
		for (const revision of [padded, padded, malformed, padded, request(0), padded]) {
			const fresh = compileWithProjectCompilerBoundary(module, revision);
			assert.equal(fresh.accepted, revision !== malformed);
			assert.deepEqual({ ...repaired.compile(revision), stats: fresh.stats }, fresh);
		}
		const before = request(42);
		const legacyWire = open(false);
		const delta = open(true);
		for (const revision of [before, before, request(43), before]) {
			assert.deepEqual(delta.compile(revision), legacyWire.compile(revision));
		}
		// Renaming a provider preserves its text, but not its identity. Only the
		// unchanged sibling can supply packets on either side of the rename.
		const move = (file: string): ProjectInput => ({
			...input, entryPath: 'src/main.virune',
			sources: [
				{ path: 'src/base.virune', text: 'pub fn base() -> Int => 40\n' },
				{ path: 'src/' + file, text: 'pub fn delta() -> Int => 2\n' },
				{ path: 'src/main.virune', text: 'import { base } from "./base.virune"\n'
					+ `import { delta } from "./${file}"\npub fn main() -> Int => base() + delta()\n` },
			],
		});
		const moving = open(true);
		const full = open(false);
		const original = move('first.virune');
		const renamed = move('later.virune');
		for (const [revision, expectedHits] of [[original, 0], [original, 3], [renamed, 1], [original, 1]] as const) {
			const fresh = compileWithProjectCompilerBoundary(module, revision);
			const warm = moving.compile(revision);
			assert.equal(fresh.accepted, true, JSON.stringify(fresh.diagnostics));
			assert.deepEqual(warm, full.compile(revision));
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.equal(warm.stats.reusedParsedModules, expectedHits);
			assert.equal(warm.stats.reusedCheckedModules, expectedHits);
			assert.equal(warm.stats.reusedEmittedModules, 0);
			const execution = await executeKernelOutputWithNode(revision, projectCompilerResultToKernelOutput(warm));
			assert.equal(execution.panic, null);
			assert.equal(execution.returnValue, 42);
		}
		mutate = reply => {
			assert.equal(reply.checks[0]!.checkedJson, '');
			assert.equal(reply.loweringParses[0]!.parsedJson, '');
		};
		assert.equal(delta.compile(before).stats.reusedCheckedModules, 1);
		for (const alter of [
			(reply: Reply) => { reply.checks[0]!.checkedJson = ''; },
			(reply: Reply) => { reply.loweringParses[0]!.parsedJson = ''; },
		]) {
			mutate = alter;
			assert.throws(() => open(true).compile(before), /no matching prior packet/);
			assert.throws(() => delta.compile(request(43)), /no matching prior packet/);
			assert.throws(() => open(false).compile(before));
		}
		// Expanding a reference must not bypass normal packet shape checks.
		mutate = reply => { Object.assign(reply.checks[0]!, { unexpected: true }); };
		assert.throws(() => delta.compile(before), /keys must be exactly/);
		mutate = reply => { reply.checks[0]!.externalJson += ' '; };
		assert.throws(() => delta.compile(before), /no matching prior packet/);
		mutate = reply => { reply.loweringParses[0]!.aliasesJson += ' '; };
		assert.throws(() => delta.compile(before), /no matching prior packet/);
	});
});

test('checked sessions only reuse bodies with complete record export metadata', async () => {
	await withGeneratedCompiler((module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const path = 'src/helper.virune';
		const entryPath = 'src/main.virune';
		const helper = [
			'// 😀 internal record Hidden {}',
			'record Private { unused: Int }',
			'internal record Item<T> { value: T }',
			'internal record Header { value: Int }',
			'pub record Empty {}',
			'pub\trecord Tabbed {}',
			'pub record Box<T> { data: List<T> }',
			'pub record class {}',
			'pub record makeRecord {}',
			'pub fn answer() -> Int => 42',
		].join('\r\n') + '\r\n';
		for (const deltaReply of [false, true]) {
			const compile = deltaReply ? compiler.compileProjectCheckedV4 : compiler.compileProjectCheckedV3;
			let offered = false;
			let reused = false;
			let change: ((code: string) => string) | undefined;
			let omitPublicSymbol = false;
			const session = createCheckedProjectSession(
				createFrontendParseSession('a'.repeat(64), compiler.parseFrontendContract, () => undefined),
				wire => {
					const request = JSON.parse(wire) as { frontend: { packets: object[] }; bodies: { path: string }[] };
					for (const packet of request.frontend.packets) assert.deepEqual(Object.keys(packet).sort(), ['parseJson', 'path', 'text']);
					offered = request.bodies.some(item => item.path === path);
					const raw = compile(wire);
					assert.equal(raw.$tag, 'Ok');
					const reply = JSON.parse(raw.$values[0] as string) as { resultJson: string; bodies: { path: string; reused: boolean }[] };
					reused = reply.bodies.find(item => item.path === path)!.reused;
					if (!change) return raw;
					const product = JSON.parse(reply.resultJson) as { emittedModules: { sourcePath: string; code: string }[]; exportedSymbols: { modulePath: string; name: string; declarationKind: string }[] };
					const emitted = product.emittedModules.find(item => item.sourcePath === path)!;
					const changed = change(emitted.code);
					assert.notEqual(changed, emitted.code);
					emitted.code = changed;
					if (omitPublicSymbol) product.exportedSymbols = product.exportedSymbols.filter(symbol => symbol.modulePath !== path || symbol.name !== 'Tabbed' || symbol.declarationKind !== 'RecordDeclaration');
					return { ...raw, $values: [JSON.stringify({ ...reply, resultJson: JSON.stringify(product) })] };
				},
				{ reuseModuleBodies: true, deltaReply },
			);
			let revision = 0;
			const check = (expectReuse: boolean) => {
				const text = 'import { answer } from "./helper.virune"\npub fn main() -> Int => answer() + ' + (++revision) + '\n';
				const project = { ...input, entryPath, sources: [{ path, text: helper }, { path: entryPath, text }] };
				const result = session.compile(project);
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				assert.equal(offered, expectReuse);
				assert.equal(reused, expectReuse);
				if (!change) {
					const fresh = compileWithProjectCompilerBoundary(module, project);
					assert.deepEqual({ ...result, stats: fresh.stats }, fresh);
				}
			};
			check(false);
			check(true);
			for (const edit of [
				(code: string) => code.replace(/export const Item = [^\n]+\n/u, ''),
				(code: string) => code.replace('helper.virune#Empty', 'main.virune#Empty'),
				(code: string) => code.replace('helper.virune#Item', 'main.virune#Item'),
				(code: string) => code.replace('as makeRecord };', 'as Other };'),
				(code: string) => code.replace('name: "Box"', 'name: "Other"'),
				(code: string) => code.replace(/export const Empty = [^\n]+\n/u, ''),
			]) {
				change = edit;
				check(true);
				change = undefined;
				check(false);
			}
			// A reply cannot mint a body receipt by omitting both the public
			// descriptor and its own exported-symbol claim for the same record.
			change = code => code.replace(/export const Tabbed = [^\n]+\n/u, '');
			omitPublicSymbol = true;
			check(true);
			change = undefined;
			omitPublicSymbol = false;
			check(false);
		}
	});
});

test('checked body receipts reuse only exact emitter inputs and clear on failure', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const helper = 'src/helper.virune';
		const entryPath = 'src/main.virune';
		const provider = 'pub fn base() -> Int => 42\n@jsExport\npub fn exposed() -> Int => 7\n';
		const request = (text: string, source = provider): ProjectInput => ({
			...input, entryPath, sources: [{ path: helper, text: source }, { path: entryPath, text }],
		});
		const call = (name: string, add = '') => `import { ${name} } from "./helper.virune"\npub fn main() -> Int => ${name}()${add}\n`;
		type Body = { path: string; codeBody: string; reused: boolean; nativeExportsJson: string; jsExportsJson: string };
		let bodies: Body[] = [];
		let offered: Body[] = [];
		let mutate: ((packets: Body[]) => Body[]) | undefined;
		let corruptOutput: 'truncate' | 'duplicate' | 'unknown-preamble' | undefined;
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			encoded => {
				const wire = JSON.parse(encoded) as { schema: string; bodies: Body[] };
				assert.equal(wire.schema, 'virune.selfhost.project-checked.v3');
				offered = wire.bodies;
				const raw = exports.compileProjectCheckedV3(encoded);
				const body = raw.$values[0];
				assert.equal(raw.$tag, 'Ok');
				assert.equal(typeof body, 'string');
				const reply = JSON.parse(body as string) as { bodies: Body[]; resultJson: string };
				bodies = reply.bodies;
				if (corruptOutput !== undefined) {
					type Emitted = { sourcePath: string; outputPath: string; code: string };
					const product = JSON.parse(reply.resultJson) as { emittedModules: Emitted[]; stats: { emittedModules: number } };
					if (corruptOutput === 'truncate') product.emittedModules.pop();
					else if (corruptOutput === 'duplicate') product.emittedModules.push({ ...product.emittedModules[0]!, outputPath: '.selfhost-output/src/zother.js' });
					else {
						const emitted = product.emittedModules[0]!;
						const prefixEnd = emitted.code.indexOf('\n') + 1;
						emitted.code = emitted.code.slice(0, prefixEnd) + '/* new preamble shape */\n' + emitted.code.slice(prefixEnd);
					}
					product.stats.emittedModules = product.emittedModules.length;
					return { ...raw, $values: [JSON.stringify({ ...reply, resultJson: JSON.stringify(product) })] };
				}
				return mutate === undefined ? raw : { ...raw, $values: [JSON.stringify({ ...reply, bodies: mutate(bodies) })] };
			},
			{ reuseModuleBodies: true },
		);
		const product = ({ stats: _stats, ...rest }: ReturnType<typeof session.compile>) => rest;
		const build = async (project: ProjectInput, expected: number) => {
			const result = session.compile(project);
			assert.deepEqual(product(result), product(compileWithProjectCompilerBoundary(module, project)));
			assert.equal(result.stats.reusedEmittedModules, 0, 'final assembly still runs');
			const execution = await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(result));
			assert.equal(execution.panic, null);
			assert.equal(execution.returnValue, expected);
		};
		const baseline = request(call('base'));
		const edit = request(call('base', ' + 1'));
		const importEdit = request(call('exposed', ' + 1'));
		// Corrupt only the receipt, while keeping the first emitted module correct.
		for (const replace of [
			(_body: string) => '',
			(body: string) => body.replace('return 42;', 'return 13;'),
			(body: string) => body.slice(body.indexOf('function $impl_exposed(')),
		]) {
			mutate = packets => packets.map(packet => {
				if (packet.path !== helper) return packet;
				const codeBody = replace(packet.codeBody);
				assert.notEqual(codeBody, packet.codeBody);
				return { ...packet, codeBody };
			});
			assert.throws(() => session.compile(baseline), /does not match the full emitted body/u);
		}
		mutate = undefined;
		await build(baseline, 42);
		assert.equal(offered.length, 0);
		assert.deepEqual(bodies.map(packet => packet.reused), [false, false]);
		const first = bodies[0]!;
		await build(edit, 43);
		assert.deepEqual(offered.map(packet => packet.path), [helper], 'new source is never offered its old body');
		assert.deepEqual(bodies.map(packet => packet.reused), [true, false]);
		assert.equal(bodies[0]?.codeBody, first.codeBody);

		await build(importEdit, 8);
		assert.deepEqual(bodies.map(packet => packet.reused), [false, false]);
		assert.equal(bodies[0]?.jsExportsJson, first.jsExportsJson);
		assert.equal(bodies[0]?.nativeExportsJson, '["exposed"]');
		assert.match(bodies[0]!.codeBody, /as \$virune_native_exposed\b/u);

		// A truncated or altered receipt must not become state for the next revision.
		mutate = packets => packets.slice(1);
		assert.throws(() => session.compile(request(call('exposed', ' + 2'))), /cover exactly the accepted output/u);
		mutate = undefined;
		await build(importEdit, 8);
		assert.equal(offered.length, 0);
		assert.deepEqual(bodies.map(packet => packet.reused), [false, false]);
		mutate = packets => packets.map((packet, index) => index === 0 ? { ...packet, codeBody: packet.codeBody + 'stale' } : packet);
		assert.throws(() => session.compile(request(call('exposed', ' + 2'))), /contradicts the validated session state/u);
		mutate = undefined;

		await build(importEdit, 8);
		corruptOutput = 'truncate';
		assert.throws(() => session.compile(request(call('exposed', ' + 2'))), /Accepted project lacks an emitted module for a request source/u);
		corruptOutput = 'duplicate';
		assert.throws(() => session.compile(request(call('exposed', ' + 2'))), /Duplicate emitted source/u);
		corruptOutput = undefined;
		await build(importEdit, 8);
		const malformed = request('pub fn main( -> Int {\n');
		const rejected = session.compile(malformed);
		assert.equal(rejected.accepted, false);
		assert.deepEqual(product(rejected), product(compileWithProjectCompilerBoundary(module, malformed)));
		assert.deepEqual(rejected.emittedModules, []);
		assert.equal(bodies.length, 0);
		await build(importEdit, 8);
		assert.equal(offered.length, 0);

		const editedProvider = request(call('exposed', ' + 1'), provider.replace('=> 7', '=> 9'));
		await build(editedProvider, 10);
		assert.deepEqual(offered.map(packet => packet.path), [entryPath]);
		assert.deepEqual(bodies.map(packet => packet.reused), [false, true]);
		assert.throws(() => session.compile({ ...editedProvider, entryPath: helper }), /project profile changed/u);
		await build(editedProvider, 10);
		assert.equal(offered.length, 0, 'profile failure clears prior bodies');

		const recordProvider = 'pub record class { value: Int }\npub fn base() -> Int => 42\n';
		await build(request(call('base'), recordProvider), 42);
		await build(request(call('base', ' + 1'), recordProvider), 43);
		assert.deepEqual(offered.map(packet => packet.path), [helper]);
		assert.deepEqual(bodies.map(packet => packet.reused), [true, false]);

		const typeOnly = 'pub record Header { value: Int }\n';
		await build(request('pub fn main() -> Int => 1\n', typeOnly), 1);
		assert.equal(bodies[0]?.codeBody, '');
		await build(request('pub fn main() -> Int => 2\n', typeOnly), 2);
		assert.equal(offered.length, 0, 'a valid empty body need not enter the cache');

		corruptOutput = 'unknown-preamble';
		assert.equal(session.compile(baseline).accepted, true, 'unknown prefix does not reject ordinary output');
		corruptOutput = undefined;
		await build(edit, 43);
		assert.equal(offered.length, 0, 'an unknown output shape does not mint a body receipt');
	});
});

test('separate import bindings of one record share the declared type and dependency edge', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const original = 'import { Packet, read } from "./a.virune"\n';
		const rename = 'import { Packet as Left } from "./a.virune"\n';
		const main = 'pub fn main() -> Int => read(Packet { value: 42 })\n';
		const provider = 'pub record Packet { value: Int }\npub fn read(packet: Packet) -> Int => packet.value\nfn secret() -> Int => 0\n';
		const project = (text: string, first = provider, withOther = false): ProjectInput => ({
			...input, entryPath, sources: [
				{ path: 'src/a.virune', text: first },
				...(withOther ? [{ path: 'src/b.virune', text: 'pub record Packet { value: Int }\n' }] : []),
				{ path: entryPath, text },
			],
		});
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const check = async (fixture: ProjectInput) => {
			const stable = await compileWithLegacyKernel(fixture);
			const cold = compileWithProjectCompilerBoundary(module, fixture);
			const warm = session.compile(fixture);
			assert.deepEqual(cold.dependencies, stable.dependencies);
			assert.deepEqual(warm.dependencies, cold.dependencies);
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.emittedModules, cold.emittedModules);
			return { stable, cold, warm };
		};
		for (const [fixture, value, reused, invalidated] of [
			[project(original + main), 42, 0, 0],
			[project(original + main), 42, 2, 0],
			[project(original + rename + main), 42, 1, 1],
			[project(original + rename + main), 42, 2, 0],
			[project(original + rename + main.replace('Packet {', 'Left {')), 42, 1, 1],
			[project(original + rename + main.replace('Packet {', 'Left {'), provider.replace('=> packet.value', '=> packet.value + 1')), 43, 1, 1],
			[project(original + 'import { read as second } from "./a.virune"\n' +
				'pub fn main() -> Int => read(Packet { value: 17 }) + second(Packet { value: 25 })\n'), 42, undefined, undefined],
		] as const) {
			const { stable, cold, warm } = await check(fixture);
			assert.equal(stable.accepted, true);
			assert.equal(cold.accepted, true, JSON.stringify(cold.diagnostics));
			assert.equal(cold.dependencies.length, 1);
			if (reused !== undefined) assert.equal(warm.stats.reusedCheckedModules, reused);
			if (invalidated !== undefined) assert.equal(warm.stats.invalidatedModules, invalidated);
			for (const product of [stable, projectCompilerResultToKernelOutput(warm)]) {
				const run = await executeKernelOutputWithNode(fixture, product);
				assert.equal(run.panic, null);
				assert.equal(run.returnValue, value);
			}
		}
		for (const [fixture, stableCode, previewCode] of [
			[project(original + rename + 'import { Packet as Wrong } from "./b.virune"\n' + main.replace('Packet {', 'Wrong {'), provider, true), 'L2043', 'L2043'],
			[project(original + 'import { secret } from "./a.virune"\n' + main), 'L4004', 'L4004'],
			[project(original + 'import { read } from "./a.virune"\n' + main), 'L1005', 'L1001'],
			[project(original + 'import { Packet } from "./a.virune"\n' + main), null, 'L1001'],
			[project('import { Packet, Packet as Left } from "./a.virune"\npub fn main() -> Int => 42\n'), 'L4012', 'L4012'],
			[project('pub ' + original + 'pub import { read } from "./a.virune"\n' + main), 'L4016', null],
		] as const) {
			const { stable, cold } = await check(fixture);
			assert.equal(cold.accepted, false);
			assert.deepEqual(cold.emittedModules, []);
			if (previewCode !== null) assert.equal(cold.diagnostics[0]?.code, previewCode);
			if (stableCode === null) {
				assert.equal(stable.accepted, true);
				assert.equal((await executeKernelOutputWithNode(fixture, stable)).panic?.name, 'SyntaxError');
			} else {
				assert.equal(stable.accepted, false);
				assert.ok(stable.diagnostics.some(diagnostic => diagnostic.code === stableCode));
				if (stableCode === 'L4012') {
					const duplicate = stable.diagnostics.find(diagnostic => diagnostic.code === stableCode);
					assert.equal(cold.diagnostics[0]?.span.start.offset, duplicate?.span.start.offset);
				}
			}
		}
	});
});

test('structural equality checks all builtin and callable operands before emission', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const invalid = [
			'Unknown', 'Never', 'JsError', 'JsonError', 'MutableBytes', 'FileHandle', 'HttpResponse',
			'TaskTimeoutError', 'SupervisorRestartLimitError', 'Stream<Int>', 'fn(Int, String) -> Bool',
			'List<fn() -> Unit>', 'Set<Unknown>', 'Map<Unknown, Int>', 'Map<String, Unknown?>',
			'Result<Unknown, String>', 'Result<Int, List<Unknown>>', 'Validation<Int, Unknown>',
			'(Int, Map<String, Result<fn(Int) -> Int, Bool>>)',
		];
		const valid = [
			'Float', 'BigInt', 'Bytes', 'Duration', 'UInt64', 'HttpBody', 'ByteOrder', 'BytesError',
			'IntegerRangeError', 'Set<Int>', 'Result<Int, String>', 'Map<Int, List<Float>>',
		];
		for (const type of [...invalid, ...valid]) {
			const text = `fn different(a: ${type}, b: ${type}) -> Bool => a != b\npub fn main() -> Int => 42\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.equal(stable.accepted, valid.includes(type), type);
			assert.equal(result.accepted, stable.accepted, type);
			if (!stable.accepted) {
				assert.equal(stable.diagnostics[0]?.code, 'L2049', type);
				assert.deepEqual(result.diagnostics, stable.diagnostics.map(diagnostic => ({ notes: [], ...diagnostic })), type);
				assert.deepEqual(result.emittedModules, [], type);
			}
		}
	});
});

test('equality displays async function references separately from their pending call results', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helper = 'pub async fn fetchOne(n: Int) -> Int => n\n';
		for (const value of ['fetchOne', '(true, Some([fetchOne]))', 'fetchOne(1)', '[fetchOne(1)]']) {
			for (const imported of [false, true]) {
				const header = imported ? 'import { fetchOne } from "./api.virune"\n' : helper;
				const text = `${header}fn same() -> Bool {
	let a = ${value}
	return a == a
}
pub fn main() -> Int => 42
`;
				const sources = [{ path: entryPath, text }];
				if (imported) sources.push({ path: 'src/api.virune', text: helper });
				const request = { ...input, entryPath, sources };
				const stable = await compileWithLegacyKernel(request);
				const result = compileWithProjectCompilerBoundary(module, request);
				assert.equal(stable.diagnostics[0]?.code, 'L2049', text);
				assert.equal(result.accepted, false, text);
				assert.deepEqual(result.diagnostics, stable.diagnostics.map(diagnostic => ({ notes: [], ...diagnostic })), text);
				assert.deepEqual(result.emittedModules, [], text);
			}
		}
	});
});

test('equality preserves nominal witnesses for wrapped multi-parameter records', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const [local, name] of [[true, 'Pair'], [false, 'Duo']] as const) {
			for (const wrapper of [
				'List<T<Int, String>>',
				'Option<T<Int,String>>',
				'Set<T<Bool, Int>>',
				'Map<Int, T<List<Int>, String>>',
				'Result<T<Int?, String?>, Int>',
				'(T<(Int, String), Bool>, String)',
				'List<T<Map<Int, String>, Int>>',
			]) {
				const type = wrapper.replace('T<', name + '<');
				for (const valid of [false, true]) {
					const declaration = 'pub record Pair<A, B> ' + (valid ? 'derives Eq { fixed: Int }' : '{ left: A, right: B }') + '\n';
					const text = (local ? declaration : 'import { Pair as Duo } from "./pair.virune"\n')
						+ 'fn same(a: ' + type + ', b: ' + type + ') -> Bool => a == b\npub fn main() -> Int => 42\n';
					const sources = [{ path: entryPath, text }];
					if (!local) sources.push({ path: 'src/pair.virune', text: declaration });
					const request = { ...input, entryPath, sources };
					const stable = await compileWithLegacyKernel(request);
					const result = projectCompilerResultToKernelOutput(compileWithProjectCompilerBoundary(module, request));
					assert.equal(stable.accepted, valid, type);
					assert.equal(result.accepted, valid, type);
					assert.deepEqual(result.diagnostics, stable.diagnostics, type);
					if (!valid) {
						assert.deepEqual(result.diagnostics.map(d => d.code), ['L2049']);
						assert.deepEqual(result.emittedModules, []);
					}
				}
			}
		}
	});
});

test('record equality depends on the declaration even without lowered field types', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('record-traits', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const imported of [false, true]) {
			const type = imported ? 'List<Result<Left, Int>>' : 'List<Result<Packet, Int>>';
			const body = `fn same(a: ${type}, b: ${type}) -> Bool => a == b\npub fn main() -> Int => 42\n`;
			for (const field of ['Map<Int, String>', 'List<List<Int>>', 'Int32']) {
				for (const derives of [' derives Eq', '', ' derives Eq']) {
					const record = 'pub record Packet' + derives + ' { field: ' + field + ' }\n';
					const sources = imported ? [
						{ path: 'src/packet.virune', text: record },
						{ path: entryPath, text: 'import { Packet as Left } from "./packet.virune"\n' + body },
					] : [{ path: entryPath, text: record + body }];
					const request = { ...input, entryPath, sources };
					const stable = await compileWithLegacyKernel(request);
					const fresh = compileWithProjectCompilerBoundary(module, request);
					const warm = session.compile(request);
					assert.equal(stable.accepted, derives !== '', record);
					assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
					assert.equal(fresh.accepted, stable.accepted, record);
					assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics);
					if (!stable.accepted) assert.deepEqual(fresh.emittedModules, []);
				}
			}
		}
	});
});

test('provider equality resolves scalar alias leaves inside structural record fields', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('record-alias-eq', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const text = 'import { Packet } from "./model.virune"\nrecord Count { other: Int }\n'
			+ 'fn same(a: Packet, b: Packet) -> Bool => a == b\npub fn main() -> Int => 42\n';
		const direct = '\npub record Packet derives Eq { data: Map<Int, Count> }\n';
		const nested = '\npub record Packet derives Eq { data: List<Part> }\n';
		for (const [provider, accepted] of [
			['pub type Count = Int' + direct, true],
			['pub type Count = Float' + direct, false],
			['pub type Count = Unit' + direct, true],
			['pub type Count = Size\npub type Size = String' + direct, true],
			['pub type Count = Size\npub type Size = Float' + direct, false],
			['pub type Count = Int\npub record Part derives Eq { data: Map<Int, Count> }' + nested, true],
			['pub record Part derives Eq { data: Map<Int, Float> }' + nested, false],
			['pub type Count = Int' + direct, true],
		] as const) {
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: 'src/model.virune', text: provider },
			] };
			const stable = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual({ ...session.compile(request), stats: fresh.stats }, fresh);
			assert.equal(stable.accepted, accepted, provider);
			assert.equal(fresh.accepted, accepted, provider);
			if (!accepted) assert.deepEqual(fresh.emittedModules, []);
		}
	});
});

test('an imported Eq record checks constructors after a scalar alias changes', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('alias-field-edit', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		// Both providers name the alias Count. Only the first changes.
		const text = 'import { Packet as Item } from "./model.virune"\n'
			+ 'import { Packet as Label } from "./label.virune"\n'
			+ 'fn make(n: Int) -> Item => Item { data: Map.set(Map.empty<Int, Int>(), 1, n) }\n'
			+ 'fn label(s: String) -> Label => Label { data: Map.set(Map.empty<Int, String>(), 1, s) }\n'
			+ 'pub fn main() -> Bool => make(1) == make(1) && make(1) != make(2) && label("a") != label("b")\n';
		const provider = (target: string) => 'pub type Count = ' + target
			+ '\npub record Packet derives Eq { data: Map<Int, Count> }\n';
		for (const target of ['Int', 'String', 'Unit', 'Int']) {
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: 'src/model.virune', text: provider(target) },
				{ path: 'src/label.virune', text: provider('String') },
			] };
			const fresh = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual({ ...session.compile(request), stats: fresh.stats }, fresh);
			assert.equal(fresh.accepted, target === 'Int', target);
			if (target !== 'Int') {
				assert.deepEqual(fresh.diagnostics.map(d => d.code), ['L2043']);
				assert.deepEqual(fresh.emittedModules, []);
			} else {
				const result = await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(fresh));
				assert.equal(result.panic, null);
				assert.equal(result.returnValue, true);
			}
		}
	});
});

test('nested Eq field owners survive declaration edits and a same-named peer', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('nested-eq-fields', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV4, { reuseModuleBodies: true, deltaReply: true },
		);
		const entryPath = 'src/main.virune';
		const keys = 'pub record Part derives Eq { n: Int }\npub record Key derives Eq { part: Part }\n';
		const packet = 'pub record Packet derives Eq { data: Key }\n';
		const body = 'fn same(a: P, k: T) -> Bool {\n let b = P { data: k }\n return a == b\n}\npub fn main() -> Int => 42\n';
		const own = 'import { Packet as P, Key as T } from "./model.virune"\n';
		const peer = 'import { Packet as P } from "./model.virune"\nimport { Key as T } from "./peer.virune"\n';
		for (const [imports, declaration, accepted] of [
			[own, packet, true],
			[peer, packet, false],
			[own, packet, true],
			[own, packet.replace('data: Key', 'data: Part'), false],
			[own, packet, true],
		] as const) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: imports + body },
				{ path: 'src/model.virune', text: keys + declaration },
				{ path: 'src/peer.virune', text: keys },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			assert.equal(stable.accepted, accepted, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, accepted, JSON.stringify({ imports, declaration, errors: fresh.diagnostics }));
			assert.deepEqual({ ...session.compile(project), stats: fresh.stats }, fresh);
			if (!accepted) assert.deepEqual(fresh.emittedModules, []);
		}
	});
});

test('local Eq operands must not borrow the trait from the outer declaration', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const body = 'fn same(a: Packet, b: Packet) -> Bool => a == b\npub fn main() -> Int => 42\n';
		for (const shape of ['Key', 'List<Key>', '(Int, Key)', 'List<Key?>']) {
			const outer = 'record Packet derives Eq { data: ' + shape + ' }\n';
			for (const accepted of [true, false]) {
				const key = 'record Key' + (accepted ? ' derives Eq' : '') + ' { id: Int }\n';
				for (const declarations of [key + outer, outer + key]) {
					const text = declarations + body;
					const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
					const stable = await compileWithLegacyKernel(request);
					const fresh = compileWithProjectCompilerBoundary(module, request);
					assert.equal(stable.accepted, accepted, JSON.stringify(stable.diagnostics));
					assert.equal(fresh.accepted, accepted, text + JSON.stringify(fresh.diagnostics));
					if (!accepted) {
						assert.equal(stable.diagnostics[0]?.code, 'L2061');
						assert.ok(fresh.diagnostics.some(d => d.code === 'L2049' || d.code === 'L2061'));
						assert.deepEqual(fresh.emittedModules, []);
					}
				}
			}
		}
	});
});

test('an imported Eq record checks nested tuple members in the declaring module', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const modelPath = 'src/model.virune';
		const key = 'pub record Key derives Eq { id: Int }\n';
		const peer = 'record Peer derives Eq { id: Int }\n';
		const packet = 'pub record Packet derives Eq { data: (Int, Key) }\n';
		const create = 'pub fn create() -> Packet => Packet { data: (0, Key { id: 1 }) }\n';
		const imported = 'import { Packet as P, Key as T, create } from "./model.virune"\n';
		const other = 'import { Packet as P, create } from "./model.virune"\nimport { Key as T } from "./peer.virune"\n';
		const body = 'pub fn main() -> Bool {\n let b = P { data: (0, T { id: 1 }) }\n return create() == b\n}\n';
		for (const [consumer, provider, accepted] of [
			[imported + body, key + packet + create, true],
			[imported + peer + body.replace('T {', 'Peer {'), key + packet + create, false],
			[other + body, key + packet + create, false],
			[imported + body, key + peer + packet + create.replace('Key {', 'Peer {'), false],
			[imported + body, packet + key + create, true],
		] as const) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: consumer },
				{ path: modelPath, text: provider },
				{ path: 'src/peer.virune', text: key },
			] };
			const baseline = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			assert.equal(baseline.accepted, accepted, JSON.stringify(baseline.diagnostics));
			assert.equal(fresh.accepted, accepted, JSON.stringify({ consumer, provider, errors: fresh.diagnostics }));
			if (!accepted) assert.deepEqual(fresh.emittedModules, []);
		}
	});
});

test('record equality uses the explicitly imported field owner alongside a scalar alias', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('imported-field-eq', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const text = 'import { Token as Key } from "./token.virune"\n'
			+ 'import { Token as Peer } from "./peer.virune"\n'
			+ 'pub type Count = Int\n'
			+ 'pub record Packet derives Eq {\n data: Map<Int, Key>\n n: Count\n}\n'
			+ 'fn make(value: Map<Int, Key>) -> Packet => Packet { data: value, n: 1 }\n'
			+ 'fn same(p: Packet, value: Map<Int, Key>) -> Bool => p.data == value\n'
			+ 'pub fn main() -> Int => 42\n';
		const token = 'pub record Token derives Eq { id: Int }\n';
		for (const [source, leaf, accepted] of [
			[text, token, true],
			[text, token.replace(' derives Eq', ''), false],
			[text, token.replace('Int', 'Float'), false],
			[text, token, true],
			[text.replace('make(value: Map<Int, Key>', 'make(value: Map<Int, Peer>'), token, false],
			[text.replace('p: Packet, value: Map<Int, Key>', 'p: Packet, value: Map<Int, Peer>'), token, false],
			[text, token, true],
		] as const) {
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text: source },
				{ path: 'src/token.virune', text: leaf },
				{ path: 'src/peer.virune', text: token },
			] };
			const stable = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual({ ...session.compile(request), stats: fresh.stats }, fresh);
			assert.equal(stable.accepted, accepted, source);
			assert.equal(fresh.accepted, accepted, source);
			if (!accepted) assert.deepEqual(fresh.emittedModules, []);
			if (source !== text) assert.deepEqual(fresh.diagnostics, stable.diagnostics.map(d => ({ notes: [], ...d })));
		}
	});
});

test('a local equality witness cannot expose a third module through a public record', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const alias of [false, true]) {
			const provider = 'import { Token } from "./token.virune"\n'
				+ (alias ? 'pub type Count = Int\n' : '')
				+ 'pub record Packet derives Eq {\n data: Map<Int, Token>\n'
				+ (alias ? ' n: Count\n' : '') + '}\n';
			for (const body of ['fn same(a: Packet, b: Packet) -> Bool => a == b', 'fn pass(a: Packet) -> Packet => a']) {
				const request = { ...input, entryPath, sources: [
					{ path: entryPath, text: '// 😀\r\nimport { Packet } from "./packet.virune"\r\n' + body + '\r\n' },
					{ path: 'src/packet.virune', text: provider },
					{ path: 'src/token.virune', text: 'pub record Token derives Eq { id: Int }\n' },
				] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				assert.equal(stable.accepted, false);
				assert.equal(fresh.accepted, false);
				assert.equal(fresh.diagnostics[0]?.code, 'L4011');
				assert.deepEqual(fresh.diagnostics, [{ notes: [], ...stable.diagnostics[0] }]);
				assert.deepEqual(fresh.emittedModules, []);
			}
		}
	});
});

test('equality follows imported function results without a complete record layout', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('returned-record-eq', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const names of ['load', 'load, Packet', 'load, Packet as Left']) {
			const body = 'import { ' + names + ' } from "./model.virune"\npub fn main() -> Bool => load() == load()\n';
			for (const derive of [' derives Eq', '', ' derives Eq']) {
				const provider = 'pub record Packet' + derive + ' { data: Map<Int, String> }\n'
					+ 'pub fn load() -> Result<Packet, String> => Ok(Packet { data: Map.empty<Int, String>() })\n';
				const request = { ...input, entryPath, sources: [
					{ path: entryPath, text: body },
					{ path: 'src/model.virune', text: provider },
				] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				const warm = session.compile(request);
				assert.equal(stable.accepted, derive !== '');
				assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
				assert.equal(fresh.accepted, stable.accepted, names + derive);
				const actual = projectCompilerResultToKernelOutput(fresh);
				if (!stable.accepted) {
					assert.deepEqual(actual.emittedModules, []);
					assert.equal(actual.diagnostics[0]?.code, 'L2049');
					assert.deepEqual(actual.diagnostics[0]?.span, stable.diagnostics[0]?.span);
					if (names !== 'load') assert.deepEqual(actual.diagnostics, stable.diagnostics);
				} else {
					const result = await executeKernelOutputWithNode(request, actual);
					assert.equal(result.panic, null);
					assert.equal(result.returnValue, true);
				}
			}
		}
	});
});

test('a returned generic record needs a valid Eq witness even when no fields are constructed', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const [field, parameter, accepted, dependency = ''] of [
			['Map<Int, String>', 'A', true],
			['List<List<Int>>', 'A', true],
			['Map<Int, String>', 'Int', false],
			['Map<Int, String>', 'Map', true],
			['Map<Int, Token>', 'A', true, 'pub record Token derives Eq { id: Int }\n'],
			['Map<Int, Token>', 'A', false, 'pub record Token { id: Int }\n'],
			['Option<Token>', 'A', false, 'pub record Token derives Eq { data: Map<Int, Float> }\n'],
			['List<Token>', 'A', true, 'pub enum Token derives Eq { End, Item(Int) }\n'],
			['List<Token>', 'A', false, 'pub enum Token derives Eq { End, Item(Float) }\n'],
			['Map<Int, Float>', 'A', false],
			['Stream<Int>', 'A', false],
			['fn() -> Int', 'A', false],
		] as const) {
			const provider = dependency + 'pub record Packet<' + parameter + ', B> derives Eq { data: ' + field + ' }\n'
				+ 'pub fn load() -> Result<Packet<Int, String>, String> => Err("empty")\n';
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text: 'import { load } from "./model.virune"\npub fn main() -> Bool => load() != load()\n' },
				{ path: 'src/model.virune', text: provider },
			] };
			const stable = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			assert.equal(stable.accepted, accepted, provider);
			assert.equal(fresh.accepted, accepted, provider);
			if (!accepted) {
				assert.equal(stable.diagnostics[0]?.code, 'L2061');
				// The compact checker may first detect the missing trait at the comparison.
				assert.ok(fresh.diagnostics.some(d => d.code === 'L2049' || d.code === 'L2061'));
				assert.deepEqual(fresh.emittedModules, []);
			}
		}
	});
});


test('an inferred empty record still supplies the must-use attribute to call statements', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const [declaration, name] of [['Ticket', 'Ticket'], ['Ticket<A, B>', 'Ticket<Int, String>']] as const) {
			for (const prefix of ['', '@mustUse\n']) {
				const provider = prefix + 'pub record ' + declaration + ' {}\n'
					+ 'pub fn load() -> ' + name + ' => ' + name + ' {}\n';
				const text = 'import { load } from "./model.virune"\npub fn main() -> Int {\n load()\n return 42\n}\n';
				const request = { ...input, entryPath, sources: [
					{ path: entryPath, text }, { path: 'src/model.virune', text: provider },
				] };
				const stable = await compileWithLegacyKernel(request);
				const output = projectCompilerResultToKernelOutput(compileWithProjectCompilerBoundary(module, request));
				assert.equal(stable.accepted, prefix === '');
				assert.equal(output.accepted, stable.accepted, name);
				if (prefix !== '') {
					assert.equal(output.diagnostics[0]?.code, 'L2097');
					assert.deepEqual(output.diagnostics[0]?.span, stable.diagnostics[0]?.span);
					assert.deepEqual(output.emittedModules, []);
				}
			}
		}
	});
});
test('equality follows the local declaration through wrappers and derives edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('local-traits', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const [kind, body] of [['record', '{ name: String }'], ['record', '{}'], ['enum', '{ A, B }']]) {
			for (const type of [
				'Item', 'Item?', 'List<Item>', 'Set<Item>', 'Map<Item, Int>', 'Map<Int, Item>',
				'Result<Item, List<Int>>', 'Result<Int, List<Item>>',
			]) {
				for (const traits of ['derives Eq', '', 'derives Eq']) {
					const text = [
						kind + ' Item ' + traits + ' ' + body,
						'fn same(a: ' + type + ', b: ' + type + ') -> Bool => a == b',
						'pub fn main() -> Int => 42',
						'',
					].join('\n');
					const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
					const stable = await compileWithLegacyKernel(request);
					const fresh = compileWithProjectCompilerBoundary(module, request);
					const result = session.compile(request);
					assert.deepEqual({ ...result, stats: fresh.stats }, fresh);
					assert.equal(stable.accepted, traits !== '', text);
					assert.equal(result.accepted, stable.accepted, text);
					if (!stable.accepted) {
						assert.equal(result.diagnostics[0]?.code, 'L2049');
						assert.equal(result.diagnostics[0]?.message, stable.diagnostics[0]?.message);
						assert.deepEqual(result.emittedModules, []);
					}
				}
			}
		}
	});
});

test('scoped record equality follows the provider declaration across checked revisions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const providerPath = 'src/lib/a.virune';
		const imports = 'import { Packet, make } from "./lib/a.virune"\n';
		const aliases = 'import { Packet as Left } from "./lib/./a.virune"\n';
		const samePath = 'import { Packet as Left } from "./lib/a.virune"\n';
		const expression = 'Packet { value: 42 } == make()';
		const project = (derives: string, alias = aliases, comparison = expression): ProjectInput => ({
			...input, entryPath, sources: [
				{ path: providerPath, text: 'pub record Packet' + derives +
					' { value: Int }\npub fn make() -> Packet => Packet { value: 42 }\n' },
				{ path: entryPath, text: imports + alias + 'pub fn main() -> Bool => ' + comparison + '\n' },
			],
		});
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), api.parseFrontendContract, () => undefined),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const testCase = async (fixture: ProjectInput, expected: boolean) => {
			const stable = await compileWithLegacyKernel(fixture);
			const cold = compileWithProjectCompilerBoundary(module, fixture);
			const warm = session.compile(fixture);
			assert.equal(stable.accepted, expected);
			assert.equal(cold.accepted, expected, JSON.stringify(cold.diagnostics));
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.emittedModules, cold.emittedModules);
			if (!expected) {
				const diag = cold.diagnostics[0];
				assert.equal(diag?.code, 'L2049');
				assert.equal(diag?.sourcePath, entryPath);
				const source = fixture.sources.find(item => item.path === entryPath)!.text;
				const operator = source.search(/==|!=/u);
				assert.ok(operator >= 0);
				for (const error of [diag, stable.diagnostics[0]]) {
					assert.ok(error && error.span.start.offset <= operator && error.span.end.offset >= operator + 2,
						'Equality diagnostic should cover the operator in the source');
				}
				assert.deepEqual(cold.emittedModules, []);
			} else {
				for (const product of [stable, projectCompilerResultToKernelOutput(warm)]) {
					const run = await executeKernelOutputWithNode(fixture, product);
					assert.equal(run.panic, null);
					assert.equal(run.returnValue, true);
				}
			}
			return warm;
		};
		const positive = project(' derives Debug, Eq');
		const nested = 'Result<List<Left>, Left?>';
		for (const derives of [' derives Eq', '', ' derives Eq']) {
			const fixture = project(derives);
			const source = aliases + `fn same(a: ${nested}, b: ${nested}) -> Bool => a == b\npub fn main() -> Bool => true\n`;
			const request = { ...fixture, sources: [fixture.sources[0]!, { path: entryPath, text: source }] };
			const result = await testCase(request, derives !== '');
			if (derives === '') {
				assert.deepEqual(result.diagnostics, (await compileWithLegacyKernel(request)).diagnostics.map(diagnostic => ({ notes: [], ...diagnostic })));
			}
		}
		await testCase(positive, true);
		assert.equal((await testCase(positive, true)).stats.reusedCheckedModules, 2);
		await testCase(project(' derives Debug'), false);
		await testCase(positive, true);
		await testCase(project('', samePath), false);
		await testCase(project(' derives Eq', samePath), true);
		await testCase(project('', aliases, expression.replace('Packet {', 'Left {').replace('==', '!=')), false);
		const tuple = '(0, Packet { value: 42 }) == (0, make())';
		await testCase(project('', aliases, tuple), false);
		await testCase(project(' derives Eq', aliases, tuple), true);
	});
});

test('scoped scalar record providers validate derives before checking their consumers', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const providerPath = 'src/a.virune';
		const original = 'import { Packet, make, read } from "./a.virune"\n';
		const rename = 'import { Packet as Left } from "./a.virune"\n';
		const compare = 'pub fn main() -> Bool => Packet { value: 42 } == make()\n';
		const call = 'pub fn main() -> Int => read(Packet { value: 42 })\n';
		const fixture = (traits: string, body: string, scalar = 'Int', imports = original + rename): ProjectInput => {
			const value = scalar === 'Float' ? '42.5' : '42';
			return {
				...input, entryPath, sources: [
					{ path: providerPath, text: 'pub record Packet' + traits + ' { value: ' + scalar
						+ ' }\npub fn make() -> Packet => Packet { value: ' + value
						+ ' }\npub fn read(packet: Packet) -> ' + scalar + ' => packet.value\n' },
					{ path: entryPath, text: imports + body },
				],
			};
		};
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), api.parseFrontendContract, () => undefined),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const valid = fixture(' derives Hash, Debug, Eq, Json', compare);
		const floatCall = 'pub fn main() -> Float => read(Packet { value: 42.5 })\n';
		for (const [item, expected] of [
			[valid, true], [valid, true],
			[fixture(' derives Hash, Debug, Eq, Json, Nonsense', compare), ['L2003']],
			[valid, true],
			[fixture(' derives Eq, Eq', compare), ['L2060']],
			[fixture(' derives Eq', floatCall, 'Float'), ['L2061']],
			[fixture(' derives Eq', floatCall, 'Float', original), ['L2061']],
			[fixture(' derives Hash, Eq', floatCall, 'Float'), ['L2061', 'L2093']],
			[fixture(' derives Hash', call), ['L2092']],
			[fixture(' derives Json', floatCall, 'Float'), 42.5],
			[fixture('', call), 42],
		] as const) {
			const stable = await compileWithLegacyKernel(item);
			const cold = compileWithProjectCompilerBoundary(module, item);
			const warm = session.compile(item);
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.emittedModules, cold.emittedModules);
			assert.equal(cold.accepted, stable.accepted);
			if (typeof expected === 'boolean' || typeof expected === 'number') {
				assert.equal(cold.accepted, true, JSON.stringify(cold.diagnostics));
				const result = await executeKernelOutputWithNode(item, projectCompilerResultToKernelOutput(warm));
				assert.equal(result.panic, null);
				assert.equal(result.returnValue, expected);
			} else {
				assert.equal(cold.accepted, false);
				assert.deepEqual(cold.diagnostics.map(d => d.code).sort(), [...expected].sort());
				assert.deepEqual(cold.diagnostics.map(d => [d.code, d.message, d.sourcePath]).sort(),
					stable.diagnostics.map(d => [d.code, d.message, d.sourcePath]).sort());
				assert.ok(cold.diagnostics.every(d => d.sourcePath === providerPath && d.span.start.offset === item.sources[0]!.text.indexOf('derives')));
				assert.deepEqual(cold.diagnostics.map(d => [d.code, d.span]).sort(),
					stable.diagnostics.map(d => [d.code, d.span]).sort());
				assert.deepEqual(cold.emittedModules, []);
			}
		}
		// A single UTF-16 range must be shared by all errors on the clause.
		const multiple = fixture(' derives Hash, Hash', call);
		const prefixed = { ...multiple, sources: multiple.sources.map(source =>
			source.path === providerPath ? { ...source, text: '// 🐦\n' + source.text } : source) };
		const rejected = compileWithProjectCompilerBoundary(module, prefixed);
		const legacy = await compileWithLegacyKernel(prefixed);
		assert.deepEqual(rejected.diagnostics.map(d => d.code), ['L2060', 'L2092']);
		assert.deepEqual(projectCompilerResultToKernelOutput(rejected).diagnostics, legacy.diagnostics);
		assert.deepEqual(session.compile(prefixed).diagnostics, rejected.diagnostics);
		assert.deepEqual(rejected.emittedModules, []);
	});
});

test('self-host links scalar internal functions only within their declaring package', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const candidate = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const openChecked = () => createCheckedProjectSession(
			createFrontendParseSession('internal-function-linkage', candidate.parseFrontendContract, () => {}),
			candidate.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const app = 'src/main.virune';
		const helper = 'src/helper.virune';
		const internal = 'internal fn answer(value: Int) -> Int => value + 1\npub fn keep() -> Int => 42\n';
		const invoke = (specifier: string) => 'import { answer as class } from "' + specifier + '"\npub fn main() -> Int => class(41)\n';
		const project = (consumer: string, provider = internal, requester = app, owner = helper): ProjectInput => ({
			...input, entryPath: requester,
			sources: [{ path: requester, text: consumer }, { path: owner, text: provider }],
		});
		const valid = project(invoke('./helper.virune'));
		const product = ({ stats, ...rest }: ReturnType<typeof compileWithProjectCompilerBoundary>) => rest;
		const sessions = new Map<string, ReturnType<typeof openChecked>>();
		const verify = async (projectInput: ProjectInput, expected: number | string) => {
			const checked = sessions.get(projectInput.entryPath) ?? openChecked();
			sessions.set(projectInput.entryPath, checked);
			const cold = compileWithProjectCompilerBoundary(module, projectInput);
			assert.deepEqual(product(checked.compile(projectInput)), product(cold));
			assert.deepEqual(product(checked.compile(projectInput)), product(cold));
			const stable = await compileWithLegacyKernel(projectInput);
			if (typeof expected === 'string') {
				assert.equal(cold.accepted, false, JSON.stringify(cold.diagnostics));
				assert.equal(stable.accepted, false, JSON.stringify(stable.diagnostics));
				const diagnostic = cold.diagnostics.find(value => value.code === expected);
				const stableDiagnostic = stable.diagnostics.find(value => value.code === expected);
				assert.ok(diagnostic && stableDiagnostic, JSON.stringify({ cold: cold.diagnostics, stable: stable.diagnostics, expected }));
				assert.equal(diagnostic.sourcePath, stableDiagnostic.sourcePath);
				assert.equal(diagnostic.message, stableDiagnostic.message);
				if (expected === 'L4010' || expected === 'L4004' || expected === 'L4018') assert.deepEqual(diagnostic.span, stableDiagnostic.span);
				assert.deepEqual(cold.emittedModules, []);
			} else {
				assert.equal(cold.accepted, true, JSON.stringify(cold.diagnostics));
				assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
				assert.deepEqual(cold.exportedSymbols, stable.exportedSymbols);
				assert.equal((await executeKernelOutputWithNode(projectInput, projectCompilerResultToKernelOutput(cold))).returnValue, expected);
				assert.equal((await executeKernelOutputWithNode(projectInput, stable)).returnValue, expected);
			}
			return cold;
		};

		const emptyEq = 'internal record Ticket derives Eq {}\n';
		const compareEmpty = 'import { Ticket as Pass } from "./helper.virune"\npub fn main() -> Int => if Pass {} == Pass {} then 42 else 0\n';
		await verify(project(compareEmpty, emptyEq), 42);
		await verify(project(compareEmpty, emptyEq.replace(' derives Eq', '')), 'L2049');
		await verify(project(compareEmpty, emptyEq), 42);

		const packageRecord = 'internal record Ticket { value: Int }\n';
		const useTicket = 'import { Ticket as Pass } from "./helper.virune"\npub fn main() -> Int {\nlet t: Pass = Pass { value: 42 }\nreturn t.value\n}\n';
		await verify(project(useTicket, packageRecord), 42);
		const prefix = '// 🌱 internal is not a modifier here\nrecord Local { n: Int }\n';
		await verify(project(useTicket, prefix + packageRecord), 42);
		await verify(project(useTicket, prefix + packageRecord.replace('internal ', '')), 'L4004');
		await verify(project(useTicket, prefix + packageRecord), 42);
		await verify(project(useTicket.replace('Ticket as Pass', 'Ticket').replaceAll('Pass', 'Ticket'), packageRecord), 42);
		await verify(project(useTicket + 'pub fn leak(t: Pass) -> Int => t.value\n', packageRecord), 'L4010');
		const typeOnly = useTicket.replace('import {', 'import type {');
		const hiddenProvider = packageRecord.replace('internal ', '');
		for (const keyword of ['import', 'import type']) {
			for (const declaration of [
				'pub type Wrap = Pass', 'pub record Wrap { item: Pass }',
				'internal record Wrap { item: Pass }', 'pub enum Wrap { Item(Pass) }',
				'pub record Wrap<Pass> { item: Pass }',
				'pub type Wrap = Pass<Int>', 'pub type Wrap = List<Pass>',
				'fn get(t: Pass<Int>) -> Int => t.value',
				'fn get(t: Pass) -> Int => t.value', 'pub fn get(t: Pass) -> Int => t.value',
				'fn get(t: Pass) -> Pass => t', 'fn get<Pass>(t: Pass) -> Pass => t',
				'fn get(t: Pass, other: Int) -> Int => other',
				'fn get(t: Pass) -> Int => t.value + t.count',
				'fn get(t: Pass) -> Int => t.value + 1', 'fn get(t: Pass) -> Int => 1 - t.value',
				'fn get(t: Pass) -> Int => t.value * 3.14',
			]) {
				const request = project(`${keyword} { Ticket as Pass } from "./helper.virune"\n${declaration}\npub fn main() -> Int => 42\n`, hiddenProvider);
				const stable = await compileWithLegacyKernel(request);
				const result = await verify(request, 'L4004');
				const actual = projectCompilerResultToKernelOutput(result).diagnostics;
				assert.deepEqual(actual, stable.diagnostics, declaration);
				if (declaration.endsWith('=> t.value')) {
					assert.deepEqual(stable.diagnostics.map(item => item.code), ['L4004', 'L2040', 'L2014']);
					assert.deepEqual(actual.map(item => item.code), ['L4004', 'L2040', 'L2014']);
				}
			}
			const overlap = project(`${keyword} { Ticket as Pass } from "./helper.virune"\nimport type { Good as Pass } from "./a.virune"\nfn get(t: Pass) -> Int => t.value\npub fn main() -> Int => 42\n`, hiddenProvider);
			const request = { ...overlap, sources: [{ path: 'src/a.virune', text: 'pub record Good { value: Int }\n' }, ...overlap.sources] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(item => item.code), ['L4004']);
			assert.deepEqual(projectCompilerResultToKernelOutput(await verify(request, 'L4004')).diagnostics, stable.diagnostics);
		}
		const invisible = 'import { Ticket as Pass } from "./helper.virune"\npub type Wrap = Pass\npub fn main() -> Int => 42\n';
		for (const request of [invisible, invisible.replace('import {', 'import type {')]) {
			await verify(project(request, packageRecord.replace('internal ', '')), 'L4004');
		}
		await verify(project(typeOnly, packageRecord.replace('internal ', '')), 'L4004');
		await verify(project(typeOnly, packageRecord), 42);
		await verify(project(typeOnly.replace('value: 42', ''), packageRecord), 'L2027');
		await verify(project(typeOnly, packageRecord), 42);
		const exposure = 'import type { Ticket as Pass } from "./helper.virune"\npub fn leak(t: Pass) -> Int => 42\npub fn main() -> Int => 42\n';
		await verify(project(exposure, packageRecord), 'L4010');
		await verify(project(exposure, 'internal record Ticket {}\n'), 'L4010');
		await verify(project(exposure.replace('pub fn leak', 'fn read'), packageRecord), 42);
		await verify(project('pub ' + exposure.replace('pub fn leak', 'fn read'), packageRecord), 'L4018');
		await verify(project(useTicket.replace('./helper.virune', '../node_modules/library/src/helper.virune'),
			packageRecord, app, 'node_modules/library/src/helper.virune'), 'L4004');
		await verify(project('pub ' + useTicket, packageRecord), 'L4018');
		await verify(project(useTicket.replace('return t.value', 'return 42'), packageRecord.replace('value: Int', 'value: String')), 'L2043');
		await verify(project(useTicket, packageRecord), 42);

		const throughType = project('import { read } from "./helper.virune"\npub fn main() -> Int => 42\n',
			'import type { Ticket as Pass } from "./model.virune"\npub fn read(t: Pass) -> Int => 42\n');
		await verify({ ...throughType, sources: [...throughType.sources, {
			path: 'src/model.virune', text: 'pub record Ticket { value: Int }\n',
		}] }, 'L4011');
		for (const provider of [
			'pub type Label = String\ninternal record Ticket { value: Label }\n',
			'internal record Ticket { value: List<List<String>> }\n',
		]) {
			const invalid = project(useTicket.replace('return t.value', 'return 42'), provider);
			const stable = await compileWithLegacyKernel(invalid);
			assert.equal(stable.diagnostics[0]?.code, 'L2043');
			const rejected = compileWithProjectCompilerBoundary(module, invalid);
			assert.deepEqual(product(sessions.get(app)!.compile(invalid)), product(rejected));
			assert.equal(rejected.accepted, false, provider);
			assert.deepEqual(rejected.emittedModules, []);
		}
		await verify(project(useTicket, packageRecord), 42);

		const before = await verify(valid, 42);
		assert.deepEqual(before.exportedSymbols.map(value => value.name).sort(), ['keep', 'main']);
		const codeFor = (result: typeof before, path: string) => result.emittedModules.find(value => value.sourcePath === path)?.code ?? '';
		assert.match(codeFor(before, app), /import \{ \$virune_native_answer as \$v_class \}/u);
		assert.match(codeFor(before, helper), /export \{ answer as \$virune_native_answer \}/u);
		const noLink = await verify(project('import { keep } from "./helper.virune"\npub fn main() -> Int => keep()\n'), 42);
		assert.doesNotMatch(codeFor(noLink, helper), /\$virune_native_answer/u);
		const edited = await verify(project(invoke('./helper.virune'), internal.replace('+ 1', '+ 2')), 43);
		assert.equal(codeFor(edited, app), codeFor(before, app));
		await verify(project(invoke('./helper.virune'), internal.replace('internal fn', 'fn')), 'L4004');
		await verify(project('pub import { answer as exposed } from "./helper.virune"\npub fn main() -> Int => 42\n'), 'L4018');
		await verify(project('pub import type { answer as exposed } from "./helper.virune"\npub fn main() -> Int => 42\n'), 'L4018');
		await verify(project(invoke('./helper.virune'), '@jsExport\n' + internal), 'L2053');
		await verify(valid, 42);

		const unicodeRoot = 'src/🦊/node_modules_backup';
		const scoped = unicodeRoot + '/node_modules/@scope/深';
		await verify(project(invoke('./helper.virune'), internal, scoped + '/main.virune', scoped + '/helper.virune'), 42);
		await verify(project(invoke('./node_modules/@scope/深/helper.virune'), internal, unicodeRoot + '/main.virune', scoped + '/helper.virune'), 'L4004');
		await verify(project(invoke('./🦊/node_modules_backup/helper.virune'), internal, app, unicodeRoot + '/helper.virune'), 42);

		const parent = 'node_modules/@scope/app';
		const nested = parent + '/node_modules/@scope/library';
		await verify(project(invoke('../node_modules/library/src/helper.virune'), internal, app, 'node_modules/library/src/helper.virune'), 'L4004');
		await verify(project(invoke('../node_modules/@scope/library/src/helper.virune'), internal, parent + '/src/main.virune', nested + '/src/helper.virune'), 'L4004');
		await verify(project(invoke('./helper.virune'), internal, nested + '/src/main.virune', nested + '/src/helper.virune'), 42);

		const listProvider = (element: string) => 'internal fn answer(value: List<' + element + '>) -> List<' + element + '> => value\n';
		const listCaller = 'import { answer } from "./helper.virune"\npub fn main() -> Int => List.length(answer([1, 2]))\n';
		await verify(project(listCaller, listProvider('Int')), 2);
		const drift = project(listCaller, listProvider('String'));
		const rejection = await verify(drift, 'L2043');
		assert.deepEqual(projectCompilerResultToKernelOutput(rejection).diagnostics, (await compileWithLegacyKernel(drift)).diagnostics);
		for (const [element, literal] of [
			['String', '["one", "two"]'], ['Bool', '[true, false]'],
			['Float', '[1.5, 2.5]'], ['Unit', '[Unit, Unit]'],
		] as const) {
			await verify(project(listCaller.replace('[1, 2]', literal), listProvider(element)), 2);
		}
		await verify(project(listCaller, listProvider('Int')), 2);
		await verify(project(listCaller.replace('[1, 2]', '[]'), listProvider('Int')), 0);
		await verify(project(listCaller.replace('./helper.virune', '../node_modules/library/src/helper.virune'),
			listProvider('Int'), app, 'node_modules/library/src/helper.virune'), 'L4004');
		await verify(project('pub import { answer } from "./helper.virune"\npub fn main() -> Int => 42\n', listProvider('Int')), 'L4018');

		// A ListType contains exactly one scalar element; admitting it does not
		// broaden the existing named/optional lowering or the type grammar.
		for (const [annotation, code] of [
			['List<Int, String>', 'L0002'],
			['List<List<Int, String>>', 'L0002'],
			['Option<List<Int, String>>', 'L0002'],
			['Option<Int, String>', 'SHP3312'],
			['List<List<Int>>', 'SHP3312'],
			['List<Int>?', 'SHP3312'],
			['Option<List<Int>>', 'SHP3312'],
		] as const) {
			const request = project('import { answer } from "./helper.virune"\npub fn main() -> Int => 42\n',
				'internal fn answer(value: ' + annotation + ') -> Int => 0\n');
			const cold = compileWithProjectCompilerBoundary(module, request);
			assert.equal(cold.accepted, false, annotation);
			assert.deepEqual(cold.diagnostics.map(value => value.code), [code], annotation);
			assert.deepEqual(cold.emittedModules, []);
			const checked = sessions.get(request.entryPath)!;
			assert.deepEqual(product(checked.compile(request)), product(cold));
			assert.deepEqual(product(checked.compile(request)), product(cold));
		}
		await verify(project(listCaller, listProvider('Int')), 2);

		// Scalar aliases in a provider's List signature retain no nominal
		// dependency on that spelling. The caller need not import the alias.
		const aliasList = project(listCaller, 'import { Count } from "./types.virune"\n' + listProvider('Count'));
		const listAliasRequest = (type: string): ProjectInput => ({
			...aliasList, sources: [...aliasList.sources, { path: 'src/types.virune', text: 'pub type Count = ' + type + '\n' }],
		});
		await verify(listAliasRequest('Int'), 2);
		const aliasDrift = listAliasRequest('String');
		const aliasRejection = await verify(aliasDrift, 'L2043');
		assert.deepEqual(projectCompilerResultToKernelOutput(aliasRejection).diagnostics, (await compileWithLegacyKernel(aliasDrift)).diagnostics);
		await verify(listAliasRequest('Int'), 2);

		const resultIdentity = (type: string) => 'internal fn answer(value: ' + type + ') -> ' + type + ' => value\n';
		const resultCaller = 'import { answer } from "./helper.virune"\npub fn main() -> Int => match answer(Ok(42)) { Ok(x) => x, Err(_) => 0 }\n';
		const intResult = 'Result<Int, String>';
		await verify(project(resultCaller, resultIdentity(intResult)), 42);
		await verify(project(resultCaller.replace('Ok(42)', 'Err("failed")'), resultIdentity(intResult)), 0);
		for (const [type, successValue, failureValue] of [
			['Result<Bool, Float>', 'true', '1.5'],
			['Result<String, Unit>', '"ok"', 'Unit'],
		] as const) {
			const caller = resultCaller.replace('Ok(x) => x', 'Ok(_) => 42');
			await verify(project(caller.replace('Ok(42)', 'Ok(' + successValue + ')'), resultIdentity(type)), 42);
			await verify(project(caller.replace('Ok(42)', 'Err(' + failureValue + ')'), resultIdentity(type)), 0);
		}

		// The argument is an already resolved Result, not a constructor whose
		// type could be inferred anew from the provider's changed signature.
		const typedResultCaller = 'import { answer } from "./helper.virune"\nfn supplied() -> Result<Int, String> => Ok(42)\npub fn main() -> Int => match answer(supplied()) { Ok(x) => x, Err(_) => 0 }\n';
		await verify(project(typedResultCaller, resultIdentity(intResult)), 42);
		const resultDrift = project(typedResultCaller, resultIdentity('Result<Int, Bool>'));
		const resultRejection = await verify(resultDrift, 'L2043');
		assert.deepEqual(projectCompilerResultToKernelOutput(resultRejection).diagnostics, (await compileWithLegacyKernel(resultDrift)).diagnostics);
		await verify(project(typedResultCaller, resultIdentity(intResult)), 42);

		// Test the return edge separately: the provider's changed result is
		// received by a function with its own fixed parameter type.
		const resultReturn = (type: string, body = 'Ok(value)') => 'internal fn answer(value: Int) -> ' + type + ' => ' + body + '\n';
		const resultReturnCaller = 'import { answer } from "./helper.virune"\nfn consume(value: Result<Int, String>) -> Int => match value { Ok(x) => x, Err(_) => 0 }\npub fn main() -> Int => consume(answer(42))\n';
		await verify(project(resultReturnCaller, resultReturn(intResult)), 42);
		await verify(project(resultReturnCaller, resultReturn(intResult, 'Err("failed")')), 0);
		const returnDrift = project(resultReturnCaller, resultReturn('Result<Int, Bool>'));
		const returnRejection = await verify(returnDrift, 'L2043');
		assert.deepEqual(projectCompilerResultToKernelOutput(returnRejection).diagnostics, (await compileWithLegacyKernel(returnDrift)).diagnostics);
		await verify(project(resultReturnCaller, resultReturn(intResult)), 42);

		const aliasResult = project(typedResultCaller.replace('Ok(x) => x', 'Ok(_) => 42'), 'import { Count } from "./types.virune"\n' + resultIdentity('Result<Count, String>'));
		const resultAliasRequest = (type: string): ProjectInput => ({
			...aliasResult, sources: [...aliasResult.sources, { path: 'src/types.virune', text: 'pub type Count = ' + type + '\n' }],
		});
		await verify(resultAliasRequest('Int'), 42);
		const resultAliasDrift = resultAliasRequest('Bool');
		const resultAliasRejection = await verify(resultAliasDrift, 'L2043');
		assert.deepEqual(projectCompilerResultToKernelOutput(resultAliasRejection).diagnostics, (await compileWithLegacyKernel(resultAliasDrift)).diagnostics);
		await verify(resultAliasRequest('Int'), 42);

		await verify(project(resultCaller.replace('./helper.virune', '../node_modules/library/src/helper.virune'),
			resultIdentity(intResult), app, 'node_modules/library/src/helper.virune'), 'L4004');
		await verify(project('pub import { answer } from "./helper.virune"\npub fn main() -> Int => 42\n', resultIdentity(intResult)), 'L4018');

		// Excluded compound forms and malformed arity retain the current
		// fail-closed diagnostic rather than acquiring a scalar Result witness.
		for (const [annotation, code] of [
			['Result<Int, String, Bool>', 'SHP3312'],
			['Result<Int>', 'SHP3312'],
			['Result<Int, Result<Int, String, Bool>>', 'SHP3312'],
			['Result<Int, List<String, Bool>>', 'L0002'],
			['Result<Int?, String>', 'SHP3312'],
			['Result<Option<Int>, String>', 'SHP3312'],
			['Result<Int, List<String>>', 'SHP3312'],
			['Result<Int, String>?', 'SHP3312'],
			['Option<Result<Int, String>>', 'SHP3312'],
			['Result<Token, String>', 'SHP3312'],
		] as const) {
			const request = project('import { answer } from "./helper.virune"\npub fn main() -> Int => 42\n',
				(annotation.includes('Token') ? 'pub record Token { value: Int }\n' : '') +
				'internal fn answer(value: ' + annotation + ') -> Int => 0\n');
			const cold = compileWithProjectCompilerBoundary(module, request);
			assert.equal(cold.accepted, false, annotation);
			assert.deepEqual(cold.diagnostics.map(value => value.code), [code], annotation);
			assert.deepEqual(cold.emittedModules, []);
			const checked = sessions.get(request.entryPath)!;
			assert.deepEqual(product(checked.compile(request)), product(cold));
			assert.deepEqual(product(checked.compile(request)), product(cold));
		}
		await verify(project(resultCaller, resultIdentity(intResult)), 42);

		const typeModule = 'src/types.virune';
		const scalarSource = 'pub type Count = Int\n';
		const aliasProject = (consumer: string, provider: string, types = scalarSource): ProjectInput => {
			const base = project(consumer, provider);
			return { ...base, sources: [...base.sources, { path: typeModule, text: types }] };
		};
		const provider = 'import { Count } from "./types.virune"\ninternal fn answer(value: Count) -> Int => value\n';
		const direct = 'import { answer } from "./helper.virune"\npub fn main() -> Int => answer(42)\n';
		const first = await verify(aliasProject(direct, provider), 42);
		assert.deepEqual(first.exportedSymbols.map(value => value.name).sort(), ['Count', 'main']);

		const renamedProvider = 'import { Count as Scalar } from "./types.virune"\ninternal fn answer(value: Scalar) -> Scalar => value\n';
		const renamed = invoke('./helper.virune').replace('class(41)', 'if class(42) == class(42) then 42 else 0');
		const both = aliasProject(renamed, renamedProvider);
		await verify(both, 42);
		const stringSource = scalarSource.replace('Int', 'String');
		await verify(aliasProject(renamed, renamedProvider, stringSource), 'L2043');
		await verify(aliasProject(renamed.replaceAll('class(42)', 'class("ok")'), renamedProvider, stringSource), 42);
		await verify(both, 42);

		const alsoPublic = renamedProvider + 'pub fn publicAnswer(value: Scalar) -> Scalar => value\n';
		await verify(aliasProject(renamed.replace('answer as class', 'answer as class, publicAnswer'), alsoPublic), 'L4011');
		const hiddenAlias = aliasProject(direct, provider, scalarSource.replace('pub type', 'type'));
		const hidden = compileWithProjectCompilerBoundary(module, hiddenAlias);
		assert.deepEqual(hidden.diagnostics.map(value => value.code), ['SHP3312']);
		assert.deepEqual(hidden.emittedModules, []);
		assert.ok((await compileWithLegacyKernel(hiddenAlias)).diagnostics.some(value => value.code === 'L4004'));

		const privateLocal = 'type Count = Int\ninternal fn answer(value: Count) -> Int => value\n';
		const publicLocal = privateLocal.replace('type Count', 'pub type Count');
		await verify(project(direct, publicLocal), 42);
		await verify(project(direct, privateLocal), 'L4010');
		await verify(project(direct, publicLocal), 42);
		const returnOnly = privateLocal.replace('(value: Count) -> Int', '(value: Int) -> Count');
		await verify(project(direct, returnOnly), 'L4010');
		const repeated = await verify(project(direct, privateLocal.replace('-> Int', '-> Count')), 'L4010');
		assert.equal(repeated.diagnostics.filter(value => value.code === 'L4010').length, 1);
		await verify(project(direct, privateLocal.replace('type Count = Int', 'type Count = Underlying\ntype Underlying = Int')), 'L4010');
		await verify(project(direct, 'type Count = Int\nfn identity(value: Count) -> Count => value\ninternal fn answer(value: Int) -> Int => identity(value)\n'), 42);
	});
});

test('internal record signatures carry declaration identity and record facts through checked revisions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('internal-nominal-closure', exports.parseFrontendContract, () => {}),
			exports.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const model = [
			'pub record Position { offset: Int }',
			'pub record Span { start: Position }',
			'pub record Token { span: Span }',
			'pub fn makeSpan(value: Int) -> Span => Span { start: Position { offset: value } }',
			'',
		].join('\n');
		const lexer = 'import { Token, makeSpan } from "./model.virune"\ninternal fn read(value: Int) -> Token => Token { span: makeSpan(value) }\n';
		const caller = (extra: string, body: string) => 'import { read } from "./lexer.virune"\n' + extra + 'pub fn main() -> Int {\n' + body + '\n}\n';
		const main = caller('', 'return read(42).span.start.offset');
		const fixture = (consumer: string, producer = lexer, declarations = model, includeOther = false): ProjectInput => ({
			...input,
			entryPath: 'src/main.virune',
			sources: [
				{ path: 'src/lexer.virune', text: producer },
				{ path: 'src/main.virune', text: consumer },
				{ path: 'src/model.virune', text: declarations },
				...(includeOther ? [{ path: 'src/other.virune', text: model }] : []),
			],
		});
		const shapeEdit = model.replace('offset: Int', 'offset: Bool').replace('offset: value', 'offset: value == 0');
		const eqModel = model.replace(/pub record (Position|Span|Token) /gu, 'pub record $1 derives Eq ');
		const derivedModel = eqModel.replaceAll('derives Eq ', 'derives Eq, Hash, Json ');
		const aliasLexer = lexer.replace('{ Token, makeSpan }', '{ Token as ResultToken, makeSpan }')
			.replace('-> Token => Token {', '-> ResultToken => ResultToken {');
		const batchModel = 'pub record Item { value: Int }\npub record Batch { items: List<Item> }\n';
		const batchLexer = 'import { Batch, Item } from "./model.virune"\ninternal fn read(value: Int) -> Batch => Batch { items: [Item { value: value }] }\n';
		const batchCaller = caller('', 'return List.length(read(42).items) + 41');
		const consume = aliasLexer + 'internal fn consume(token: ResultToken) -> Int => token.span.start.offset\n';
		const pass = caller('', 'return consume(read(42))').replace('{ read }', '{ read, consume }');
		const impostor = caller('import { Token, makeSpan } from "./other.virune"\n', 'return consume(Token { span: makeSpan(42) })')
			.replace('{ read }', '{ consume }');
		const parameterOnly = 'import { Token } from "./model.virune"\ninternal fn consume(token: Token) -> Int => token.span.start.offset\n';
		const directArgument = impostor.replace('./other.virune', './model.virune');
		const equality = caller('', 'if read(42) == read(42) && read(42) != read(43) {\nreturn 42\n}\nreturn 0');
		const dependency = (signature: string): ProjectInput => ({
			...input,
			entryPath: 'src/main.virune',
			sources: [
				{ path: 'node_modules/library/src/model.virune', text: 'pub record Token { value: Int }\n' },
				{ path: 'src/lexer.virune', text: 'import { Token as Output } from "../node_modules/library/src/model.virune"\n' + signature },
				{ path: 'src/main.virune', text: caller('import { Token as Local } from "../node_modules/library/src/model.virune"\n',
					'let token: Local = read(42)\nreturn token.value') },
			],
		});
		const readDependency = 'internal fn read(value: Int) -> Output => Output { value: value }\n';
		for (const [project, expected] of [
			[fixture(batchCaller, batchLexer, batchModel), 42],
			[fixture(batchCaller, batchLexer, batchModel.replace('value: Int', 'value: Bool')), 'L2043'],
			[fixture(batchCaller, batchLexer, batchModel), 42],
			[dependency(readDependency), 42],
			[dependency(readDependency.replace('internal fn', 'fn')), 'L4004'],
			[dependency(readDependency), 42],
			[fixture(directArgument, parameterOnly), 42],
			[fixture(directArgument, parameterOnly, shapeEdit), 'L2043'],
			[fixture(directArgument, parameterOnly), 42],
			[fixture(impostor, parameterOnly, model, true), 'L2043'],
			[fixture(pass, consume), 42],
			[fixture(impostor, consume, model, true), 'L2043'],
			[fixture(pass, consume), 42],
			[fixture(main), 42],
			[fixture(caller('import { Token as Expected } from "./model.virune"\n', 'let token: Expected = read(42)\nreturn token.span.start.offset')), 42],
			[fixture(caller('import { Token } from "./other.virune"\n', 'let token: Token = read(42)\nreturn token.span.start.offset'), lexer, model, true), 'L2043'],
			[fixture(main, lexer, shapeEdit), 'L2043'],
			[fixture(main), 42],
			[fixture(main, lexer.replace('internal fn', 'pub fn')), 'L4011'],
			[fixture(main, lexer.replace('internal fn', 'fn')), 'L4004'],
			[fixture(main, aliasLexer, eqModel), 42],
			[fixture(main, aliasLexer, eqModel.replace('Position derives Eq', 'Position')), 'L2061'],
			[fixture(main, aliasLexer, eqModel), 42],
			[fixture(main, aliasLexer, eqModel.replace('Token derives Eq', 'Token derives Eq, Mystery')), 'L2003'],
			[fixture(main, aliasLexer, eqModel.replace('Token derives Eq', 'Token derives Eq, Eq')), 'L2060'],
			[fixture(main, aliasLexer, eqModel.replace('Token derives Eq', 'Token derives Eq, Hash')), 'L2093'],
			[fixture(main, aliasLexer, eqModel.replace('Token derives Eq', 'Token derives Eq, Json')), 'L2062'],
			[fixture(equality, aliasLexer, derivedModel), 42],
		] as const) {
			const cold = compileWithProjectCompilerBoundary(module, project);
			const stable = await compileWithLegacyKernel(project);
			const warm = session.compile(project);
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.emittedModules, cold.emittedModules);
			assert.equal(cold.accepted, stable.accepted, JSON.stringify(cold.diagnostics));
			if (typeof expected === 'number') {
				assert.ok(cold.accepted);
				const preview = await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(cold));
				assert.equal(preview.panic, null);
				assert.equal(preview.returnValue, expected);
				assert.equal((await executeKernelOutputWithNode(project, stable)).returnValue, expected);
			} else {
				assert.ok(!cold.accepted);
				const diagnostic = cold.diagnostics.find(diagnostic => diagnostic.code === expected);
				const legacy = stable.diagnostics.find(diagnostic => diagnostic.code === expected);
				assert.ok(diagnostic && legacy);
				if (project.sources[0]?.text === aliasLexer) {
					assert.equal(diagnostic.sourcePath, 'src/model.virune');
					assert.equal(diagnostic.message, legacy.message);
					assert.equal(diagnostic.span.start.offset, legacy.span.start.offset);
				}
				assert.deepEqual(cold.emittedModules, []);
			}
		}
	});
});

test('only record declarations supply constructors through local and imported names', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('alias-constructor', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const model = 'pub record Token { value: Int }\npub type Part = Token\n';
		for (const [header, name, valid] of [
			[model, 'Token', true],
			[model, 'Part', false],
			['import { Part as Local } from "./model.virune"\n', 'Local', false],
			['import { Token as Local } from "./model.virune"\n', 'Local', true],
			[model, 'Token', true],
		] as const) {
			const text = header + 'pub fn main() -> Int {\nlet item = ' + name + ' { value: 42 }\nreturn item.value\n}\n';
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				...(header === model ? [] : [{ path: 'src/model.virune', text: model }]),
			] };
			const stable = await compileWithLegacyKernel(project);
			const cold = compileWithProjectCompilerBoundary(compiler, project);
			const { stats: _fresh, ...fresh } = cold;
			const { stats: _cached, ...cached } = session.compile(project);
			assert.deepEqual(cached, fresh);
			assert.equal(stable.accepted, valid, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, valid, name + JSON.stringify(fresh.diagnostics));
			if (valid) {
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(cold))).returnValue, 42);
			} else {
				assert.equal(stable.diagnostics[0]?.code, 'L2024');
				assert.equal(fresh.diagnostics[0]?.code, 'L2024');
				assert.equal(fresh.diagnostics[0]?.message, stable.diagnostics[0]?.message);
				assert.deepEqual(fresh.emittedModules, []);
			}
		}
	});
});

test('unavailable imported return types retain independent and dependent body diagnostics across visibility changes', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('unavailable-return', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const viaParser of [false, true]) {
			for (const [visibility, body] of [
				['internal', '=> read().value'],
				['pub', '=> read().value'],
				['pub', '=> read().value'],
				['pub', '{\n let token = read()\n return token.value\n}'],
				['pub', '=> false'],
				['pub', '=> 42'],
				['internal', '=> read().value'],
			]) {
				const consumer = '//! 🎲\r\nimport { scan as read } from "./lexer.virune"\r\n';
				const sources = [
					{ path: 'src/lexer.virune', text: 'import { Token } from "./model.virune"\n' + visibility + ' fn scan() -> Token => Token { value: 42 }\n' },
					{ path: entryPath, text: viaParser
						? 'import { parse } from "./parser.virune"\npub fn main() -> Int => parse()\n'
						: consumer + 'pub fn main() -> Int ' + body + '\n' },
					{ path: 'src/model.virune', text: 'pub record Token { value: Int }\n' },
				];
				if (viaParser) sources.push({ path: 'src/parser.virune', text: consumer + 'pub fn parse() -> Int ' + body + '\n' });
				const project = { ...input, entryPath, sources };
				const legacy = await compileWithLegacyKernel(project);
				const fresh = compileWithProjectCompilerBoundary(module, project);
				assert.deepEqual({ ...session.compile(project), stats: fresh.stats }, fresh);
				assert.equal(legacy.accepted, visibility === 'internal', JSON.stringify(legacy.diagnostics));
				assert.equal(fresh.accepted, legacy.accepted);
				assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, legacy.diagnostics);
				if (fresh.accepted) {
					assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(fresh))).returnValue, 42);
				} else {
					assert.deepEqual(fresh.emittedModules, []);
				}
			}
		}
	});
});

test('a public alias can target an explicitly imported record without losing its provider', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('alias-of-import', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const field of ['Int', 'String', 'Int']) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: 'import { Ticket as Pass } from "./model.virune"\npub type Wrap = Pass\npub fn main() -> Int {\nlet t: Wrap = Pass { value: 42 }\nreturn t.value\n}\n' },
				{ path: 'src/model.virune', text: 'pub record Ticket { value: ' + field + ' }\n' },
			] };
			const stable = await compileWithLegacyKernel(project);
			assert.equal(stable.accepted, field === 'Int', JSON.stringify(stable.diagnostics));
			const fresh = compileWithProjectCompilerBoundary(module, project);
			assert.deepEqual({ ...session.compile(project), stats: fresh.stats }, fresh);
			assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
			if (fresh.accepted) {
				assert.deepEqual(fresh.exportedSymbols.map(item => item.name), ['Wrap', 'main', 'Ticket']);
				assert.deepEqual(new Set(fresh.exportedSymbols), new Set(stable.exportedSymbols));
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(fresh))).returnValue, 42);
			} else {
				assert.equal(fresh.diagnostics[0]?.code, 'L2043');
				assert.deepEqual(fresh.emittedModules, []);
			}
		}
		for (const name of ['read', 'Wrap']) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: 'import { ' + name + ' } from "./helper.virune"\npub fn main() -> Int => 42\n' },
				{ path: 'src/helper.virune', text: 'import { Ticket as Pass } from "./model.virune"\npub type Wrap = Pass\npub fn read(t: Wrap) -> Int => 42\n' },
				{ path: 'src/model.virune', text: 'pub record Ticket { value: Int }\n' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const unavailable = stable.diagnostics.find(item => item.code === 'L4011');
			assert.ok(unavailable);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			assert.deepEqual({ ...session.compile(project), stats: fresh.stats }, fresh);
			assert.equal(fresh.accepted, false, name);
			assert.equal(fresh.diagnostics[0]?.code, unavailable.code);
			assert.equal(fresh.diagnostics[0]?.message, unavailable.message);
			assert.deepEqual(fresh.emittedModules, []);
		}
	});
});

test('public record aliases preserve the declaring module across return target edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('public-alias-return', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const [binding, annotation] of [['make', ''], ['Part, make', 'Part'], ['make, Part as Local', 'Local']] as const) {
			const reader = annotation ? 'fn read(item: ' + annotation + ') -> Int => item.value\n' : '';
			const body = annotation ? 'read(make())' : 'make().value';
			for (const target of ['Token', 'Label', 'Token']) {
				const project = { ...input, entryPath, sources: [
					{ path: entryPath, text: 'import { ' + binding + ' } from "./model.virune"\n' + reader + 'pub fn main() -> Int => ' + body + '\n' },
					{ path: 'src/model.virune', text: [
						'pub record Token { value: Int }',
						'pub record Label { value: String }',
						'pub type Part = ' + target,
						'pub fn make() -> Part => ' + (target === 'Token' ? 'Token { value: 42 }' : 'Label { value: "x" }'),
						'',
					].join('\n') },
				] };
				const stable = await compileWithLegacyKernel(project);
				const cold = compileWithProjectCompilerBoundary(compiler, project);
				const { stats: _freshStats, ...preview } = cold;
				const { stats: _warmStats, ...warm } = session.compile(project);
				assert.deepEqual(warm, preview);
				assert.equal(stable.accepted, target === 'Token', JSON.stringify(stable.diagnostics));
				assert.equal(preview.accepted, stable.accepted, JSON.stringify(preview.diagnostics));
				assert.deepEqual(preview.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
				if (stable.accepted) {
					assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(cold))).returnValue, 42);
				} else {
					assert.deepEqual(preview.emittedModules, []);
				}
			}
		}
		// The alias name and layout match, but the declarations have different owners.
		const model = 'pub record Token { value: Int }\npub type Part = Token\npub fn make() -> Part => Token { value: 42 }\n';
		const mixed = { ...input, entryPath, sources: [
			{ path: entryPath, text: [
				'import { Part } from "./model.virune"',
				'import { make } from "./other.virune"',
				'fn read(item: Part) -> Int => item.value',
				'pub fn main() -> Int => read(make())',
				'',
			].join('\n') },
			{ path: 'src/model.virune', text: model },
			{ path: 'src/other.virune', text: model },
		] };
		const legacy = await compileWithLegacyKernel(mixed);
		const { stats: _freshMixed, ...freshMixed } = compileWithProjectCompilerBoundary(compiler, mixed);
		const { stats: _warmMixed, ...warmMixed } = session.compile(mixed);
		assert.deepEqual(warmMixed, freshMixed);
		assert.equal(legacy.diagnostics[0]?.code, 'L2043');
		assert.equal(warmMixed.diagnostics[0]?.code, 'L2043');
		assert.deepEqual(warmMixed.emittedModules, []);
		for (const field of ['Int', 'String']) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: 'import { Part } from "./model.virune"\npub fn main() -> Int => 42\n' },
				{ path: 'src/model.virune', text: 'pub record Token { value: ' + field + ' }\npub type Part = Token\n' },
			] };
			const { stats: _cold, ...fresh } = compileWithProjectCompilerBoundary(compiler, project);
			const { stats, ...actual } = session.compile(project);
			assert.deepEqual(actual, fresh);
			assert.equal(actual.accepted, true, JSON.stringify(actual.diagnostics));
			if (field === 'String') assert.equal(stats.reusedCheckedModules, 1);
		}
	});
});

test('direct generic record imports specialize at the use site with provider identity', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('imported-application', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const [name, field, valid, explicit = true] of [
			['Box', 'T', true],
			['Local', 'T', true],
			['Local', 'String', false],
			['Local', 'T', true],
			['Box', 'T', true],
			['Box', 'T', true, false],
			['Local', 'T', true, false],
			['Local', 'String', false, false],
			['Local', 'T', true, false],
		] as const) {
			const binding = name === 'Box' ? name : 'Box as Local';
			const source = [
				'import { ' + binding + ' } from "./model.virune"',
				'pub fn main() -> Int {',
				'let box: ' + name + '<Int> = ' + name + (explicit ? '<Int>' : '') + ' { value: 42 }',
				'return box.value',
				'}',
				'',
			].join('\n');
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: source },
				{ path: 'src/model.virune', text: 'pub record Box<T> { value: ' + field + ' }\n' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const cold = compileWithProjectCompilerBoundary(compiler, project);
			const { stats: _coldStats, ...fresh } = cold;
			const { stats: _stats, ...warm } = session.compile(project);
			assert.deepEqual(warm, fresh);
			assert.equal(stable.accepted, valid, JSON.stringify(stable.diagnostics));
			assert.equal(warm.accepted, valid, JSON.stringify(warm.diagnostics));
			if (valid) {
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(cold))).returnValue, 42);
			} else {
				assert.equal(warm.diagnostics[0]?.code, stable.diagnostics[0]?.code);
				assert.deepEqual(warm.emittedModules, []);
			}
		}
		for (const constructor of ['Right<Int>', 'Right']) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: [
					'import { Box as Left } from "./a.virune"',
					'import { Box as Right } from "./b.virune"',
					'pub fn main() -> Int {',
					'let x: Left<Int> = ' + constructor + ' { value: 42 }',
					'return x.value',
					'}',
					'',
				].join('\n') },
				{ path: 'src/a.virune', text: 'pub record Box<T> { value: T }\n' },
				{ path: 'src/b.virune', text: 'pub record Box<T> { value: T }\n' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const { stats: _freshStats, ...fresh } = compileWithProjectCompilerBoundary(compiler, project);
			const { stats: _warmStats, ...warm } = session.compile(project);
			assert.deepEqual(warm, fresh);
			assert.equal(stable.accepted, false);
			assert.equal(warm.accepted, false);
			assert.deepEqual(warm.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
			assert.deepEqual(warm.emittedModules, []);
		}
	});
});

test('explicit generic record applications check substituted fields on every revision', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('specialized-record-return', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const explicit of [true, false]) {
			for (const [arg, value, output, valid, field = 'T'] of [
				['Int', '42', 'Int', true],
				['Int', '43', 'Int', true],
				['Int', 'Some(42)', 'Int?', true, 'T?'],
				['Int', 'Some("wrong")', 'Int?', false, 'T?'],
				['Int', '[42]', 'List<Int>', true, 'List<T>'],
				['Int', '["wrong"]', 'List<Int>', false, 'List<T>'],
				['Int', 'Some(42)', 'Int?', true, 'Option<T>'],
				['Int', '"wrong"', 'Int', false],
				['String', '"ok"', 'Int', false],
				['String', '"ok"', 'String', true],
				['Int', '42', 'Int', true],
			] as const) {
				const constructor = explicit ? 'Box<' + arg + '>' : 'Box';
				const model = 'pub record Box<T> { value: ' + field + ' }\npub fn make() -> Box<' + arg + '> => ' + constructor + ' { value: ' + value + ' }\n';
				const project = { ...input, entryPath, sources: [
					{ path: entryPath, text: 'import { make } from "./model.virune"\npub fn main() -> ' + output + ' => make().value\n' },
					{ path: 'src/model.virune', text: model },
				] };
				const stable = await compileWithLegacyKernel(project);
				const cold = compileWithProjectCompilerBoundary(compiler, project);
				const { stats: _coldStats, ...fresh } = cold;
				const { stats, ...warm } = session.compile(project);
				assert.deepEqual(warm, fresh);
				assert.equal(stable.accepted, valid, JSON.stringify(stable.diagnostics));
				assert.equal(warm.accepted, valid, JSON.stringify(warm.diagnostics));
				if (valid) {
					const expected = (await executeKernelOutputWithNode(project, stable)).returnValue;
					assert.deepEqual((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(cold))).returnValue, expected);
					if (value === '43') assert.equal(stats.reusedCheckedModules, 1);
				} else {
					assert.deepEqual(warm.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
					assert.deepEqual(warm.emittedModules, []);
				}
			}
		}
		for (const [declaration, application, accepted] of [
			['pub record Marker<T> {}', 'Marker<Int>', true],
			['pub record Marker<T> { value: T }', 'Marker<Int>', false],
			['pub record Marker<T> {}', 'Marker<Int, Int>', false],
			['pub record Marker<T> {}', 'Missing<Int>', false],
			['pub record Marker<T> {}', 'Marker<String>', true],
		] as const) {
			const text = declaration + '\npub fn main() -> ' + application + ' => ' + application + ' {}\n';
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const { stats: _cold, ...fresh } = compileWithProjectCompilerBoundary(compiler, project);
			const { stats: _warm, ...warm } = session.compile(project);
			assert.deepEqual(warm, fresh);
			assert.equal(stable.accepted, accepted, JSON.stringify(stable.diagnostics));
			assert.equal(warm.accepted, accepted, JSON.stringify(warm.diagnostics));
			if (!accepted) assert.deepEqual(warm.emittedModules, []);
		}
		for (const [fields, accepted] of [['', true], ['value: T', false], ['', true]] as const) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: 'import { Marker as Local } from "./model.virune"\npub fn main() -> Int {\nlet x = Local<Int> {}\nreturn 42\n}\n' },
				{ path: 'src/model.virune', text: 'pub record Marker<T> { ' + fields + ' }\n' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const { stats: _cold, ...fresh } = compileWithProjectCompilerBoundary(compiler, project);
			const { stats: _warm, ...warm } = session.compile(project);
			assert.deepEqual(warm, fresh);
			assert.equal(stable.accepted, accepted, JSON.stringify(stable.diagnostics));
			assert.equal(warm.accepted, accepted, JSON.stringify(warm.diagnostics));
		}
		for (const [args, expr, expected] of [
			['String, Int', '42', undefined],
			['Int, String', '42', 'L2043'],
			['String, Int, Int', '42', 'L2046'],
			['String, Int', '43', undefined],
		] as const) {
			const source = [
				'pub record Duo<A, B> { left: A, right: B }',
				'pub fn main() -> Int => Duo<' + args + '> { left: ' + (args.startsWith('Int') ? '0' : '"ok"') + ', right: ' + expr + ' }.right',
				'',
			].join('\n');
			const project = { ...input, entryPath, sources: [{ path: entryPath, text: source }] };
			const stable = await compileWithLegacyKernel(project);
			const cold = compileWithProjectCompilerBoundary(compiler, project);
			const { stats: _cold, ...fresh } = cold;
			const { stats: _cached, ...cached } = session.compile(project);
			assert.deepEqual(cached, fresh);
			assert.equal(stable.diagnostics[0]?.code, expected, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.diagnostics[0]?.code, expected, JSON.stringify(fresh.diagnostics));
			assert.equal(fresh.accepted, expected === undefined);
			if (fresh.accepted) {
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(cold))).returnValue, Number(expr));
			}
		}
	});
});

test('nested callable and list parameters retain their types and execute like Legacy', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [text, expected] of [
			['fn double(x: Int) -> Int => x + x\nfn apply(f: fn(Int) -> Int) -> Int => f(21)\nfn chain(f: fn(fn(Int) -> Int) -> Int) -> Int => f(double)\npub fn main() -> Int => chain(apply)', 42],
			['fn get() -> Int => 42\nfn apply(f: fn() -> Int) -> Int => f()\npub fn main() -> Int => apply(get)', 42],
			['fn apply(f: fn(Int) -> Int) -> Int => f("bad")\npub fn main() -> Int => 42', null],
			['fn size(x: List<List<Int>>) -> Int => List.length(x)\npub fn main() -> Int => size([[1], [2]])', 2],
			['fn size(x: List<List<Int>>) -> Int => List.length(x)\npub fn main() -> Int => size([["bad"]])', null],
		] as const) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text: text + '\n' }] };
			const stable = await compileWithLegacyKernel(request);
			const result = await kernel.compile(request);
			assert.equal(stable.accepted, expected !== null);
			assert.equal(result.accepted, stable.accepted, JSON.stringify(result.diagnostics));
			assert.deepEqual(result.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
			if (expected === null) assert.deepEqual(result.emittedModules, []);
			else {
				const execution = await executeKernelOutputWithNode(request, result);
				assert.equal(execution.returnValue, expected);
				assert.deepEqual(execution, await executeKernelOutputWithNode(request, stable));
			}
		}
	});
});

test('callback parameter and result types resolve in the declaring module', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const type of ['fn(Item) -> Int', 'fn(Int) -> Item', 'fn(fn(Item) -> Int) -> Int', 'fn(Result<Item, String>) -> Int']) {
			for (const same of [true, false, true]) {
				const request = { ...input, entryPath, sources: [
					{ path: 'src/helper.virune', text: `pub record Item { x: Int }\npub fn read(f: ${type}) -> Int => 42\n` },
					{ path: entryPath, text: `import { read${same ? ', Item' : ''} } from "./helper.virune"\n${same ? '' : 'record Item { x: Int }\n'}fn use(f: ${type}) -> Int => read(f)\npub fn main() -> Int => 42\n` },
				] };
				const stable = await compileWithLegacyKernel(request);
				const result = await kernel.compile(request);
				assert.equal(stable.accepted, same);
				assert.equal(result.accepted, same, JSON.stringify(result.diagnostics));
				assert.deepEqual(result.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
			}
		}
	});
});

test('function-only imports keep nominal leaves in wrapped parameters and results without introducing a name', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('function-only-bindings', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		for (const [type, literal] of [
			['(Item, Int)', '(VALUE, 1)'],
			['(Int, (Item, Int))', '(2, (VALUE, 1))'],
			['List<(Item, Int)>', '[(VALUE, 1)]'],
			['List<Item>', '[VALUE]'],
			['Item', 'VALUE'],
		] as const) {
			const record = 'pub record Item { value: Int }';
			const read = `pub fn read(p: ${type}) -> Int => 42`;
			const make = `pub fn make() -> ${type} => ${literal.replace('VALUE', 'Item { value: 42 }')}`;
			for (const [imports, local, call] of [
				['read', 'record Item { value: String }', literal.replace('VALUE', 'Item { value: "x" }')],
				['read, make', '', 'make()'],
				['read, make as first', 'record Item { value: Int }', literal.replace('VALUE', 'Item { value: 42 }')],
				['read, make', '', 'make()'],
			]) {
				const request = { ...input, entryPath, sources: [
					{ path: 'src/helper.virune', text: [record, read, make, ''].join('\n') },
					{ path: entryPath, text: `import { ${imports} } from "./helper.virune"\n${local}\npub fn main() -> Int => read(${call})\n` },
				] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				const checked = session.compile(request);
				assert.equal(stable.accepted, local === '');
				assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
				assert.deepEqual({ ...checked, stats: fresh.stats }, fresh);
				if (stable.accepted) {
					assert.deepEqual(fresh.diagnostics, []);
					assert.equal((await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(fresh))).returnValue, 42);
				} else {
					assert.deepEqual(stable.diagnostics.map(d => d.code), ['L2043']);
					assert.deepEqual(fresh.diagnostics.map(d => [d.code, d.sourcePath]), [['L2043', entryPath]]);
					assert.deepEqual(fresh.emittedModules, []);
				}
			}
		}
		// Pass a value parameter rather than constructing a record: a
		// constructor error must not conceal a missing signature binding.
		for (const argument of ['Option<Int>', 'List<Option<Int>>', 'Result<List<Int>, String>', 'Key']) {
			const type = `Item<${argument}>`;
			const request = { ...input, entryPath, sources: [
				{ path: 'src/helper.virune', text: `pub record Key {}\npub record Item<T> {}\npub fn read(p: (${type}, Int)) -> Int => 42\n` },
				{ path: entryPath, text: `import { read } from "./helper.virune"\nrecord Key {}\nrecord Item<T> {}\nfn use(p: ${type}) -> Int => read((p, 1))\npub fn main() -> Int => 42\n` },
			] };
			const stable = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), ['L2043']);
			assert.deepEqual(fresh.diagnostics.map(d => d.code), ['L2043']);
			assert.deepEqual({ ...session.compile(request), stats: fresh.stats }, fresh);
			assert.deepEqual(fresh.emittedModules, []);
		}
		// Empty records have no field facts. Closed generic applications must
		// be resolved as a whole even below another structural constructor.
		for (const [declaration, type, value] of [
			['record Item<T> {}', 'Item<Int>', 'Item<Int> {}'],
			['record Item<T> {}', 'Item<List<List<Int>>>', 'Item<List<List<Int>>> {}'],
			['record Item<T> {}', 'Item<fn(Int) -> String>', 'Item<fn(Int) -> String> {}'],
			['record Item<T> {}', 'Item<Option<Int>>', 'Item<Option<Int>> {}'],
			['record Item<T> {}', 'Item<List<Option<Int>>>', 'Item<List<Option<Int>>> {}'],
			['record Item<T> {}', 'Item<Result<List<String>, Option<Int>>>', 'Item<Result<List<String>, Option<Int>>> {}'],
			['record Item<T> {}', 'Item<Option<(Int, Int)>>', 'Item<Option<(Int, Int)>> {}'],
			['record Item<T> {}', 'Item<List<Int?>>', 'Item<List<Int?>> {}'],
			['record Item { value: Option<Int> }', 'Item', 'Item { value: Some(1) }'],
			['record Item { value: (Int, Int) }', 'Item', 'Item { value: (1, 2) }'],
			['record Item {}', 'Item', 'Item {}'],
			['record Item<T> { value: T }', 'Item<Int>', 'Item<Int> { value: 1 }'],
		] as const) {
			const pair = `(${type}, Int)`;
			const provider = `pub ${declaration}\npub fn make() -> ${pair} => (${value}, 1)\npub fn read(p: ${pair}) -> Int => 42\n`;
			for (const [names, body, accepted] of [
				['make', `let pair: ${pair} = make()\nreturn 42`, false],
				['read', `return read((${value}, 1))`, false],
				['make, read', 'return read(make())', true],
			] as const) {
				const request = { ...input, entryPath, sources: [
					{ path: 'src/helper.virune', text: provider },
					{ path: entryPath, text: `import { ${names} } from "./helper.virune"\n${declaration}\npub fn main() -> Int {\n${body}\n}\n` },
				] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				const checked = session.compile(request);
				assert.equal(stable.accepted, accepted);
				assert.equal(fresh.accepted, accepted, JSON.stringify(fresh.diagnostics));
				assert.deepEqual({ ...checked, stats: fresh.stats }, fresh);
				assert.deepEqual(fresh.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
				if (!accepted) assert.deepEqual(fresh.emittedModules, []);
			}
		}
	});
});

test('function-only public imports keep the provider record identity without binding its name', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('public-hidden-record-return', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const model = 'pub record Item derives Eq { value: Int }\npub fn make(value: Int) -> Item => Item { value: value }\n';
		const take = 'import { make } from "./model.virune"\n';
		const main = (body: string, header = take) => header + 'pub fn main() -> Int {\n' + body + '\n}\n';
		const read = main('let inferred = make(42)\nreturn inferred.value');
		const compare = (left: string, right: string) => `if ${left} == ${right} {\nreturn 42\n}\nreturn 0`;
		const changed = model.replace('{ value: Int }', '{ next: Int }').replace('{ value: value }', '{ next: value }');
		for (const [consumer, declaration, other, expected] of [
			[main('return 42', ''), model, false, 42],
			[read.replace('{ make }', '{ Item, make }'), model, false, 42],
			[read.replace('{ make }', '{ Item as Local, make }'), model, false, 42],
			[read, model, false, 42],
			[main(compare('make(42)', 'make(42)')), model, false, 42],
			[main(compare('make(42)', 'other(42)'), take + 'import { make as other } from "./other.virune"\n'), model, true, 'L2043'],
			[main('let local = Item { value: 42 }\n' + compare('local', 'make(42)'), take + 'record Item derives Eq { value: Int }\n'), model, false, 'L2043'],
			[main('let unavailable: Item = make(42)\nreturn 42'), model, false, 'L2040'],
			[main('let unavailable = Item { value: 0 }\nreturn make(42).value'), model, false, 'L2024'],
			[read, changed, false, 'L2014'],
			[read, model, false, 42],
			[read, model.replaceAll('Item', 'Renamed'), false, 42],
			[main('return 42', ''), model, false, 42],
		] as const) {
			const request: ProjectInput = {
				...input, entryPath,
				sources: [
					{ path: entryPath, text: consumer },
					{ path: 'src/model.virune', text: declaration },
					...(other ? [{ path: 'src/other.virune', text: model }] : []),
				],
			};
			const cold = compileWithProjectCompilerBoundary(compiler, request);
			const warm = session.compile(request);
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.emittedModules, cold.emittedModules);
			assert.equal(cold.accepted, stable.accepted);
			if (typeof expected === 'number') {
				assert.ok(cold.accepted && stable.accepted);
				for (const result of [projectCompilerResultToKernelOutput(cold), stable]) {
					const execution = await executeKernelOutputWithNode(request, result);
					assert.equal(execution.panic, null);
					assert.equal(execution.returnValue, expected);
				}
			} else {
				assert.ok(!cold.accepted && !stable.accepted);
				const previewError = cold.diagnostics.find(item => item.code === expected);
				const stableError = stable.diagnostics.find(item => item.code === expected);
				assert.ok(previewError && stableError, JSON.stringify(cold.diagnostics));
				assert.equal(previewError.sourcePath, stableError.sourcePath);
				assert.deepEqual(cold.emittedModules, []);
			}
		}
	});
});

test('function-only mixed record dependencies preserve checking identity without adding runtime tags', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('mixed-record-dependency', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const model = 'pub record Header derives Eq { accepted: Bool, labels: List<String>, hint: Int? }\npub fn read() -> Header => Header { accepted: true, labels: ["Eq"], hint: Some(42) }\n';
		const importHeader = 'import { read } from "./model.virune"\n';
		const entry = (body: string, extra = '') => importHeader + extra + 'pub fn main() -> Int {\n' + body + '\n}\n';
		const main = entry('let header = read()\nif header.accepted && List.length(header.labels) == 1 {\nreturn match header.hint { Some(value) => value, None => 0 }\n}\nreturn 0');
		const ownerChanged = model.replaceAll('labels', 'terms');
		const floatList = model.replace('List<String>', 'List<Float>').replace('["Eq"]', '[1.0]');
		const floatOption = model.replace('Int?', 'Float?').replace('Some(42)', 'Some(1.0)');
		const addHash = (value: string) => value.replace('derives Eq', 'derives Eq, Hash');
		const importOnly = entry('return 42');
		const compare = entry('if read() == other() {\nreturn 42\n}\nreturn 0', 'import { read as other } from "./other.virune"\n');
		for (const [consumer, declaration, other, expected] of [
			[main, model, false, 42],
			[main, ownerChanged, false, 'L2014'],
			[main, model, false, 42],
			[importOnly, addHash(floatList), false, 'List<Float>'],
			[importOnly, addHash(floatOption), false, 'Option<Float>'],
			[importOnly, floatOption.replace('derives Eq', 'derives Json'), false, 42],
			[compare, model, true, 'L2043'],
			[entry('let unavailable: Header = read()\nreturn 42'), model, false, 'L2040'],
			[main, model, false, 42],
		] as const) {
			const request: ProjectInput = {
				...input,
				entryPath,
				sources: [
					{ path: entryPath, text: consumer },
					{ path: 'src/model.virune', text: declaration },
					...(other ? [{ path: 'src/other.virune', text: model }] : []),
				],
			};
			const fresh = compileWithProjectCompilerBoundary(compiler, request);
			const cached = session.compile(request);
			const stable = await compileWithLegacyKernel(request);
			assert.equal(fresh.accepted, stable.accepted);
			assert.deepEqual(cached.diagnostics, fresh.diagnostics);
			assert.deepEqual(cached.emittedModules, fresh.emittedModules);
			if (typeof expected === 'number') {
				assert.ok(fresh.accepted && stable.accepted);
				const provider = fresh.emittedModules.find(item => item.sourcePath === 'src/model.virune');
				assert.ok(provider);
				assert.doesNotMatch(provider.code, /return makeRecord\(/u);
				for (const output of [projectCompilerResultToKernelOutput(fresh), stable]) {
					const run = await executeKernelOutputWithNode(request, output);
					assert.equal(run.panic, null);
					assert.equal(run.returnValue, expected);
				}
			} else {
				assert.ok(!fresh.accepted && !stable.accepted);
				assert.deepEqual(fresh.emittedModules, []);
				if (expected === 'List<Float>' || expected === 'Option<Float>') {
					assert.deepEqual(
						fresh.diagnostics.map(item => [item.code, item.message]),
						[
							['L2061', `Header cannot derive Eq because ${expected} does not support derived equality`],
							['L2093', `Header cannot derive Hash because ${expected} is not hashable`],
						],
					);
					const normalizeNotes = <T extends { code: string; notes?: readonly string[] }>({ notes = [], ...diagnostic }: T) => ({ ...diagnostic, notes });
					assert.deepEqual(fresh.diagnostics.map(normalizeNotes), stable.diagnostics.map(normalizeNotes));
				} else {
					assert.ok(fresh.diagnostics.some(item => item.code === expected));
					assert.ok(stable.diagnostics.some(item => item.code === expected));
				}
			}
		}
	});
});

function optionalFieldProject(input: ProjectInput, fieldType: string, value: string | null, expression: string, derive = ''): ProjectInput {
	const entryPath = 'src/main.virune';
	return {
		...input,
		entryPath,
		sources: [{
			path: entryPath,
			text: `record Payload${derive} {\n\tvalue: ${fieldType}\n}\n`
				+ `pub fn main() -> Int {\n\tlet payload = Payload {${value === null ? '' : ` value: ${value} `}}\n\treturn ${expression}\n}\n`,
		}],
	};
}

test('preview type-checks an explicit primitive Option field even when it is not read', async () => {
	await withGeneratedCompiler((module, input) => {
		const optional = 'Option<Int>';
		const wrong = compileWithProjectCompilerBoundary(module, optionalFieldProject(input, optional, 'Some(true)', '42'));
		assert.equal(wrong.accepted, false);
		assert.deepEqual(wrong.diagnostics.map(item => [item.code, item.message]), [['L2043', 'Bool cannot be used as Int']]);
		assert.deepEqual(wrong.emittedModules, []);
		const postfix = compileWithProjectCompilerBoundary(module, optionalFieldProject(input, 'Int?', 'Some(true)', '42'));
		assert.deepEqual(wrong.diagnostics.map(item => [item.code, item.message]), postfix.diagnostics.map(item => [item.code, item.message]));
		const missing = compileWithProjectCompilerBoundary(module, optionalFieldProject(input, optional, null, '42'));
		assert.equal(missing.accepted, false);
		assert.deepEqual(missing.diagnostics.map(item => [item.code, item.message]), [['L2027', 'Missing record field value']]);
		const oldShape = compileWithProjectCompilerBoundary(module, optionalFieldProject(input, optional, 'Some(42)', '42'));
		assert.equal(oldShape.accepted, true);
		assert.doesNotMatch(oldShape.emittedModules[0]!.code, /\bmakeRecord\(/u);
	});
});

test('preview resolves Some and None in primitive explicit Option fields without changing record layout', async () => {
	await withGeneratedCompiler((module, input) => {
		const read = 'match payload.value { Some(item) => item, None => 0 }';
		for (const value of ['Some(42)', 'None']) {
			const explicit = compileWithProjectCompilerBoundary(module, optionalFieldProject(input, 'Option<Int>', value, read));
			assert.equal(explicit.accepted, true, JSON.stringify(explicit.diagnostics));
			assert.deepEqual(explicit.diagnostics, []);
			assert.equal(explicit.emittedModules.length, 1);
			assert.doesNotMatch(explicit.emittedModules[0]!.code, /\bmakeRecord\(/u);
			const postfix = compileWithProjectCompilerBoundary(module, optionalFieldProject(input, 'Int?', value, read));
			assert.equal(postfix.accepted, true);
			assert.match(postfix.emittedModules[0]!.code, /\bmakeRecord\(/u);
		}
		const goodDerive = optionalFieldProject(input, 'Int?', 'Some(42)', read, ' derives Eq');
		assert.equal(compileWithProjectCompilerBoundary(module, goodDerive).accepted, true);
		const badDerive = optionalFieldProject(input, 'Float?', 'Some(0.5)', '42', ' derives Eq');
		assert.deepEqual(compileWithProjectCompilerBoundary(module, badDerive).diagnostics.map(item => item.code), ['L2061']);
	});
});

test('JSON type arguments retain imported record identity through aliases and list wrappers', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('json-type-arguments', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const model = 'pub record Packet derives Json { value: Int }\n';
		const entryPath = 'src/main.virune';
		for (const [type, argument, accepted] of [
			['Left', 'Left { value: 42 }', true],
			['Left', 'Right { value: 42 }', false],
			['List<Left>', '[Left { value: 42 }]', true],
			['List<Left>', '[Right { value: 42 }]', false],
			['Left', 'Left { value: 42 }', true],
		] as const) {
			const text = [
				'import { Packet as Left } from "./a.virune"',
				'import { Packet as Right } from "./b.virune"',
				'pub fn main() -> Int => match Json.encode<' + type + '>(' + argument + ') { Ok(_) => 42, Err(_) => 0 }',
				'',
			].join('\n');
			const project = { ...input, entryPath, sources: [
				{ path: 'src/a.virune', text: model },
				{ path: 'src/b.virune', text: model },
				{ path: entryPath, text },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.equal(stable.accepted, accepted, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, accepted, JSON.stringify(fresh.diagnostics));
			if (accepted) {
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(warm))).returnValue, 42);
				assert.equal((await executeKernelOutputWithNode(project, stable)).returnValue, 42);
			} else {
				assert.deepEqual(fresh.emittedModules, []);
				assert.ok(fresh.diagnostics.some(item => item.code === 'L2043'));
			}
		}
	});
});

test('generated JSON conversions preserve record members named __proto__', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const text = [
			'record Names derives Json { __proto__: Int, label: String }',
			'@jsExport',
			'pub fn main() -> Result<String, List<JsonError>> {',
			'	let raw = Json.parse("{\\"__proto__\\":42,\\"label\\":\\"ok\\"}")?',
			'	let names = Json.decode<Names>(raw)?',
			'	return Json.encode<Names>(names)',
			'}',
			'',
		].join('\n');
		const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
		const preview = await createSelfhostProjectKernel(module).compile(project);
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		const actual = await executeKernelOutputWithNode(project, preview);
		assert.equal(actual.panic, null);
		assert.deepEqual(actual.returnValue, { $tag: 'Ok', $values: ['{"__proto__":42,"label":"ok"}'] });
	});
});

test('local records derive field types from declared lists and imported nominal annotations', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('record-list-fields', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const model = 'pub record Item { value: Int }\npub enum Mode { Active, Idle }\n';
		const text = [
			'import { Mode, Item } from "./model.virune"',
			'record State { enabled: Bool, mode: Mode, items: List<Item>, pending: List<Job> }',
			'record Job { id: Int }',
			'fn count(state: State) -> Int => if state.enabled then List.length(state.items) + List.length(state.pending) else 0',
			'pub fn main() -> Int => 42',
			'',
		].join('\n');
		for (const [source, code] of [
			[text, null],
			[text.replace('enabled: Bool', 'enabled: Int'), 'L2043'],
			[text, null],
			[text.replace('state.enabled', 'state.absent'), 'L2014'],
			[text, null],
		] as const) {
			const project = { ...input, entryPath: 'src/main.virune', sources: [
				{ path: 'src/main.virune', text: source },
				{ path: 'src/model.virune', text: model },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.equal(stable.accepted, code === null, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
			if (code !== null) {
				assert.ok(stable.diagnostics.some(item => item.code === code), JSON.stringify(stable.diagnostics));
				assert.ok(fresh.diagnostics.some(item => item.code === code), JSON.stringify(fresh.diagnostics));
			}
		}

		// Only the provider changes. The local annotation uses the imported spelling.
		const consumer = [
			'import { Item as Payload } from "./model.virune"',
			'record Envelope { item: Payload }',
			'fn read(box: Envelope) -> Int => box.item.value',
			'pub fn main() -> Int => read(Envelope { item: Payload { value: 42 } })',
			'',
		].join('\n');
		const reordered = 'pub enum Mode { Active, Idle }\npub record Item { value: Int }\n';
		for (const [provider, accepted] of [
			[model, true], [reordered, true], [reordered.replace('value: Int', 'value: Bool'), false], [model, true],
		] as const) {
			const project = { ...input, entryPath: 'src/main.virune', sources: [
				{ path: 'src/main.virune', text: consumer },
				{ path: 'src/model.virune', text: provider },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.equal(stable.accepted, accepted, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, accepted, JSON.stringify(fresh.diagnostics));
			if (accepted) {
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(warm))).returnValue, 42);
				assert.equal((await executeKernelOutputWithNode(project, stable)).returnValue, 42);
			}
		}

		const wrapped = (type: string, value: string, access: string) => [
			'import { Item as Payload } from "./model.virune"',
			'record Envelope { item: ' + type + ' }',
			'fn read(box: Envelope) -> Int => match box.item { Some(x) => ' + access + ', None => 0 }',
			'pub fn main() -> Int => read(Envelope { item: ' + value + ' })',
			'',
		].join('\n');
		const valid = 'Some(Payload { value: 42 })';
		for (const [annotation, literal, access, expected, provider = model] of [
			['Payload?', valid, 'x.value', 42],
			['Payload?', 'None', 'x.value', 0],
			['Payload?', 'None', 'x.value', 'L2014', model.replace('value: Int', 'other: Int')],
			['Payload?', 'None', 'x.value', 0],
			['Option<Payload>', valid, 'x.value', 42],
			['Payload?', valid, 'x.missing', 'L2014'],
			['Payload?', 'Some(42)', 'x.value', 'L2043'],
			['Payload?', valid, 'x.value', 42],
		] as const) {
			const project = { ...input, entryPath: 'src/main.virune', sources: [
				{ path: 'src/main.virune', text: wrapped(annotation, literal, access) },
				{ path: 'src/model.virune', text: provider },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const checked = session.compile(project);
			assert.deepEqual({ ...checked, stats: fresh.stats }, fresh);
			if (provider !== model) {
				assert.equal(checked.stats.reusedParsedModules, 1);
				assert.equal(checked.stats.reusedCheckedModules, 0);
			}
			assert.equal(stable.accepted, typeof expected === 'number', JSON.stringify(stable.diagnostics));
			assert.equal(checked.accepted, stable.accepted, JSON.stringify(checked.diagnostics));
			if (typeof expected === 'number') {
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(checked))).returnValue, expected);
				assert.equal((await executeKernelOutputWithNode(project, stable)).returnValue, expected);
			} else {
				assert.deepEqual(checked.diagnostics.map(d => d.code), [expected]);
				assert.deepEqual(stable.diagnostics.map(d => d.code), [expected]);
				assert.deepEqual(checked.emittedModules, []);
			}
		}
	});
});

test('json strict checks its declaration, argument and derive independently', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const [header, declaration, codes] of [
			['@json(strict)', 'enum Data { A, B }', ['L2056']],
			['@json(strict)', 'record Data { id: Int }', ['L2058']],
			['@json', 'record Data { id: Int }', ['L2057', 'L2058']],
			['@json("strict")', 'record Data derives Json { id: Int }', ['L2057']],
			['@json(strict, strict)', 'record Data derives Json { id: Int }', ['L2057']],
			['@json(strict)', 'record Data derives Json { id: Int }', []],
		] as const) {
			const text = header + '\n' + declaration + '\npub fn main() -> Int => 42\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual(stable.diagnostics.map(item => item.code), codes, text);
			assert.equal(result.accepted, stable.accepted, text);
			assert.deepEqual(result.diagnostics.map(item => item.code), codes, text);
			assert.deepEqual(result.diagnostics.map(item => item.message), stable.diagnostics.map(item => item.message), text);
			if (!stable.accepted) assert.deepEqual(result.emittedModules, []);
		}
	});
});

test('record derives inspect the declared component before generic instantiation', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('derive-components', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		for (const [field, traits, codes] of [
			['Int', 'Eq, Hash', []],
			['Value', 'Eq, Hash', ['L2061', 'L2093']],
			['Value?', 'Json', ['L2062']],
			['List<Value>', 'Eq', ['L2061']],
			['Option<List<Value>>', 'Json', ['L2062']],
			['Value', 'Debug', []],
			['BigInt', 'Eq, Hash', []],
			['BigInt', 'Json', ['L2062']],
			['List<BigInt>', 'Json', ['L2062']],
			['BigInt?', 'Json', ['L2062']],
			['Int', 'Json', []],
		] as const) {
			const name = field.includes('Value') ? 'Box<Value>' : 'Box';
			const text = 'record ' + name + ' derives ' + traits + ' { value: ' + field + ' }\npub fn main() -> Int => 42\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const checked = session.compile(request);
			assert.deepEqual({ ...checked, stats: fresh.stats }, fresh);
			assert.deepEqual(stable.diagnostics.map(item => item.code), codes, text);
			assert.equal(fresh.accepted, stable.accepted, text);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics, text);
			if (!stable.accepted) assert.deepEqual(fresh.emittedModules, []);
		}
	});
});

test('preview validates derives for a closed primitive record using explicit Option', async () => {
	await withGeneratedCompiler((module, input) => {
		const fixture = (fieldType: string, derives: string, value: string) =>
			optionalFieldProject(input, fieldType, value, '42', ' derives ' + derives);
		for (const [leaf, derives, value, codes] of [
			['Float', 'Eq', 'Some(0.5)', ['L2061']],
			['Float', 'Eq, Hash', 'Some(0.5)', ['L2061', 'L2093']],
			['Int', 'Hash', 'Some(42)', ['L2092']],
			['Int', 'Bogus', 'Some(42)', ['L2003']],
			['Int', 'Eq, Eq', 'Some(42)', ['L2060']],
		] as const) {
			const explicit = compileWithProjectCompilerBoundary(module, fixture(`Option<${leaf}>`, derives, value));
			const canonical = compileWithProjectCompilerBoundary(module, fixture(`${leaf}?`, derives, value));
			assert.equal(explicit.accepted, false);
			assert.deepEqual(explicit.diagnostics.map(item => item.code), codes);
			assert.deepEqual(explicit.diagnostics, canonical.diagnostics);
			assert.deepEqual(explicit.emittedModules, []);
		}
		for (const [field, derives, value] of [
			['Option<Int>', 'Eq, Hash', 'Some(42)'],
			['Option<Float>', 'Json', 'Some(0.5)'],
			['Option<Float>', 'Debug', 'Some(0.5)'],
		] as const) {
			const valid = compileWithProjectCompilerBoundary(module, fixture(field, derives, value));
			assert.equal(valid.accepted, true);
			assert.deepEqual(valid.diagnostics, []);
		}
	});
});

test('decoding JSON keeps nested member order and does not overwrite the parsed input', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const json = '{"items":[{"constructor":3,"__proto__":4,"label":"ok"}],"flag":{"tag":"Some","values":[1]}}';
		const text = [
			'record Item derives Json { constructor: Int, __proto__: Int, label: String }',
			'record Envelope derives Json { items: List<Item>, flag: Int? }',
			'@jsExport',
			'pub fn main() -> Result<String, List<JsonError>> {',
			// Escape braces in the Virune literal so adjacent object closers survive interpolation.
			'	let raw = Json.parse(' + JSON.stringify(json.replaceAll('{', '{{').replaceAll('}', '}}')) + ')?',
			'	let first = Json.decode<Envelope>(raw)?',
			'	let second = Json.decode<Envelope>(raw)?',
			'	let a = Json.encode<Envelope>(first)?',
			'	let b = Json.encode<Envelope>(second)?',
			'	return Ok(a + b)',
			'}',
			'',
		].join('\n');
		const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
		const preview = await createSelfhostProjectKernel(module).compile(project);
		assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
		const actual = await executeKernelOutputWithNode(project, preview);
		assert.equal(actual.panic, null);
		assert.deepEqual(actual.returnValue, { $tag: 'Ok', $values: [json + json] });
	});
});

test('Result and tuple fields carry expected component types through imports and edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('composite-fields', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		for (const [type, good, bad, recovered] of [
			['Result<Int, String>', 'Ok(2)', 'Ok("bad")', 'Err("recovered")'],
			['Result<String, Int>', 'Err(2)', 'Err("bad")', 'Ok("recovered")'],
			['(Int, String)', '(1, "x")', '("x", 1)', '(2, "y")'],
		] as const) {
			for (const imported of [false, true]) {
				const declaration = `record Packet { value: ${type} }\n`;
				for (const value of [good, bad, recovered]) {
					const header = imported ? 'import { Packet } from "./helper.virune"\n' : declaration;
					const request = { ...input, entryPath, sources: [
						{ path: 'src/helper.virune', text: imported ? 'pub ' + declaration : '' },
						{ path: entryPath, text: header + `pub fn main() -> Int {\n let p = Packet { value: ${value} }\n return 42\n}\n` },
					] };
					const stable = await compileWithLegacyKernel(request);
					const fresh = compileWithProjectCompilerBoundary(module, request);
					const checked = session.compile(request);
					assert.equal(stable.accepted, value !== bad);
					assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
					assert.deepEqual({ ...checked, stats: fresh.stats }, fresh);
					assert.deepEqual(fresh.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
					if (!fresh.accepted) assert.deepEqual(fresh.emittedModules, []);
					else assert.equal((await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(fresh))).returnValue, 42);
				}
			}
		}
	});
});

test('recursive optional fields preserve declared element types and untagged representation', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const next of ['Node?', 'Option<Node>']) {
			for (const payload of ['leaf', '42']) {
				const text = [
					'record Node { value: Int, next: ' + next + ' }',
					'pub fn main() -> Int {',
					'let leaf = Node { value: 42, next: None }',
					'let root = Node { value: 0, next: Some(' + payload + ') }',
					'return match root.next { Some(child) => child.value, None => 0 }',
					'}', '',
				].join('\n');
				const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(project);
				const preview = await createSelfhostProjectKernel(module).compile(project);
				assert.equal(stable.accepted, payload === 'leaf', JSON.stringify(stable.diagnostics));
				assert.equal(preview.accepted, stable.accepted, JSON.stringify(preview.diagnostics));
				if (stable.accepted) {
					assert.equal((await executeKernelOutputWithNode(project, stable)).returnValue, 42);
					assert.equal((await executeKernelOutputWithNode(project, preview)).returnValue, 42);
					assert.doesNotMatch(preview.emittedModules[0]!.code, /project:.*#Node/u);
				} else {
					assert.equal(preview.diagnostics[0]?.code, stable.diagnostics[0]?.code);
					assert.deepEqual(preview.emittedModules, []);
				}
			}
		}
	});
});

test('project requests keep canonical path order across fresh and checked revisions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('canonical-paths', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const sources = ['src/a$b.virune', 'src/a%1%b.virune', entryPath].map((path, index) => ({
			path, text: path === entryPath ? 'pub fn main() -> Int => 42\n' : 'pub fn value() -> Int => ' + index + '\n',
		}));
		for (const order of [sources, [...sources].reverse()]) {
			const project = { ...input, entryPath, sources: order };
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.equal(fresh.accepted, true, JSON.stringify(fresh.diagnostics));
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.deepEqual(fresh.emittedModules.map(item => item.sourcePath), sources.map(item => item.path));
			assert.equal(warm.stats.reusedCheckedModules, order === sources ? 0 : 3);
		}
	});
});

test('a named record import keeps function return fields across provider edits and moves', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('record-return-edit', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const [step, provider, target, type, value] of [
			['cold', 'helper', 'helper', 'Int', '42'],
			['body', 'helper', 'helper', 'Int', '43'],
			['field', 'helper', 'helper', 'String', '"x"'],
			['undo', 'helper', 'helper', 'Int', '42'],
			['move', 'lib', 'helper', 'Int', '42'],
			['repair', 'lib', 'lib', 'Int', '42'],
			['restore', 'helper', 'helper', 'Int', '42'],
		] as const) {
			const request = { ...input, entryPath, sources: [
				{ path: `src/${provider}.virune`, text: `pub record Packet { value: ${type} }\npub fn make() -> Packet => Packet { value: ${value} }\n` },
				{ path: entryPath, text: `import { Packet, make } from "./${target}.virune"\npub fn main() -> Int => make().value\n` },
			] };
			const legacy = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const warm = session.compile(request);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, step);
			assert.equal(legacy.accepted, step !== 'field' && step !== 'move');
			assert.equal(warm.accepted, legacy.accepted, step);
			if (step === 'body' || step === 'field' || step === 'undo') {
				assert.equal(warm.stats.reusedParsedModules, 1);
				assert.equal(warm.stats.reusedCheckedModules, step === 'body' ? 1 : 0);
				assert.equal(warm.stats.invalidatedModules, step === 'body' ? 1 : 2);
			}
			if (step === 'field') assert.deepEqual(warm.diagnostics.map(d => d.code), legacy.diagnostics.map(d => d.code));
			if (!legacy.accepted) {
				assert.deepEqual(warm.emittedModules, []);
				continue;
			}
			assert.deepEqual(warm.dependencies, legacy.dependencies);
			const result = await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(warm));
			assert.deepEqual(result, await executeKernelOutputWithNode(request, legacy));
			assert.equal(result.returnValue, Number(value));
		}
	});
});

test('internal parameter identity follows public type-only record re-exports across revisions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('type-reexport', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3, { reuseModuleBodies: true, reuseUnchangedResult: true },
		);
		const model = 'pub record Token { value: Int }\n';
		for (const change of ['alias', 'other', 'alias', 'unrenamed', 'chain', 'private', 'internal', 'local', 'cycle', 'alias']) {
			const chain = change === 'chain' || change === 'cycle';
			const target = change === 'other' ? 'other' : change === 'cycle' ? 'second' : 'model';
			const binding = change === 'unrenamed' ? 'Token' : 'Token as Shared';
			const exposed = change === 'unrenamed' || chain ? 'Token' : 'Shared';
			const entryPath = 'src/main.virune';
			const request = { ...input, entryPath, sources: [
				{ path: 'src/bridge.virune', text: `${change === 'local' ? '' : 'pub '}import type { ${binding} } from "./${target}.virune"\n` },
				{ path: 'src/lexer.virune', text: 'import { Token } from "./model.virune"\ninternal fn scan() -> Token => Token { value: 42 }\n' },
				{ path: entryPath, text: 'import { scan } from "./lexer.virune"\nimport { read } from "./parser.virune"\npub fn main() -> Int => read(scan())\n' },
				{ path: 'src/model.virune', text: change === 'private' ? model.slice(4) : change === 'internal' ? model.replace('pub ', 'internal ') : model },
				...(change === 'other' ? [{ path: 'src/other.virune', text: model }] : []),
				{ path: 'src/parser.virune', text: `import type { ${exposed} as Input } from "./${chain ? 'second' : 'bridge'}.virune"\ninternal fn read(t: Input) -> Int => t.value\n` },
				...(chain ? [{ path: 'src/second.virune', text: 'pub import type { Shared as Token } from "./bridge.virune"\n' }] : []),
			] };
			const legacy = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const warm = session.compile(request);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, change);
			assert.equal(legacy.accepted, ['alias', 'chain', 'unrenamed'].includes(change));
			assert.equal(warm.accepted, legacy.accepted, change);
			if (!legacy.accepted) {
				assert.deepEqual(warm.emittedModules, []);
				if (change === 'other') assert.deepEqual(warm.diagnostics.map(d => d.code), ['L2043']);
				if (change === 'internal') assert.ok(warm.diagnostics.some(d => d.code === 'L4018'));
				continue;
			}
			assert.deepEqual(warm.dependencies, legacy.dependencies);
			assert.deepEqual(warm.exportedSymbols, legacy.exportedSymbols);
			const output = await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(warm));
			assert.deepEqual(output, await executeKernelOutputWithNode(request, legacy));
			assert.equal(output.returnValue, 42);
		}
	});
});

test('optional List elements retain provider identity and a separate lookup Option', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const type of ['Item?', 'Option<Item>']) {
			for (const derives of ['', ' derives Eq', '']) {
				const text = 'import { Item } from "./model.virune"\npub fn main() -> Bool {\n'
					+ ' let items: List<' + type + '> = [Some(Item { value: 42 })]\n return items == items\n}\n';
				const request = { ...input, entryPath, sources: [
					{ path: entryPath, text },
					{ path: 'src/model.virune', text: 'pub record Item' + derives + ' { value: Int }\n' },
				] };
				const stable = await compileWithLegacyKernel(request);
				const preview = await kernel.compile(request);
				assert.equal(stable.accepted, derives !== '');
				assert.equal(preview.accepted, stable.accepted, text);
				assert.deepEqual(preview.diagnostics.map(item => item.code), stable.diagnostics.map(item => item.code));
				if (preview.accepted) assert.equal((await executeKernelOutputWithNode(request, preview)).returnValue, true);
				else assert.deepEqual(preview.emittedModules, []);
			}
			for (const lookup of ['List.get(items, 0)', 'List.last(items)']) {
				for (const literal of ['[Some(Item { value: 42 })]', '[]', '[None]', '[Some(Other { value: 42 })]']) {
					const text = [
						'import { Item } from "./model.virune"',
						'record Other { value: Int }',
						'pub fn main() -> Int {',
						' let items: List<' + type + '> = ' + literal,
						' return match ' + lookup + ' {',
						'  Some(inner) => match inner {',
						'   Some(item) => item.value',
						'   None => 1',
						'  }',
						'  None => 2',
						' }',
						'}',
						'',
					].join('\n');
					const request = { ...input, entryPath, sources: [
						{ path: entryPath, text },
						{ path: 'src/model.virune', text: 'pub record Item { value: Int }\n' },
					] };
					const stable = await compileWithLegacyKernel(request);
					const preview = await kernel.compile(request);
					assert.equal(stable.accepted, literal === '[]' || literal.startsWith('[Some(Item'), text);
					assert.equal(preview.accepted, stable.accepted, text + JSON.stringify(preview.diagnostics));
					if (stable.accepted) {
						assert.equal((await executeKernelOutputWithNode(request, preview)).returnValue, literal === '[]' ? 2 : 42);
					} else {
						assert.deepEqual(preview.emittedModules, []);
					}
				}
			}
		}
	});
});

test('simple statements require a line end before the closing brace of a loop', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const statement of ['return 42', 'let y = i', 'break', 'continue', 'x = i']) {
			for (const end of [' ', '\n', '\r\n']) {
				const text = '//! 😀\n' + 'pub fn main() -> Int {\n let mut x = 0\n for i in [1] {\n '
					+ statement + end + '}\n return x\n}\n';
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(request);
				const preview = await kernel.compile(request);
				assert.equal(stable.accepted, end !== ' ', text);
				assert.equal(preview.accepted, stable.accepted, text);
				assert.deepEqual(preview.diagnostics, stable.diagnostics, text);
				if (!stable.accepted) assert.deepEqual(preview.emittedModules, []);
			}
		}
	});
});

test('renamed public aliases preserve provider identity through nested signatures and target edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('import-of-alias', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const target of ['Item', 'Label', 'Item']) {
			const helper = 'pub record Item { value: Int }\npub record Label { value: String }\npub type Alias = ' + target + '\n'
				+ 'pub fn read(f: fn(List<Alias>) -> Int) -> Int => 42\n';
			for (const [declaration, accepted] of [
				['fn use(x: Local) -> Int => x.value', target === 'Item'],
				['fn use(f: fn(List<Local>) -> Int) -> Int => read(f)', true],
				['record Other { value: Int }\nfn use(f: fn(List<Other>) -> Int) -> Int => read(f)', false],
			] as const) {
				const project = { ...input, entryPath, sources: [
					{ path: entryPath, text: 'import { Alias as Local, read } from "./helper.virune"\n' + declaration + '\npub fn main() -> Int => 42\n' },
					{ path: 'src/helper.virune', text: helper },
				] };
				const stable = await compileWithLegacyKernel(project);
				const fresh = compileWithProjectCompilerBoundary(module, project);
				assert.equal(stable.accepted, accepted, JSON.stringify(stable.diagnostics));
				assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
				assert.deepEqual(fresh.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
				assert.deepEqual({ ...session.compile(project), stats: fresh.stats }, fresh);
			}
		}
	});
});

test('type-only function imports reserve names without emitting a runtime import', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('type-only-function', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV4,
			{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		const text = '// 日本語 😀\r\nimport type { read as item } from "./helper.virune"\r\n' +
			'record Row { item: Int }\npub fn main() -> Int => Row { item: 42 }.item\n';
		for (const provider of ['pub fn read() -> Int => 1', 'internal fn read() -> Int => 2', 'fn read() -> Int => 3', 'pub fn read() -> Int => 1']) {
			const sources = [{ path: entryPath, text }, { path: 'src/helper.virune', text: provider + '\n' }];
			const request = { ...input, entryPath, sources };
			const stable = await compileWithLegacyKernel(request);
			const cold = compileWithProjectCompilerBoundary(module, request);
			const warm = session.compile(request);
			const preview = projectCompilerResultToKernelOutput(cold);
			assert.equal(stable.accepted, !provider.startsWith('fn '));
			assert.equal(preview.accepted, stable.accepted, JSON.stringify(preview.diagnostics));
			assert.deepEqual(preview.diagnostics, stable.diagnostics);
			assert.deepEqual({ ...warm, stats: cold.stats }, cold);
			if (preview.accepted) {
				assert.deepEqual(preview.dependencies, stable.dependencies);
				const output = preview.emittedModules.find(item => item.sourcePath === entryPath)!;
				assert.doesNotMatch(output.code, /helper\.js/u);
				assert.equal((await executeKernelOutputWithNode(request, preview)).returnValue, 42);
			} else assert.deepEqual(preview.emittedModules, []);
		}
	});
});

function signatureProjectCompiler(module: GeneratedCompiler, key: string) {
	const compiler = module as GeneratedCompiler & {
		parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
		compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
	};
	const session = createCheckedProjectSession(
		createFrontendParseSession(key, compiler.parseFrontendContract, () => undefined),
		compiler.compileProjectCheckedV4,
		{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
	);
	return (request: ProjectInput) => {
		const cold = compileWithProjectCompilerBoundary(module, request);
		for (let repeat = 0; repeat < 2; repeat++) {
			assert.deepEqual({ ...session.compile(request), stats: cold.stats }, cold, request.sources[0]?.text);
		}
		return projectCompilerResultToKernelOutput(cold);
	};
}

test('a type-only function still exposes imported types through its public signature', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compile = signatureProjectCompiler(module, 'function-signature');
		const entryPath = 'src/main.virune';
		const model = { path: 'src/model.virune', text: 'pub record Row { id: Int }\n' };
		const provider = 'import { Row } from "./model.virune"\npub fn ok() -> Int => 1\n';
		for (const [visibility, signature, imports, valid] of [
			['pub', '() -> Int => 1', 'read', true],
			['pub', '(row: Row) -> Int => 1', 'read', false],
			['internal', '(row: Row) -> Int => 1', 'read', true],
			['pub', '(row: Row) -> Int => 1', 'read', false],
			['pub', '() -> Int => 1', 'read', true],
			['pub', '(rows: List<Row>) -> Int => 1', 'read as alias', false],
			['pub', '() -> Row => Row { id: 1 }', 'ok, read as alias', false],
			['pub', '(row: Row) -> Int => 1', 'read as a, read as b', false],
		] as const) {
			const text = '// 記録 😀\r\nimport type { ' + imports + ' } from "./helper.virune"\r\npub fn main() -> Int => 7\r\n';
			const helper = { path: 'src/helper.virune', text: provider + visibility + ' fn read' + signature + '\n' };
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }, helper, model] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), valid ? [] : ['L4011']);
			const preview = compile(request);
			assert.equal(preview.accepted, valid, text);
			assert.deepEqual(preview.diagnostics, stable.diagnostics, text);
			if (valid) {
				const main = preview.emittedModules.find(item => item.sourcePath === entryPath)!;
				assert.doesNotMatch(main.code, /helper\.js/u);
			} else assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('signature checks use the imported record name before generic layout specialization', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compile = signatureProjectCompiler(module, 'generic-signature');
		const entryPath = 'src/main.virune';
		const model = { path: 'src/model.virune', text: 'pub record Box<T> { n: T }\n' };
		for (const [providerMode, binding, parameter, consumerMode, exposed] of [
			['type ', 'Box', 'Int', 'type ', ''],
			['type ', 'Box', 'Box<Int>', 'type ', 'Box'],
			['type ', 'Box as Z', 'Z<Int>', 'type ', 'Z'],
			['', 'Box as Z', 'Z<Int>', 'type ', 'Z'],
			['type ', 'Box as Z', 'Z<Int>', '', 'Z'],
			['type ', 'Box', 'List<Box<Int>>', 'type ', 'Box'],
			['type ', 'Box', 'Int', 'type ', ''],
		] as const) {
			const helper = { path: 'src/helper.virune', text: 'import ' + providerMode + '{ ' + binding + ' } from "./model.virune"\npub fn read(p: ' + parameter + ') -> Int => 6\n' };
			const text = 'import ' + consumerMode + '{ read } from "./helper.virune"\npub fn main() -> Int => 17\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }, helper, model] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), exposed ? ['L4011'] : []);
			if (exposed) assert.ok(stable.diagnostics[0]!.message.includes('type ' + exposed + ';'));
			const preview = compile(request);
			assert.equal(preview.accepted, !exposed, helper.text);
			assert.deepEqual(preview.diagnostics, stable.diagnostics, helper.text);
			if (exposed) assert.deepEqual(preview.emittedModules, []);
			else assert.doesNotMatch(preview.emittedModules.find(m => m.sourcePath === entryPath)!.code, /helper\.js/u);
		}
	});
});

test('check internal types in public signatures even when only another function is imported', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compile = signatureProjectCompiler(module, 'signature-visibility');
		const entryPath = 'src/main.virune';
		for (const [mode, binding, parameter, record, fn, consumer, exposed] of [
			['type ', 'Hidden', 'Hidden<Int>', 'pub', 'pub', 'type ', ''],
			['type ', 'Hidden', 'Hidden<Int>', 'internal', 'pub', 'type ', 'Hidden'],
			['type ', 'Hidden as X', 'X<Int>', 'internal', 'pub', 'type ', 'X'],
			['', 'Hidden as X', 'List<X<Int>>', 'internal', 'pub', 'type ', 'X'],
			['type ', 'Hidden as X', 'X<Int>', 'internal', 'pub', '', 'X'],
			['type ', 'Hidden as X', 'X<Int>', 'internal', 'internal', 'type ', ''],
			['type ', 'Hidden', 'Hidden<Int>', 'pub', 'pub', 'type ', ''],
		] as const) {
			const model = { path: 'src/model.virune', text: record + ' record Hidden<T> { n: T }\n' };
			const helper = { path: 'src/helper.virune', text: 'import ' + mode + '{ ' + binding + ' } from "./model.virune"\n'
				+ fn + ' fn leak(p: ' + parameter + ') -> Int => 2\npub fn read() -> Int => 3\n' };
			const text = 'import ' + consumer + '{ read } from "./helper.virune"\npub fn main() -> Int => 17\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }, helper, model] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), exposed ? ['L4010'] : []);
			if (exposed) assert.equal(stable.diagnostics[0]!.message, 'Public declaration leak exposes internal type ' + exposed);
			const preview = compile(request);
			assert.equal(preview.accepted, !exposed, helper.text);
			assert.deepEqual(preview.diagnostics, stable.diagnostics, helper.text);
			if (exposed) assert.deepEqual(preview.emittedModules, []);
			else assert.equal((await executeKernelOutputWithNode(request, preview)).returnValue, 17);
		}
	});
});

test('erasing a function import preserves the signature checks of imported records and enums', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compile = signatureProjectCompiler(module, 'mixed-signature');
		const entryPath = 'src/main.virune';
		const model = { path: 'src/model.virune', text: 'pub record Row { n: Int }\npub record Cell<T> { data: T }\n' };
		const record = 'pub record Wrap { data: Box<Int>, row: Row }';
		for (const [declaration, imports, count] of [
			[record, ['type { read }'], 0],
			[record, ['type { read, Wrap }'], 2],
			[record, ['type { Wrap as Item, read }'], 2],
			[record, ['type { Wrap, leak }'], 2],
			[record, ['type { read }', 'type { Wrap }'], 2],
			['pub enum Wrap { E(Row) }', ['{ Wrap }', 'type { read }'], 1],
			['pub record Wrap { data: Int }', ['type { read, Wrap }'], 0],
		] as const) {
			const helper = { path: 'src/helper.virune', text: 'import type { Row, Cell as Box } from "./model.virune"\n'
				+ declaration + '\npub fn read() -> Int => 3\npub fn leak(row: Row) -> Int => 2\n' };
			const text = '// 記録 😀\r\n' + imports.map(c => 'import ' + c + ' from "./helper.virune"\r\n').join('')
				+ 'pub fn main() -> Int => 17\r\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }, helper, model] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), Array<string>(count).fill('L4011'));
			const preview = compile(request);
			assert.equal(preview.accepted, count === 0, text);
			assert.deepEqual(preview.diagnostics, stable.diagnostics, text);
			if (count) assert.deepEqual(preview.emittedModules, []);
			else assert.equal((await executeKernelOutputWithNode(request, preview)).returnValue, 17);
		}
	});
});

test('unavailable signature types are reported once per root and import declaration', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compile = signatureProjectCompiler(module, 'signature-roots');
		const entryPath = 'src/main.virune';
		const model = { path: 'src/model.virune', text: 'pub record Row { id: Int }\npub record Other { id: Int }\n' };
		const helper = { path: 'src/helper.virune', text: `import { Row, Other } from "./model.virune"
pub fn read(row: Row, x: Other) -> Int => 1
pub fn one(row: Row) -> Int => 2
pub fn more(x: Other) -> Int => 3
pub fn repeated(a: Row, b: Row) -> Int => 4
pub fn ok() -> Int => 5
` };
		const erased = 'import type { one as first }';
		const ordinary = 'import { more }';
		for (const [clauses, count] of [
			[['import type { read as item }'], 2],
			[[ordinary, erased], 2],
			[[erased, ordinary], 2],
			[['import { read }'], 2],
			[['import type { one, repeated }'], 1],
			[[erased, 'import type { repeated }'], 2],
			[['import { one }', ordinary], 2],
			[['import type { ok }'], 0],
			[['import type { read, one, more }'], 2],
		] as const) {
			const imports = clauses.map(clause => clause + ' from "./helper.virune"').join('\r\n');
			const text = '// 😀\r\n' + imports + '\r\npub fn main() -> Int => 7\r\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }, helper, model] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), Array<string>(count).fill('L4011'), text);
			const preview = compile(request);
			assert.deepEqual(preview.diagnostics, stable.diagnostics, text);
			assert.equal(preview.accepted, count === 0, text);
			if (count) assert.deepEqual(preview.emittedModules, []);
			else assert.doesNotMatch(preview.emittedModules.find(item => item.sourcePath === entryPath)!.code, /helper\.js/u);
		}
	});
});

test('type-only functions cannot be called, shadowed or rebound by a second import', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const clause = 'import type { read as item } from "./helper.virune"';
		const helper = { path: 'src/helper.virune', text: 'pub fn read() -> Int => 42\n' };
		const rejected = async (text: string, providers = [helper]) => {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }, ...providers] };
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			assert.equal(stable.accepted, false, text);
			assert.equal(preview.accepted, false, text);
			assert.deepEqual(preview.emittedModules, []);
			return { stable: stable.diagnostics, preview: preview.diagnostics };
		};
		for (const [declaration, code] of [
			['fn useIt() -> Int => item()', 'L1012'],
			['fn take() -> fn() -> Int => item', 'L1012'],
			['fn item() -> Int => 1', 'L1005'],
			['record item { value: Int }', 'L1005'],
			['fn useIt(item: Int) -> Int => 7', 'L1006'],
			['fn useIt(arg: item) -> Int => 7', 'L2040'],
			['pub ' + clause.replace('as item', 'as other'), 'L4015'],
			[clause, 'L1005'],
			['import { read as item } from "./helper.virune"', 'L1005'],
		] as const) {
			const text = '// 日本語 😀\r\n' + clause + '\r\n' + declaration + '\r\npub fn main() -> Int => 7\r\n';
			const { stable, preview } = await rejected(text);
			assert.deepEqual(stable.map(d => d.code), [code], text);
			assert.deepEqual(preview, stable, text);
		}
		for (const [declaration, code] of [
			['fn take(item: Int) -> Int => 7', 'L1006'],
			['fn take() -> Int => item()', 'L1012'],
		] as const) {
			const { stable, preview } = await rejected('pub ' + clause + '\n' + declaration + '\npub fn main() -> Int => 7\n');
			assert.deepEqual(stable.map(d => d.code), ['L4015', code]);
			assert.deepEqual(preview, stable, declaration);
		}
		for (const [path, specifier, prefix, error] of [
			['src/helper.virune', './helper.virune', 'pub ', 'L4018'],
			['node_modules/kit/helper.virune', '../node_modules/kit/helper.virune', '', 'L4004'],
		] as const) {
			const text = prefix + clause.replace('./helper.virune', specifier) + '\npub fn main() -> Int => item()\n';
			const { stable, preview } = await rejected(text, [{ path, text: 'internal fn read() -> Int => 42\n' }]);
			assert.equal(stable[0]?.code, error);
			assert.deepEqual(preview[0], stable[0]);
			assert.ok(!preview.some(d => d.code === 'L1012'));
		}
		const other = { path: 'src/other.virune', text: 'pub fn get() -> Int => 5\n' };
		for (const visibility of ['pub', 'internal']) {
			const provider = { ...helper, text: helper.text.replace('pub', visibility) };
			for (const ordinary of [
				'import { read as item } from "./helper.virune"',
				'import { get as item } from "./other.virune"',
			]) {
				for (const typeFirst of [false, true]) {
					const imports = typeFirst ? [clause, ordinary] : [ordinary, clause];
					const text = [...imports, 'pub fn main() -> Int => item()', ''].join('\n');
					const { stable, preview } = await rejected(text, [provider, other]);
					// Diagnostics are ordered by path. The duplicate can belong to either provider.
					assert.deepEqual(stable.map(d => d.code).sort(), typeFirst ? ['L1005', 'L1012'] : ['L1005'], text);
					assert.deepEqual(preview, stable, text);
				}
			}
		}
		const constants = { path: 'src/constant.virune', text: 'pub const C: Int = 46\n' };
		for (const mode of ['', 'type ']) {
			const constant = 'import ' + mode + '{ C as item } from "./constant.virune"';
			for (const constantFirst of [true, false]) {
				const imports = constantFirst ? [constant, clause] : [clause, constant];
				const use = constantFirst ? 'item' : 'item()';
				const text = [...imports, 'pub fn main() -> Int => ' + use, ''].join('\n');
				const { stable, preview } = await rejected(text, [helper, constants]);
				const typeOnly = !constantFirst || mode === 'type ';
				assert.deepEqual(stable.map(d => d.code), typeOnly ? ['L1005', 'L1012'] : ['L1005'], text);
				assert.deepEqual(preview, stable, text);
			}
		}
		const internal = { ...constants, text: 'internal const C: Int = 46\n' };
		const provider = { ...helper, text: 'pub fn first() -> Int => 43\n' + helper.text };
		const barrel = { path: 'src/bar.virune', text: 'pub import { first as ff, read as rr } from "./helper.virune"\n' };
		for (const [ordinary, sources, value] of [
			['import { C as item } from "./constant.virune"', [internal, helper], 'item'],
			['import { ff as item } from "./bar.virune"', [barrel, provider], 'item()'],
		] as const) {
			for (const typeFirst of [false, true]) {
				const imports = typeFirst ? [clause, ordinary] : [ordinary, clause];
				const text = [...imports, 'pub fn main() -> Int => ' + (typeFirst ? 'item()' : value), ''].join('\n');
				const { stable, preview } = await rejected(text, [...sources]);
				assert.deepEqual(stable.map(d => d.code).sort(), typeFirst ? ['L1005', 'L1012'] : ['L1005'], text);
				assert.deepEqual(preview, stable, text);
			}
		}
		// A failed value import cannot displace a later type-only binding.
		for (const [ordinary, sources] of [
			['import { C as item } from "./constant.virune"', [{ ...constants, text: 'pub const D: Int = 46\n' }, helper]],
			['import { C as item } from "../node_modules/kit/constant.virune"', [{ ...internal, path: 'node_modules/kit/constant.virune' }, helper]],
			['import { ff as item } from "./bar.virune"', [{ ...barrel, text: barrel.text.replace('pub import', 'import') }, provider]],
		] as const) {
			const text = [ordinary, clause, 'pub fn main() -> Int => item()', ''].join('\n');
			const { stable, preview } = await rejected(text, [...sources]);
			assert.deepEqual(stable.map(d => d.code).sort(), ['L1012', 'L4004'], text);
			assert.deepEqual(preview.find(d => d.code === 'L1012'), stable.find(d => d.code === 'L1012'), text);
			assert.ok(!preview.some(d => d.code === 'L1005'), text);
		}
		// A failed import cannot change how a built-in name resolves.
		const builtin = await rejected(clause.replace('as item', 'as List') + '\npub fn main() -> Int => List()\n');
		assert.equal(builtin.stable[0]?.code, 'L1005');
		assert.deepEqual(builtin.preview[0], builtin.stable[0]);
		assert.ok(!builtin.preview.some(d => d.code === 'L1012'));
		for (const mode of ['type ', '']) {
			const text = clause + '\nimport ' + mode + '{ Row as item } from "./other.virune"\npub fn main() -> Int => item()\n';
			const { stable, preview } = await rejected(text, [helper, { path: 'src/other.virune', text: 'pub record Row { id: Int }\n' }]);
			for (const code of ['L1005', 'L1012']) {
				const expected = stable.find(d => d.code === code);
				assert.equal(!!expected, code === 'L1005' || mode === 'type ');
				assert.deepEqual(preview.find(d => d.code === code), expected);
			}
		}
	});
});

test('project binders reserve imported functions and constants under their local names', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [provider, item, body, code] of [
			['pub fn read() -> Int => 42', '{ read as value }', 'fn f(value: Int) => 1', 'L1006'],
			['pub const read: Int = 42', '{ read as value }', 'fn f(x: Int) -> Int {\n let value = x\n return 1\n}', 'L1007'],
			['pub fn read() -> Int => 42', '{ read }', 'fn f(x: Int) -> Int {\n for read in [1] {\n  let n = 1\n }\n return 1\n}', 'L1008'],
			['pub fn read() -> Int => 42', '{ read as value }', 'fn f(x: Int) -> Int => match Some(1) { Some(value) => 1, None => 0 }', 'L1011'],
			['pub const read: Int = 42', '{ read }', 'fn f(read: Int) => 1', 'L1006'],
			['pub fn read() -> Int => 42', 'type { read as value }', 'fn f(value: Int) => 1', 'L1006'],
			['internal fn read() -> Int => 42', '{ read as value }', 'fn f(value: Int) => 1', 'L1006'],
			['internal fn read() -> Int => 42', 'type { read }', 'fn f(read: Int) => 1', 'L1006'],
			['pub fn read() -> Int => 42', '{ read as value }', 'fn f(x: Int) -> Int {\n let g = fn(value: Int) => 1\n return g(x)\n}', 'L1012'],
			['pub fn read() -> Int => 42', '{ read }', 'fn f(value: Int) => 1', undefined],
			['pub fn read() -> Int => 42', '{ read as value }', 'fn f(read: Int) => 1', undefined],
		] as const) {
			const text = '// 日本語😀\r\nimport ' + item + ' from "./helper.virune"\r\n' + body + '\r\npub fn main() -> Int => f(5)\r\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }, { path: 'src/helper.virune', text: provider + '\n' }] };
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), code ? [code] : [], text);
			assert.equal(preview.accepted, stable.accepted, text);
			assert.deepEqual(preview.diagnostics, stable.diagnostics, text);
			if (code) assert.deepEqual(preview.emittedModules, [], text);
		}
	});
});

test('shadowing a built-in import preserves the collision at the provider declaration', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [provider, name] of [
			['pub fn read() -> Int => 42', 'Int'],
			['pub fn read() -> Int => 42', 'panic'],
			['internal fn read() -> Int => 42', 'List'],
			['pub const read: Int = 42', 'Some'],
		] as const) {
			const text = `import { read as ${name} } from "./helper.virune"
fn f(${name}: Int) -> Int => 1
pub fn main() -> Int => f(1)
`;
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: 'src/helper.virune', text: '// 宣言 😀\r\n' + provider + '\r\n' },
			] };
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), ['L1005', 'L1006']);
			assert.equal(preview.accepted, false);
			assert.deepEqual(preview.diagnostics, stable.diagnostics, text);
			assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('editing an import alias rechecks binder diagnostics in a warm session', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helper = { path: 'src/helper.virune', text: 'pub fn read() -> Int => 42\n' };
		const kernel = createSelfhostProjectKernel(module);
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV4,
			{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		for (const alias of ['other', 'value', 'value', 'other']) {
			const main = { path: entryPath, text: 'import { read as ' + alias + ' } from "./helper.virune"\nfn f(value: Int) => 1\npub fn main() -> Int => f(5)\n' };
			const request = { ...input, entryPath, sources: [helper, main] };
			const stable = await compileWithLegacyKernel(request);
			const preview = await kernel.compile(request);
			const checked = projectCompilerResultToKernelOutput(session.compile(request));
			assert.deepEqual(stable.diagnostics.map(d => d.code), alias === 'value' ? ['L1006'] : []);
			assert.equal(preview.accepted, stable.accepted);
			assert.deepEqual(preview.diagnostics, stable.diagnostics);
			assert.equal(checked.accepted, preview.accepted);
			assert.deepEqual(checked.diagnostics, preview.diagnostics);
			assert.deepEqual(checked.emittedModules, preview.emittedModules);
			if (!stable.accepted) assert.deepEqual(preview.emittedModules, []);
		}
	});
});

test('local binders cannot shadow the spelling of an imported record alias', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const model = 'pub record Token { value: Int }\npub type Part = Token\npub fn make() -> Part => Token { value: 42 }\n';
		for (const [name, body, code] of [
			['Part', 'fn read(Part: Part) -> Int => Part.value', 'L1006'],
			['alias', 'fn read(x: alias) -> Int {\nlet alias = x\nreturn alias.value\n}', 'L1007'],
			['alias', 'fn read(x: alias) -> Int {\nfor alias in [x] {\nreturn alias.value\n}\nreturn 0\n}', 'L1008'],
			['alias', 'fn read(x: alias) -> Int => match Some(x) {\nSome(alias) => alias.value\nNone => 0\n}', 'L1011'],
			['alias', 'fn read(Part: alias) -> Int => Part.value', undefined],
			['alias', 'fn read(Token: alias) -> Int => Token.value', undefined],
		] as const) {
			const binding = name === 'Part' ? name : 'Part as ' + name;
			const text = 'import { ' + binding + ', make } from "./model.virune"\n' + body + '\npub fn main() -> Int => read(make())\n';
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }, { path: 'src/model.virune', text: model }] };
			const stable = await compileWithLegacyKernel(project);
			const cold = compileWithProjectCompilerBoundary(module, project);
			assert.equal(stable.accepted, code === undefined, text);
			assert.equal(cold.accepted, stable.accepted, text);
			assert.equal(stable.diagnostics[0]?.code, code, text);
			assert.equal(cold.diagnostics[0]?.code, code, text);
			if (code) assert.deepEqual(cold.emittedModules, []);
		}
	});
});

test('type-only public record aliases do not leak hidden names or require an unused layout', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('record-alias-type-only', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const model = 'pub record Token { value: Int }\npub type Part = Token\npub fn make() -> Part => Token { value: 42 }\n';
		const sourceFor = (name: string) =>
			'import type { Part as ' + name + ' } from "./model.virune"\nimport { make } from "./model.virune"\nfn read(item: ' + name + ') -> Int => item.value\npub fn main() -> Int => read(make())\n';
		const ordinary = 'import { Part, make } from "./model.virune"\n';
		const main = 'pub fn main() -> Int => 42\n';
		const baseline = sourceFor('Local');
		const fixtures = [
			[baseline, model, undefined],
			[sourceFor('Token'), model, undefined],
			['import type { Part } from "./model.virune"\n' + main, model, undefined],
			[ordinary + 'record Token { value: String }\nfn read(item: Part) -> Int => item.value\npub fn main() -> Int => read(make())\n', model, undefined],
			[ordinary + 'fn read(item: Token) -> Int => 42\n' + main, model, 'L2040'],
			[baseline, model, undefined],
			[ordinary + 'pub fn main() -> Int {\nlet item = Part { value: 42 }\nreturn 42\n}\n', model, 'L2024'],
			['import { Part } from "./model.virune"\n' + main, 'pub record Token { value: Int }\ntype Part = Token\n', 'L4004'],
			[baseline, model, undefined],
		] as const;
		for (const [text, provider, code] of fixtures) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text }, { path: 'src/model.virune', text: provider },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.equal(stable.accepted, code === undefined, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.deepEqual(fresh.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
			if (code === undefined) {
				assert.equal((await executeKernelOutputWithNode(project, stable)).returnValue, 42);
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(warm))).returnValue, 42);
			} else {
				assert.ok(stable.diagnostics.some(d => d.code === code), JSON.stringify(stable.diagnostics));
				assert.deepEqual(fresh.emittedModules, []);
			}
		}
	});
});

test('a generic parameter shadows an imported record alias without depending on its unused layout', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('record-alias-shadow', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const field of ['Int', 'String', 'Int']) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text: 'import { Part } from "./model.virune"\nrecord Local<Part> { value: Part }\npub fn main() -> Int => 42\n' },
				{ path: 'src/model.virune', text: 'pub record Token { value: ' + field + ' }\npub type Part = Token\n' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
			assert.deepEqual(fresh.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			if (field === 'String') assert.equal(warm.stats.reusedCheckedModules, 1);
			assert.equal((await executeKernelOutputWithNode(project, stable)).returnValue, 42);
			assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(warm))).returnValue, 42);
		}
	});
});

test('unused record imports still reserve their names without a field layout', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = (before: string, provider: string, extra = '') => ({
			...input, entryPath, sources: [
				{ path: entryPath, text: before + '\npub fn main() -> Int => 7\n' },
				{ path: 'src/helper.virune', text: provider + '\n' },
				...(extra ? [{ path: 'src/extra.virune', text: extra + '\n' }] : []),
			],
		});
		const plain = 'pub record Ticket { id: Int }';
		const ordinary = 'import { Ticket } from "./helper.virune"\n';
		const typeOnly = 'import type { Ticket } from "./helper.virune"\n';
		for (const declaration of [plain, 'pub record Ticket<T> { id: T }', 'pub record Ticket {}', 'pub record Ticket { id: Int , ok: Bool }']) {
			const provider = '// 日本語 😀\r\n' + declaration;
			for (const [text, code] of [
				[ordinary + 'fn before(Ticket: Int) -> Int => 1', 'L1006'],
				[ordinary + 'fn Ticket() -> Int => 2', 'L1005'],
				[typeOnly + 'fn before() -> Int {\n let Ticket = 1\n return 2\n}', 'L1007'],
				[typeOnly + 'record Ticket { id: Bool }', 'L1001'],
				['import type { Ticket as Int } from "./helper.virune"', 'L1001'],
				[typeOnly + 'import type { Ticket } from "./extra.virune"', 'L1001'],
				[typeOnly + 'import type { read as Ticket } from "./extra.virune"', 'L1005'],
				['import type { read as Ticket } from "./extra.virune"\n' + typeOnly, 'L1005'],
				['import type { Ticket, Ticket as Seat } from "./helper.virune"', 'L4012'],
			] as const) {
				const project = request(text, provider, text.includes('extra.virune') ? provider + '\npub fn read() -> Int => 1' : '');
				const stable = await compileWithLegacyKernel(project);
				const preview = compileWithProjectCompilerBoundary(module, project);
				assert.equal(stable.diagnostics[0]?.code, code, text);
				assert.equal(preview.accepted, false, text);
				assert.equal(preview.diagnostics[0]?.code, code, text);
				const stableError = stable.diagnostics[0]!;
				const error = preview.diagnostics[0]!;
				assert.equal(error.message, stableError.message);
				assert.equal(error.sourcePath, stableError.sourcePath);
				assert.deepEqual(error.span, stableError.span, text + provider);
				assert.deepEqual(preview.emittedModules, []);
			}
		}
	});
});

test('a local type parameter shadows an otherwise unused imported record only in its declaration', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('shadowed-ticket', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV4,
			{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		const provider = 'pub record Ticket<T> { id: T }\n';
		const imports = 'import type { Ticket as Seat } from "./helper.virune"\n';
		for (const local of ['record Local<Seat> { id: Seat }', 'enum Local<Seat> { Present(Seat), Missing }']) {
			for (const use of ['', 'record Other { item: Seat<Int> }', 'record Other { item: Seat<Int, Int> }', '']) {
				const text = imports + local + '\n' + use + '\npub fn main() -> Int => 42\n';
				const sources = [{ path: entryPath, text }, { path: 'src/helper.virune', text: provider }];
				const project = { ...input, entryPath, sources };
				const stable = await compileWithLegacyKernel(project);
				const cold = compileWithProjectCompilerBoundary(module, project);
				const warm = session.compile(project);
				assert.equal(stable.accepted, !use.includes('Int, Int'));
				assert.equal(cold.accepted, stable.accepted, text + JSON.stringify(cold.diagnostics));
				assert.deepEqual({ ...warm, stats: cold.stats }, cold);
				if (!stable.accepted) {
					assert.equal(cold.diagnostics[0]?.code, 'L2041');
					assert.deepEqual(cold.emittedModules, []);
				}
			}
		}
	});
});

test('imported record type applications check the declaration arity through provider edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const one = 'pub record Ticket<T> { id: T }\n';
		const two = 'pub record Ticket<T, E> { id: T, extra: E }\n';
		const ordinary = 'import { Ticket as Seat } from "./helper.virune"\n';
		const typeOnly = 'import type { Ticket as Seat } from "./helper.virune"\n';
		const bodies = [
			'fn get(p: Seat<Int>) -> Int => p.id',
			'fn identity(p: Seat<Int>) -> Seat<Int> => p',
			'fn inspect(p: Seat<Int>) -> Int {\n let copy: Seat<Int> = p\n return 0\n}',
			'record Envelope { item: Seat<Int> }',
			'enum Message { Item(List<Seat<Int>>) }',
		];
		for (const imports of [ordinary, typeOnly, typeOnly + ordinary]) {
			const session = createCheckedProjectSession(
				createFrontendParseSession('ticket-arity', compiler.parseFrontendContract, () => undefined),
				compiler.compileProjectCheckedV4,
				{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
			);
			for (const body of bodies) {
				const text = '// 日本語 😀\r\n' + imports + body + '\npub fn main() -> Int => 7\n';
				for (const provider of [one, two, two, one]) {
					const sources = [{ path: entryPath, text }, { path: 'src/helper.virune', text: provider }];
					const project = { ...input, entryPath, sources };
					const stable = await compileWithLegacyKernel(project);
					const cold = compileWithProjectCompilerBoundary(module, project);
					const warm = session.compile(project);
					assert.equal(stable.accepted, provider === one);
					assert.equal(cold.accepted, stable.accepted, text + JSON.stringify(cold.diagnostics));
					assert.deepEqual({ ...warm, stats: cold.stats }, cold);
					const arity = (ds: typeof stable.diagnostics) => ds
						.filter(d => d.code === 'L2041').map(d => [d.message, d.sourcePath, d.span]);
					assert.deepEqual(arity(projectCompilerResultToKernelOutput(cold).diagnostics), arity(stable.diagnostics), text);
					if (provider === two) assert.deepEqual(cold.emittedModules, []);
				}
			}
		}
	});
});

test('ordinary record imports keep exactly one runtime binding alongside type-only imports', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helperPath = 'src/helper.virune';
		const provider = 'pub record Ticket { id: Int }\npub fn answer() -> Int => 42\n';
		for (const [name, runtimeName] of [['Ticket', 'Ticket'], ['Seat', 'Seat'], ['Object', '$v_Object']] as const) {
			const item = name === 'Ticket' ? name : 'Ticket as ' + name;
			const ordinary = 'import { ' + item + ', answer } from "./helper.virune"\n';
			const typeOnly = 'import type { ' + item + ' } from "./helper.virune"\n';
			for (const imports of [ordinary, typeOnly + ordinary, ordinary + typeOnly]) {
				const text = imports + 'pub fn main() -> Int => answer()\n';
				const project = { ...input, entryPath, sources: [{ path: entryPath, text }, { path: helperPath, text: provider }] };
				const stable = await compileWithLegacyKernel(project);
				const preview = compileWithProjectCompilerBoundary(module, project);
				assert.equal(stable.accepted, true);
				assert.equal(preview.accepted, true, JSON.stringify(preview.diagnostics));
				assert.deepEqual(preview.dependencies, stable.dependencies);
				const entry = preview.emittedModules.find(item => item.sourcePath === entryPath);
				assert.ok(entry);
				const binding = runtimeName === 'Ticket' ? 'Ticket' : 'Ticket as ' + runtimeName;
				assert.deepEqual(entry.code.split('\n').filter(line => line.includes('from "./helper.js"')),
					['import { ' + binding + ', answer } from "./helper.js";']);
				const output = projectCompilerResultToKernelOutput(preview);
				assert.equal((await executeKernelOutputWithNode(project, output)).returnValue, 42);
			}
		}
	});
});

test('type-only record imports keep identity across provider edits without checking unused layouts', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const line = 'import type { Ticket } from "./helper.virune"\n';
		for (const imports of [line, line + line, 'import { get } from "./helper.virune"\n' + line]) {
			const session = createCheckedProjectSession(
				createFrontendParseSession('unused-ticket', compiler.parseFrontendContract, () => undefined),
				compiler.compileProjectCheckedV4,
				{ reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
			);
			for (const [provider, code] of [
				['pub record Ticket { id: Int }', undefined],
				['pub record Ticket { id: Int, other: Bool }', undefined],
				['pub record Ticket<T> { id: T }', undefined],
				['record Ticket { id: Int }', 'L4004'],
				['pub record Other { id: Int }', 'L4004'],
				['pub record Ticket {}', undefined],
			] as const) {
				const text = imports + 'pub fn main() -> Int => 7\n';
				const sources = [
					{ path: entryPath, text },
					{ path: 'src/helper.virune', text: provider + '\npub fn get() -> Int => 8\n' },
				];
				const project = { ...input, entryPath, sources };
				const stable = await compileWithLegacyKernel(project);
				const cold = compileWithProjectCompilerBoundary(module, project);
				const warm = session.compile(project);
				assert.equal(stable.diagnostics[0]?.code, code, provider);
				assert.equal(cold.accepted, stable.accepted, JSON.stringify(cold.diagnostics));
				assert.deepEqual({ ...warm, stats: cold.stats }, cold);
				if (code) {
					assert.equal(warm.diagnostics[0]?.code, code);
					assert.deepEqual(warm.emittedModules, []);
					continue;
				}
				if (provider.includes('other: Bool')) assert.equal(warm.stats.reusedCheckedModules, 1);
				const entry = warm.emittedModules.find(item => item.sourcePath === entryPath);
				assert.ok(entry);
				assert.doesNotMatch(entry.code, /\bTicket\b/u);
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(warm))).returnValue, 7);
			}
		}
	});
});

test('type-only alias declaration validation does not make an unused record layout a checker dependency', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const entryPath = 'src/main.virune';
		for (const shadow of ['', 'record Local<Part> { value: Part }\n']) {
			const session = createCheckedProjectSession(
				createFrontendParseSession('type-only-alias-layout', compiler.parseFrontendContract, () => {}),
				compiler.compileProjectCheckedV3,
				{ reuseUnchangedResult: true, reuseModuleBodies: true },
			);
			const text = 'import type { Part } from "./model.virune"\n' + shadow + 'pub fn main() -> Int => 42\n';
			for (const [index, fields] of ['value: Int', 'value: Int, extra: Bool', 'value: Int'].entries()) {
				const project = { ...input, entryPath, sources: [
					{ path: entryPath, text },
					{ path: 'src/model.virune', text: 'pub record Token { ' + fields + ' }\npub type Part = Token\n' },
				] };
				const stable = await compileWithLegacyKernel(project);
				const fresh = compileWithProjectCompilerBoundary(module, project);
				const warm = session.compile(project);
				assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
				assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
				assert.deepEqual(fresh.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
				assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
				if (index !== 0) assert.equal(warm.stats.reusedCheckedModules, 1);
				assert.equal((await executeKernelOutputWithNode(project, stable)).returnValue, 42);
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(warm))).returnValue, 42);
			}
		}
	});
});

test('substituted record fields never accept unrelated values through an error type', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const imported of [false, true]) {
			for (const field of ['T?', 'Option<T>', 'List<T>']) {
				const provider = 'pub record Box<T> { value: ' + field + ' }\n';
				const text = (imported ? 'import { Box } from "./model.virune"\n' : provider)
					+ 'pub fn main() -> Int {\nlet x = Box<Int?> { value: "wrong" }\nreturn 42\n}\n';
				const project = { ...input, entryPath, sources: [
					{ path: entryPath, text },
					...(imported ? [{ path: 'src/model.virune', text: provider }] : []),
				] };
				const stable = await compileWithLegacyKernel(project);
				const cold = compileWithProjectCompilerBoundary(module, project);
				assert.deepEqual(stable.diagnostics.map(item => item.code), ['L2043']);
				assert.equal(cold.accepted, false);
				assert.ok(cold.diagnostics.length > 0);
				assert.deepEqual(cold.emittedModules, []);
			}
		}
	});
});

for (const [label, model, source, accepted] of [
	['empty Eq', 'pub record Marker<T> derives Eq {}', 'import { Marker } from "./model.virune"\npub fn main() -> Bool => Marker<Int> {} == Marker<Int> {}', true],
	['empty without Eq', 'pub record Marker<T> {}', 'import { Marker } from "./model.virune"\npub fn main() -> Bool => Marker<Int> {} == Marker<Int> {}', false],
	['internal annotation', 'internal record Box<T> { value: T }', 'import { Box } from "./model.virune"\npub fn main() -> Int {\nlet x: Box<Int> = Box<Int> { value: 42 }\nreturn x.value\n}', true],
	['awaited imported fields', 'pub record Duo<A, B> { left: A, right: B }', 'import { Duo } from "./model.virune"\nasync fn make() -> Duo<Int, String> => Duo<Int, String> { left: 42, right: "ok" }\npub async fn main() -> Int {\nlet x = await make()\nreturn x.left\n}', true],
	['awaited fields', '', 'pub record Duo<A, B> { left: A, right: B }\nasync fn make() -> Duo<Int, String> => Duo<Int, String> { left: 42, right: "ok" }\npub async fn main() -> Int {\nlet x = await make()\nreturn x.left\n}', true],
] as const) {
	test('applied record identity retains ' + label, async () => {
		await withGeneratedCompiler(async (module, input) => {
			const entryPath = 'src/main.virune';
			const sources = [{ path: entryPath, text: source + '\n' }];
			if (model) sources.push({ path: 'src/model.virune', text: model + '\n' });
			const project = { ...input, entryPath, sources };
			const stable = await compileWithLegacyKernel(project);
			const candidate = compileWithProjectCompilerBoundary(module, project);
			assert.equal(stable.accepted, accepted, JSON.stringify(stable.diagnostics));
			assert.equal(candidate.accepted, accepted, JSON.stringify(candidate.diagnostics));
			if (!accepted) assert.deepEqual(candidate.emittedModules, []);
		});
	});
}

test('public signatures reject less visible local types before lowering', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [data, annotation] of [
			['record Token<T> { value: T }', 'Token<Int>'],
			['enum Token { Red }', 'Token'],
			['type Token = Int', 'Token'],
		] as const) {
			for (const modifier of ['', 'internal ']) {
				for (const owner of [
					'type Alias = ' + annotation,
					'record Holder { value: ' + annotation + ' }',
					'enum Holder { Wrap(' + annotation + ') }',
					'fn take(x: ' + annotation + ') -> Int => 42',
				]) {
					const text = '//! 🎲\r\n' + modifier + data + '\npub ' + owner + '\npub fn main() -> Int => 42\n';
					const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
					const stable = await compileWithLegacyKernel(request);
					const candidate = await kernel.compile(request);
					assert.deepEqual(stable.diagnostics.map(diagnostic => diagnostic.code), ['L4010'], text);
					assert.equal(candidate.accepted, false, text);
					// Preview alias diagnostics sort by source position, which may
					// precede the referenced type within the same declaration.
					const expected = data.startsWith('type ') ? ['L4010', 'SHP3310'] : ['L4010'];
					assert.deepEqual(candidate.diagnostics.map(issue => issue.code).sort(), expected, text);
					assert.deepEqual(candidate.diagnostics.filter(issue => issue.code === 'L4010'), stable.diagnostics, text);
					assert.deepEqual(candidate.emittedModules, []);
				}
			}
		}
	});
});

test('inferred lists retain nested Option and optional nominal list elements', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [items, expression, type] of [
			['List<Int?> = [Some(1)]', 'List.get(items, 0)', 'Option<Option<Int>>'],
			['List<Item> = [Item { value: 1 }]', 'Some(items)', 'Option<List<Item>>'],
		]) {
			for (const annotation of ['', ': List<' + type + '>']) {
				for (const result of [type, 'String']) {
					const text = [
						'record Item { value: Int }',
						'fn probe() -> ' + result + ' {',
						' let items: ' + items,
						' let results' + annotation + ' = [' + expression + ']',
						' return match List.get(results, 0) {',
						'  Some(value) => value',
						'  None => panic("empty")',
						' }',
						'}',
						'pub fn main() -> Int => 42',
						'',
					].join('\n');
					const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
					const stable = await compileWithLegacyKernel(request);
					const candidate = await kernel.compile(request);
					assert.equal(stable.accepted, result === type, text);
					assert.equal(candidate.accepted, stable.accepted, text);
					if (!candidate.accepted) {
						assert.equal(candidate.diagnostics[0]?.code, 'L2043');
						assert.deepEqual(candidate.emittedModules, []);
					}
				}
			}
		}
	});
});

test('optional values preserve Future elements and callable return types through inference', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [setup, expression, expected] of [
			['let pending = Some(load())\n let values = [pending]', [
				'match List.get(values, 0) {',
				'  Some(value) => match value {',
				'   Some(task) => await task',
				'   None => panic("absent")',
				'  }',
				'  None => panic("empty")',
				' }',
			].join('\n'), 'Int'],
			['let wrapped = Some(read)', [
				'match wrapped {',
				'  Some(callback) => callback()',
				'  None => panic("absent")',
				' }',
			].join('\n'), 'Int?'],
			['let wrapped = [Some(read)]', [
				'match List.get(wrapped, 0) {',
				'  Some(value) => match value {',
				'   Some(callback) => callback()',
				'   None => panic("absent")',
				'  }',
				'  None => panic("empty")',
				' }',
			].join('\n'), 'Int?'],
		]) {
			for (const result of [expected, 'String']) {
				const text = [
					'async fn load() -> Int => 1',
					'fn read() -> Int? => Some(1)',
					'async fn probe() -> ' + result + ' {',
					' ' + setup,
					' return ' + expression,
					'}',
					'pub fn main() -> Int => 42',
					'',
				].join('\n');
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(request);
				const candidate = await kernel.compile(request);
				assert.equal(stable.accepted, result === expected, text);
				assert.equal(candidate.accepted, stable.accepted, text);
				if (!candidate.accepted) {
					assert.equal(candidate.diagnostics[0]?.code, stable.diagnostics[0]?.code, text);
					assert.deepEqual(candidate.emittedModules, []);
				}
			}
		}
	});
});

test('project match result mismatches preserve Legacy target ranges through edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const open = (deltaReply: boolean) => createCheckedProjectSession(
			createFrontendParseSession('match-result-diagnostics', api.parseFrontendContract, () => {}),
			deltaReply ? api.compileProjectCheckedV4 : api.compileProjectCheckedV3,
			{ reuseLoweringParses: true, reuseModuleBodies: true, deltaReply },
		);
		const full = open(false);
		const delta = open(true);
		const entryPath = 'src/main.virune';
		const helperPath = 'src/helper.virune';
		const valid = 'pub fn read(x: Int?) -> Int => match x { Some(n) => n, None => 0 }';
		const main = '// 🍑\nimport { read } from "./helper.virune"\npub fn main() -> Int => read(Some(42))\n';
		const cases = [
			{ source: valid, target: '', types: '' },
			{ source: 'pub fn read(x: Int?) -> Int => match x { Some(n) => n, None => false }', target: 'x', types: 'Int and Bool' },
			{ source: 'pub fn read(x: Int?) -> Int => match x { None => false, Some(n) => n }', target: 'x', types: 'Bool and Int' },
			{ source: '// 😀\r\npub fn read(x: Int?) -> Int => match (x) { Some(n) => n, None => false }\r\n', target: '(x)', types: 'Int and Bool' },
			{ source: 'pub fn read(x: Int?) -> Int => match ( (x)) { Some(n) => n, None => false }', target: '( (x))', types: 'Int and Bool' },
			{ source: 'pub fn read(x: Int?) -> Int => match x { Some(n) => match (x) { Some(m) => m, None => false }, None => 0 }', target: '(x)', types: 'Int and Bool' },
			{ source: 'pub fn read(x: Int?) -> Int {\n for n in [1] {\n  let value = match (x) { Some(k) => k, None => false }\n }\n return 0\n}', target: '(x)', types: 'Int and Bool' },
			{ source: 'pub fn read(x: Int?) -> Int {\n while false {\n  let value = match (x) { Some(n) => n, None => false }\n }\n return 0\n}', target: '(x)', types: 'Int and Bool' },
			{ source: valid, target: '', types: '' },
		];
		for (const row of cases) {
			const text = row.source + '\n';
			const request = { ...input, entryPath, sources: [{ path: helperPath, text }, { path: entryPath, text: main }] };
			const legacy = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const warm = full.compile(request);
			assert.deepEqual(delta.compile(request), warm, text);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, text);
			// Repeat rejected as well as accepted revisions. V4 packet references
			// must preserve the same diagnostics and recovery as full V3 replies.
			const repeated = full.compile(request);
			assert.deepEqual(delta.compile(request), repeated, text);
			assert.deepEqual({ ...repeated, stats: fresh.stats }, fresh, text);
			const kernel = projectCompilerResultToKernelOutput(fresh);
			assert.equal(legacy.accepted, row.target === '', text);
			assert.equal(kernel.accepted, legacy.accepted, text);
			assert.deepEqual(kernel.diagnostics, legacy.diagnostics, text);
			assert.deepEqual(stageKernelOutput(fresh).diagnostics, legacy.diagnostics, text);
			if (row.target === '') {
				assert.equal((await executeKernelOutputWithNode(request, kernel)).returnValue, 42, text);
			} else {
				assert.deepEqual(kernel.emittedModules, [], text);
				assert.equal(legacy.diagnostics.length, 1, text);
				const issue = legacy.diagnostics[0]!;
				assert.equal(issue.code, 'L2042', text);
				assert.equal(issue.message, 'Incompatible result types ' + row.types, text);
				assert.equal(issue.sourcePath, helperPath, text);
				assert.equal(text.slice(issue.span.start.offset, issue.span.end.offset + 1), row.target, text);
			}
		}
	});
});

test('match mismatch diagnostics preserve standalone mode and optional result joins', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const target of ['x', '(x)']) {
			const text = 'fn read(x: Int?) -> Int => match ' + target + ' { Some(n) => n, None => false }\npub fn main() -> Int => 42\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const standalone = await compileWithSelfhostMvp(module, request);
			assert.equal(standalone.accepted, false, text);
			assert.equal(standalone.diagnostics[0]?.code, 'L2043', text);
			assert.equal(standalone.diagnostics[0]?.message, 'Match arms must produce the same type', text);
			assert.deepEqual(standalone.emittedModules, [], text);
		}
		for (const arms of ['true => 1, false => opt', 'true => opt, false => 1']) {
			const text = 'fn read(x: Bool, opt: Int?) -> Int? => match x { ' + arms + ' }\npub fn main() -> Int => 42\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const fresh = projectCompilerResultToKernelOutput(compileWithProjectCompilerBoundary(module, request));
			const standalone = await compileWithSelfhostMvp(module, request);
			assert.equal(legacy.accepted, true, text);
			for (const result of [fresh, standalone]) {
				assert.equal(result.accepted, true, text);
				assert.deepEqual(result.diagnostics, legacy.diagnostics, text);
			}
		}
	});
});

test('Debug.format checks every component of a structural type against its declaration', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const type of [
			'(Int, Item)', '(Item, String)', '(Int, (Item, Bool))', 'List<(Int, Item)>',
			'Result<Int, Item>', 'Result<Item, Int>', 'Validation<Int, Item>', 'Set<Item>',
			'Map<Item, String>', 'Map<String, Item>', 'List<Result<Int, Item>>', 'Option<Item>',
		]) {
			for (const traits of ['derives Debug', '']) {
				const text = [
					'// 🌱',
					`record Item ${traits} { name: String }`,
					`fn show(x: ${type}) -> String => Debug.format(x)`,
					'pub fn main() -> Int => 42',
					'',
				].join('\r\n');
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(request);
				const actual = await compiler.compile(request);
				assert.equal(stable.accepted, traits !== '', text);
				assert.equal(actual.accepted, stable.accepted, text);
				assert.deepEqual(actual.diagnostics.map(d => d.code), traits ? [] : ['L2063'], text);
				assert.deepEqual(actual.diagnostics.map(d => d.span), stable.diagnostics.map(d => d.span), text);
				if (!traits) assert.deepEqual(actual.emittedModules, [], text);
			}
		}
	});
});

test('Debug.format rejects non-debuggable values in project and standalone calls', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const type of [
			'Unknown', 'List<Unknown>', 'fn(Int) -> Int', 'Result<Int, fn(Int) -> String>',
			'JsError', 'JsonError', 'MutableBytes', 'Stream<Int>', 'List<Stream<Int>>',
			'List<Int>', 'Bytes', 'ByteOrder', 'Int64', 'Duration', 'Result<Int, String>',
		]) {
			const text = `fn show(x: ${type}) -> String => Debug.format(x)\npub fn main() -> Int => 42\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			for (const result of [await compiler.compile(request), await compileWithSelfhostMvp(module, request)]) {
				assert.equal(result.accepted, stable.accepted, text);
				if (stable.accepted) continue;
				assert.deepEqual(result.diagnostics.map(d => d.code), ['L2063'], text);
				assert.deepEqual(result.emittedModules, [], text);
			}
		}
	});
});

test('Debug.format reports argument count and trait errors on the source call', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [argument, codes] of [
			['', ['L2013']],
			['1, x', ['L2013']],
			['x, x', ['L2013', 'L2063']],
			['x, missing', ['L2013', 'L2063', 'L1010']],
			['missing, other', ['L2013', 'L1010', 'L1010']],
			['Debug.format(x), x', ['L2013', 'L2063']],
			['x', ['L2063']],
		] as const) {
			const text = `// 📌\r\nenum Mode { High, Low }\r\nfn show(x: Result<Int, Mode>) -> String => Debug.format(${argument})\r\npub fn main() -> Int => 1\r\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const actual = await compiler.compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), codes, text);
			assert.equal(actual.accepted, false, text);
			assert.deepEqual(actual.diagnostics, stable.diagnostics, text);
			assert.deepEqual(actual.emittedModules, [], text);
		}
	});
});

test('Debug.format preserves Never through inference without admitting unchecked values', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const project = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const body of [
			'=> Debug.format(panic("stop"))',
			'=> Debug.format((1, panic("stop")))',
			'=> Debug.format(if true then panic("stop") else panic("other"))',
			'{\n let value = panic("stop")\n return Debug.format(value)\n}',
			'=> Debug.format(Some(panic("stop")))',
			'=> Debug.format([panic("stop")])',
			'=> Debug.format([panic("stop"), 1])',
			'=> Debug.format([1, panic("stop")])',
		]) {
			const text = 'pub fn main() -> String ' + body + '\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			for (const result of [await compileWithLegacyKernel(request), await project.compile(request), await compileWithSelfhostMvp(module, request)]) {
				assert.equal(result.accepted, true, text);
				const execution = await executeKernelOutputWithNode(request, result);
				assert.equal(execution.panic?.message, 'stop', text);
			}
		}
		for (const [operand, code] of [
			['panic(1)', 'L2043'],
			['panic(missing)', 'L1010'],
			['(panic("stop"), missing)', 'L1010'],
			['(panic("stop"), helper)', 'L2063'],
		] as const) {
			const text = 'fn helper() -> Int => 1\npub fn main() -> String => Debug.format(' + operand + ')\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			for (const result of [await compileWithLegacyKernel(request), await project.compile(request), await compileWithSelfhostMvp(module, request)]) {
				assert.equal(result.accepted, false, text);
				assert.deepEqual(result.diagnostics.map(d => d.code), [code], text);
				assert.deepEqual(result.emittedModules, [], text);
			}
		}
	});
});

test('Debug.format uses the runtime binding even when JSON is a local name', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [expression, expected] of [
			['Debug.format(["a", "🌱"])', '["a","🌱"]'],
			['Debug.format("hi")', '"hi"'],
			['Debug.format(Unit)', 'undefined'],
			['String.length(Debug.format(Unit))', 9],
		] as const) {
			const text = [
				`pub fn main() -> ${typeof expected === 'number' ? 'Int' : 'String'} {`,
				' let JSON = 3',
				' let debugValue = 4',
				` return ${expression}`,
				'}',
				'',
			].join('\n');
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const actual = await compiler.compile(request);
			const standalone = await compileWithSelfhostMvp(module, request);
			for (const result of [stable, actual, standalone]) {
				assert.equal(result.accepted, true, text);
				const execution = await executeKernelOutputWithNode(request, result);
				assert.equal(execution.panic, null, text);
				assert.equal(execution.returnValue, expected, text);
			}
			assert.match(actual.emittedModules[0]?.code ?? '', /\bdebugValue\(/u);
			assert.match(standalone.emittedModules[0]?.code ?? '', /\$runtime\.debugValue\(/u);
		}
	});
});

test('Debug.format returns a String when a record toJSON returns Unit', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [parameter, callableType] of [['', 'fn() -> Unit'], ['key: String', 'fn(String) -> Unit']]) {
			const text = [
				'record D derives Debug { toJSON: ' + callableType + ' }',
				'fn value(' + parameter + ') -> Unit => Unit',
				'pub fn main() -> Int => String.length(Debug.format(D { toJSON: value }))',
				'',
			].join('\n');
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			for (const result of [await compileWithLegacyKernel(request), await compiler.compile(request), await compileWithSelfhostMvp(module, request)]) {
				assert.equal(result.accepted, true, text);
				const execution = await executeKernelOutputWithNode(request, result);
				assert.equal(execution.panic, null, text);
				assert.equal(execution.returnValue, 15, text);
			}
		}
	});
});

test('match coverage rejects missing, repeated and invalid cases before emission', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('match-coverage', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		const cases: [string, string, string[], string?, string?][] = [
			['Bool', 'true => 1', ['L3003']],
			['Bool', 'false => 0', ['L3003'], '(flag)'],
			['Bool', 'true => 1', ['L3003'], 'flag && true'],
			['Bool', 'true => 1, false => 0', []],
			['Bool', 'false => 0, other => 1', []],
			['Bool', 'true => 1, true => 2', ['L3003', 'L3002']],
			['Bool', 'true => 1, false => 0, true => 2, false => 3', ['L3002', 'L3002']],
			['Bool', 'true => match flag { false => 0 }, _ => 1', ['L3003']],
			['Bool', 'true => Some(1)', ['L3003'], 'flag', 'Int?'],
			['Bool', 'None => 0, _ => 1', ['L2031']],
			['List<Result<Int, String>>', 'Ok(_) => 0, _ => 1', ['L2031']],
			['(Bool, Int)', '(true, _) => 1, (false, _) => 0', []],
			['(Bool, Int)', '(true, _) => 1, (true, n) => n, _ => 0', ['L3002']],
			['(Bool, Int)?', 'Some((true, _)) => 1, Some((false, _)) => 2, None => 0', []],
			['Result<Int, String>', 'Ok(n) => n', ['L3004']],
			['Result<Int, String>', 'Err(_) => 0', ['L3004']],
			['Result<Int, String>', 'Ok(n) => n, Err(_) => 0', []],
			['Result<Int, String>', 'Ok(_) => 0, Ok(n) => n, Err(_) => 1', ['L3002']],
			['Result<Int, String>', 'Ok => 0, Err(_) => 1', ['L2032']],
			['Result<Int, String>', 'Ok(_, _) => 0, _ => 1', ['L2032']],
			['Result<Bool, Int>', 'Ok(true) => 1, Ok(false) => 0, Err(n) => n', []],
			['Result<Bool, Int>?', 'Some(Ok(_)) => 1, Some(Err(_)) => 2, None => 0', []],
			['Option<Bool>', 'Some(Bad) => 1, None => 0', ['L2031']],
			['Result<Int, String>?', 'Some(Ok) => 1, Some(Err(_, _)) => 2, None => 0', ['L2032', 'L2032']],
			['Int?', 'Some(n) => n', ['L3004']],
			['Option<Int>', 'None => 0', ['L3004']],
			['Int?', 'Some => 1, None => 0', ['L2032']],
			['Int?', 'None => 1, None => 2, _ => 0', ['L3002']],
			['Int?', 'Other => 1, _ => 0', ['L2031']],
			['Int', '1 => 0', ['L3005']],
			['Int', '1 => 1, 1 => 2, _ => 0', ['L3002']],
			['String', '"a" => 1', ['L3005']],
			['String', '"*" => 1', ['L3005']],
			['String', '"*" => 1, _ => 2', []],
			['String', '"*" => 1, "*" => 2, _ => 0', ['L3002']],
			['String?', 'Some("*") => 1, Some(_) => 2, None => 0', []],
			['State', 'Open => 0', ['L3004', 'L3004']],
			['State', 'Open => 0, Open => 1, _ => 2', ['L3002']],
			['Bool', 'true => 1, false => 0', []], // Revisit a valid case after errors.
		];
		for (const [type, arms, codes, target = 'flag', result = 'Int'] of cases) {
			const prefix = type === 'State' ? 'enum State { Open, Pending, Closed }\r\n' : '';
			const text = prefix + '// 🌱\r\nfn choose(flag: ' + type + ') -> ' + result
				+ ' => match ' + target + ' { ' + arms + ' }\r\npub fn main() -> Int => 42\r\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			assert.deepEqual(legacy.diagnostics.map(item => item.code), codes, text);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const checked = session.compile(request);
			assert.deepEqual({ ...checked, stats: fresh.stats }, fresh, text);
			const output = projectCompilerResultToKernelOutput(fresh);
			assert.equal(output.accepted, legacy.accepted, text);
			assert.deepEqual(output.diagnostics, legacy.diagnostics, text);
			if (!legacy.accepted) assert.deepEqual(output.emittedModules, [], text);
		}
	});
});

test('match coverage requires all payload combinations before publishing a checked body', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV4: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('match-payloads', api.parseFrontendContract, () => undefined),
			api.compileProjectCheckedV4, { reuseModuleBodies: true, reuseLoweringParses: true, deltaReply: true },
		);
		const cases: [string, string, string, string, string?][] = [
			['Bool?', 'Some(true) => 1, None => 0', 'Some(false) => 2', 'Some'],
			['String?', 'Some("yes") => 1, None => 0', 'Some(_) => 2', 'Some'],
			['Result<Bool, Int>', 'Ok(false) => 1, Err(_) => 0', 'Ok(true) => 2', 'Ok'],
			['Result<Int, Bool>', 'Ok(_) => 1, Err(true) => 0', 'Err(false) => 2', 'Err'],
			['Option<Result<Bool, Int>>', 'Some(Ok(true)) => 1, Some(Err(_)) => 2, None => 0', 'Some(Ok(false)) => 3', 'Some'],
			['(Bool, Bool)', '(true, _) => 1, (_, true) => 2', '(false, false) => 3', ''],
			['(Bool, Bool)?', 'Some((true, _)) => 1, Some((_, true)) => 2, None => 0', 'Some((false, false)) => 3', 'Some'],
			['Flag', 'Pair(true, _) => 1, Pair(_, true) => 2, Empty => 0', 'Pair(false, false) => 3', 'Pair', 'enum Flag { Pair(Bool, Bool), Empty }\n'],
			['Frame', 'Saw(Some(_)) => 1, Gone => 2', 'Saw(None) => 3', 'Saw', 'enum Frame { Gone, Saw(Bool?) }\n'],
			['(Bool, Bool, Bool)', '(_, _, true) => 1, (true, _, _) => 2, (_, true, _) => 3', '(false, false, false) => 4', ''],
		];
		for (const [type, partial, missing, name, prefix = ''] of cases) {
			for (const complete of [false, true, false]) {
				const arms = partial + (complete ? ', ' + missing : '');
				const text = prefix + '// 日本語 😀\r\nfn pick(x: ' + type + ') -> Int => match x { ' + arms + ' }\r\npub fn main() -> Int => 42\r\n';
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const fresh = compileWithProjectCompilerBoundary(module, request);
				assert.deepEqual({ ...session.compile(request), stats: fresh.stats }, fresh, text);
				const result = projectCompilerResultToKernelOutput(fresh);
				assert.equal(result.accepted, complete, text);
				if (complete) {
					assert.deepEqual(result.diagnostics, []);
					continue;
				}
				assert.deepEqual(result.emittedModules, []);
				assert.deepEqual(result.diagnostics.map(d => d.code), ['L3004']);
				const subject = name ? name + ' payloads' : 'values';
				assert.equal(result.diagnostics[0]!.message, 'Non-exhaustive match: some ' + subject + ' are not covered');
				const offset = text.indexOf('match x') + 'match '.length;
				const { start, end } = result.diagnostics[0]!.span;
				assert.deepEqual([start.offset, end.offset], [offset, offset], text);
			}
		}
	});
});

test('match coverage keeps valid nested constructor patterns executable', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const helper = { path: 'src/helper.virune', text: 'pub enum Color { Red, Blue }\n' };
		for (const text of [
			'enum Wrap { Value(Int?), Empty }\n'
				+ 'fn pick(x: Wrap?) -> Int => match x { Some(Value(Some(_))) => 1, Some(Value(None)) => 2, Some(Empty) => 0, None => 42 }\n'
				+ 'pub fn main() -> Int => pick(None)\n',
			'import { Color } from "./helper.virune"\n'
				+ 'fn pick(x: Color?) -> Int => match x { Some(Red) => 1, Some(Blue) => 2, None => 42 }\n'
				+ 'pub fn main() -> Int => pick(None)\n',
			'fn pick(x: String?) -> Int => match x { Some("*") => 1, Some(_) => 42, None => 0 }\n'
				+ 'pub fn main() -> Int => pick(Some("text"))\n',
			'fn pick(x: Result<Bool, Int>?) -> Int => match x { Some(Ok(true)) => 1, Some(Ok(false)) => 2, Some(Err(n)) => n, None => 0 }\n'
				+ 'pub fn main() -> Int {\n let error: Result<Bool, Int> = Err(42)\n return pick(Some(error))\n}\n',
		]) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }, helper] };
			const legacy = await compileWithLegacyKernel(request);
			const output = await createSelfhostProjectKernel(module).compile(request);
			assert.deepEqual(legacy.diagnostics, [], text);
			assert.deepEqual(output.diagnostics, [], text);
			for (const result of [legacy, output]) {
				assert.equal((await executeKernelOutputWithNode(request, result)).returnValue, 42, text);
			}
		}
	});
});

test('match coverage keeps independent pattern diagnostics after a type error or shadowed binding', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const project = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [type, arms, codes] of [
			['Int', 'true => 1', ['L3005', 'L2043']],
			['Int', 'true => 1, false => 2, _ => 0', ['L2043', 'L2043']],
			['Int', 'true => 1, true => 2, _ => 0', ['L2043', 'L2043', 'L3002']],
			['Int', 'v => 1', ['L1011']],
			['Int', 'panic => 1', ['L1011']],
			['Int?', 'Some(v) => 1', ['L3004', 'L1011']],
			['Int?', 'Some(false) => missing, None => 0', ['L2043', 'L1010']],
			['(Int, Bool)', '(false, 1) => 1, _ => 0', ['L2043', 'L2043']],
			['(Int, Bool)', '(n, n) => 1, _ => 0', ['L1011']],
			['Int', '(n, _) => n, _ => 0', ['L2111', 'L1010']],
			['Int?', 'Some((1, 2)) => 1', ['L3004', 'L2111']],
			['(Int, Bool, Int)', '(1, true) => 1', ['L2112']],
			['(Int, Bool)', '(1, 2, 3) => 1', ['L2112', 'L2043', 'L2043']],
			['Int?', 'Some(1, 2) => 1, None => 0', ['L2032', 'L2043']],
			['(Int, Bool)', '(_, true) => 1, ((1, 2), true) => 2', ['L3002', 'L2111']],
		] as const) {
			const text = '// 🌱\r\npub fn classify(v: ' + type + ') -> Int => match v { ' + arms + ' }\r\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			assert.deepEqual(legacy.diagnostics.map(d => d.code), codes, text);
			const actual = await project.compile(request);
			assert.equal(actual.accepted, false, text);
			assert.deepEqual(actual.diagnostics, legacy.diagnostics, text);
			assert.deepEqual(actual.emittedModules, [], text);
		}
	});
});

test('match coverage retains independent statement and result errors', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const [body, codes] of [
			['let a: Int = match (flag) { true => false }\nreturn 42', ['L2043', 'L3003']],
			['return match (flag) { true => false }', ['L2043', 'L2043', 'L3003']],
			['return match flag { true => 1, false => false, false => 1 }', ['L2042', 'L3002']],
			['let a = match flag { true => 1 }\nlet b = missing\nreturn 42', ['L3003', 'L1010']],
			['return match flag { true => match flag { false => 1 } }', ['L3003', 'L3003']],
		] as const) {
			const text = 'pub fn main() -> Int {\nlet flag = true\n' + body + '\n}\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			assert.deepEqual(legacy.diagnostics.map(item => item.code), codes, text);
			const output = await createSelfhostProjectKernel(module).compile(request);
			assert.deepEqual(output.diagnostics, legacy.diagnostics, text);
			assert.deepEqual(output.emittedModules, [], text);
		}
	});
});

test('match coverage survives failed expressions under the original pattern bindings', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const int = '(match 1 { 1 => 1 })';
		const bool = '(match true { true => true })';
		const duplicate = '(match true { true => 42, true => 1, false => 0 })';
		for (const [expression, invalidOperand] of [
			[`${int} + missing`, true],
			[`missing + ${int}`, true],
			[`${int} + true`],
			[`if ${bool} then 1 else missing`],
			[`if true then missing else ${int}`],
			[`absent(${int})`],
			['List.append(match true { true => [1] }, missing)'],
			[`((${int}, missing), ${duplicate})`],
			[`[missing, ${int}]`],
			[`match true { true => ${int}, false => missing }`],
			['match true { true => missing }'],
			['match Some(true) { Some(x) => (match x { true => 1 }), None => missing }'],
			['match Some(1) { Some(x) => (match x { 1 => 1 }), None => missing }'],
			['match (match true { true => 1 }) { 1 => missing }'],
			[`match (${int} + missing) { 1 => 1 }`, true],
		] as const) {
			const text = `pub fn main() -> Int {\nlet n = ${expression}\nreturn 42\n}\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			const output = await createSelfhostProjectKernel(module).compile(request);
			assert.equal(output.accepted, false, text);
			assert.deepEqual(output.emittedModules, [], text);
			assert.ok(legacy.diagnostics.some(item => item.code.startsWith('L30')), text);
			if (invalidOperand) {
				// The additional type errors on arithmetic with an unknown name
				// are independent of coverage. Check every other diagnostic.
				const independent = (item: { code: string }) => item.code !== 'L2043';
				assert.deepEqual(output.diagnostics.filter(independent), legacy.diagnostics.filter(independent), text);
			} else {
				assert.deepEqual(output.diagnostics, legacy.diagnostics, text);
			}
		}
	});
});

test('match coverage retains typed sibling branches and loop inputs exactly once after a block fails', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const missingInt = 'let x = match 1 { 1 => 1 }';
		const missingBool = 'let z = match true { true => 2 }';
		const failure = 'let y = missing';
		const branch = (yes: string, no: string, condition = 'true') =>
			`if ${condition} {\n${yes}\n} else {\n${no}\n}`;
		const condition = '(match 1 { 1 => true })';
		for (const [body, codes] of [
			[branch(missingInt, failure), ['L3005', 'L1010']],
			[branch(failure, missingInt), ['L1010', 'L3005']],
			[branch(missingBool, failure, condition), ['L3005', 'L3003', 'L1010']],
			[branch(failure, missingBool, condition), ['L3005', 'L1010', 'L3003']],
			[branch(failure, 'let v = absent', condition), ['L3005', 'L1010', 'L1010']],
			[branch(branch(failure, missingInt), missingBool), ['L1010', 'L3005', 'L3003']],
			[branch(missingInt, branch(failure, missingBool)), ['L3005', 'L1010', 'L3003']],
			[missingInt + '\n' + branch(missingBool, failure), ['L3005', 'L3003', 'L1010']],
			[`while ${condition} {\n${failure}\n}`, ['L3005', 'L1010']],
			[`for i in (match 1 { 1 => [1] }) {\n${failure}\n}`, ['L3005', 'L1010']],
		] as const) {
			const text = 'pub fn main() -> Int {\n' + body + '\nreturn 42\n}\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const legacy = await compileWithLegacyKernel(request);
			assert.deepEqual(legacy.diagnostics.map(item => item.code), codes, text);
			const fresh = await createSelfhostProjectKernel(module).compile(request);
			assert.deepEqual(fresh.diagnostics, legacy.diagnostics, text);
			assert.equal(fresh.accepted, false, text);
			assert.deepEqual(fresh.emittedModules, [], text);
		}
	});
});

test('local Debug and enum coverage follow declaration edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('local-declarations', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const cases: [string, string][] = [];
		for (const type of ['Item', 'Item?', 'List<Item>']) {
			for (const traits of ['derives Debug', '', 'derives Debug']) {
				cases.push([
					'record Item ' + traits + ' { name: String }\nfn show(x: ' + type + ') -> String => Debug.format(x)',
					traits ? '' : 'L2063',
				]);
			}
		}
		for (const variants of ['Open, Closed', 'Open, Pending, Closed', 'Open, Closed']) {
			for (const arm of ['Closed', '_']) {
				cases.push([
					'enum State { ' + variants + ' }\nfn code(x: State) -> Int {\n return match x {\n Open => 0\n ' + arm + ' => 1\n }\n}',
					arm !== '_' && variants.includes('Pending') ? 'L3004' : '',
				]);
			}
		}
		for (const [variants, pattern, code] of [
			['Open, Closed', 'Open', ''],
			['Open(Int), Closed', 'Open', 'L2032'],
			['Open(Int), Closed', 'Open(value)', ''],
			['Open(Int), Closed', 'Open(_, _)', 'L2032'],
			['Open, Closed', 'UnknownState', 'L2031'],
			['Open, Closed', 'Open => 2\n Open', 'L3002'],
			['Open, Closed', 'Open', ''],
		] as const) {
			cases.push([
				'enum State { ' + variants + ' }\nfn code(x: State) -> Int {\n return match x {\n ' + pattern + ' => 0\n _ => 1\n }\n}',
				code,
			]);
		}
		for (const [source, code] of cases) {
			const text = source + '\npub fn main() -> Int => 42\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const result = session.compile(request);
			assert.deepEqual({ ...result, stats: fresh.stats }, fresh);
			assert.equal(stable.accepted, code === '', text);
			assert.equal(result.accepted, stable.accepted, text);
			if (!stable.accepted) {
				assert.equal(result.diagnostics[0]?.code, code);
				assert.equal(result.diagnostics[0]?.message, stable.diagnostics[0]?.message);
				assert.deepEqual(result.emittedModules, []);
			}
		}
	});
});

test('rejected parameter bindings preserve the original scope and Legacy source ranges', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('binding-recovery', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const rejected = [
			'fn go(Url: Int) -> Unknown => Url',
			'fn go(Url: Int) -> Unknown => List',
			'fn go(Url: Int) -> Int {\n discard None\n return 1\n}',
			'fn go(x: Int, x: String) -> Unknown => None',
			'fn go(x: Int, x: String) -> Unknown => Some(1)',
			'fn go(x: Int, x: String) -> Unknown => Ok(1)',
			'fn go(x: Int, x: String) -> Unknown => Err("bad")',
			'fn go(x: Int, x: String) -> Unit => expect(true)',
			'fn go(x: Int, x: String) -> Unit => expect(1)',
			'fn go(x: Int, x: String) -> Unknown => Some(missing)',
			'fn go(x: Int, x: String) -> Unknown => Ok(missing)',
			'fn go(x: Int, x: String) -> String => Some(missing)',
			'fn go(x: Int, x: String) -> Int => Err(missing)',
			'fn go(x: Int, x: String) -> String => Ok(missing)',
			'fn go(x: Int, x: String) -> String => Some(1)',
			'fn go(x: Int, x: String) -> String => Ok(1)',
			'fn go(x: Int, x: String) -> String => Err(1)',
			'fn go(x: Int, x: String) -> Unknown => Some()',
			'fn go(x: Int, x: String) -> Unknown => Ok()',
			'fn go(x: Int, x: String) -> Unknown => Err()',
			'fn go(x: Int, x: String) -> Unknown => Some(1,missing)',
			'fn go(x: Int, x: String) -> Unknown => Ok(1,missing)',
			'fn go(x: Int, x: String) -> Unknown => Err(1,missing)',
			'fn go(x: Int, x: String) -> Option<Int> => Some(missing)',
			'fn go(x: Int, x: String) -> Result<Int, String> => Ok(missing)',
			'fn go(x: Int, x: String) -> Result<Int, String> => Err(missing)',
			'fn go(x: Int, x: String) -> Option<Int> => Some("bad")',
			'fn go(x: Int, x: String) -> Result<Int, String> => Ok("bad")',
			'fn go(x: Int, x: String) -> Result<Int, String> => Err(2)',
			'fn go(x: Int, x: String) -> Option<Int> => Some(1,missing)',
			'fn go(x: Int, x: String) -> Result<Int, String> => Ok(1,missing)',
			'fn go(x: Int, x: String) -> Option<Unknown> => Some(1)',
			'fn go(x: Int, x: String) -> Result<Unknown, String> => Ok(1)',
			'fn go(x: Int, x: String) -> Result<Int, Unknown> => Err(1)',
			'fn go(Url: Int) -> Int => Url',
			'fn go(Url: Int) -> Int {\n discard Url\n return 1\n}',
			'fn go(None: Int) -> Int {\n discard None\n return 1\n}',
			'fn go(Url: String, List: Int) -> Bool {\n return true\n}',
			'fn go(Url: String) -> Bool {\n return 12\n}\nfn other() -> Int {\n return false\n}',
			'fn go(x: Int, x: String) -> Int {\n return x\n}',
			'fn go(x: Bool, x: String) -> Int => match x { true => 1 }',
			'fn go(x: Bool, x: String) -> Int {\n let value = match x { true => 1 }\n return missing\n}',
			'fn go(x: Int, x: String) -> String => x',
			'fn go(x: Int, x: String) -> Unknown => x',
			'fn go(x: Int, x: String) -> Unknown => 1',
			'fn go(x: Int, x: String) -> Unknown {\n if true {\n return x\n } else {\n return 2\n }\n}',
			'fn go(x: Int, x: String) -> Unknown {\n if true {\n return x\n } else {\n return missing\n }\n}',
			'fn go() -> Bool {\n let s = "🌱"\n let Url = "🌱"\n return true\n}',
			'fn go() -> Int {\n let Int: List<Int> = [1]\n return 1\n}',
			'fn go() -> Bool {\n for Debug in [1, 2] {\n  discard Debug\n }\n return true\n}',
			'fn go(Url: Int) -> Int {\n discard nope\n return 1\n}',
			'fn go(None: Int) -> Int => None',
			'fn go(None: Int) -> Unknown => None',
			'fn go(Some: Int) -> Unknown => Some',
			'fn go(Ok: Int) -> Unknown => Ok',
			'fn go(expect: Int) -> Unknown => expect',
			'fn go(Unit: Int) -> Unit => Unit',
			'fn go(expect: Int) -> Int {\n discard expect\n return 1\n}',
			'fn go(expect: Int) -> Unit => expect(true)',
			'fn go(expect: Int) -> Unit => expect(1)',
			'fn go(panic: Int) -> Int {\n discard panic\n return 1\n}',
			'fn go(Some: Int) -> Int {\n discard Some\n return 1\n}',
			'fn go() -> Bool {\n let s = "🌱"\n let Url = 1 + 2\n return true\n}',
			'fn go() -> Bool {\r\n let s = "🌱🌱"\r\n let Url = "🌱"\r\n return true\r\n}',
			'fn go(x: Int, x: String) -> Unknown? => 1',
			'fn go(x: Int, x: String) -> Unknown? => Some(1)',
			'fn go(x: Int, x: String) -> Unknown? => Ok(1)',
			'fn go(x: Int, x: String) -> Unknown? => Err(1)',
			'fn go(x: Int, x: String) -> Unknown? => Some(missing)',
			'fn go(x: Int, x: String) -> Unknown? => Ok(missing)',
			'fn go(x: Int, x: String) -> Unknown? => Err(missing)',
			'fn go(x: Int, x: String) -> Option<Unknown> => 1',
			'fn go(x: Int, x: String) -> Option<Unknown> => Some(1)',
			'fn go(x: Int, x: String) -> Option<Unknown> => Ok(1)',
			'fn go(x: Int, x: String) -> Option<Unknown> => Err(1)',
			'fn go(x: Int, x: String) -> Option<Unknown> => Some(missing)',
			'fn go(x: Int, x: String) -> Option<Unknown> => Ok(missing)',
			'fn go(x: Int, x: String) -> Option<Unknown> => Err(missing)',
			'fn go(x: Int, x: String) -> Option<Option<Unknown>> => 1',
			'fn go(x: Int, x: String) -> Option<Option<Unknown>> => Some(1)',
			'fn go(x: Int, x: String) -> Option<Option<Unknown>> => Ok(1)',
			'fn go(x: Int, x: String) -> Option<Option<Unknown>> => Err(1)',
			'fn go(x: Int, x: String) -> Option<Option<Unknown>> => Some(missing)',
			'fn go(x: Int, x: String) -> Option<Option<Unknown>> => Ok(missing)',
			'fn go(x: Int, x: String) -> Option<Option<Unknown>> => Err(missing)',
			'fn go(x: Int, x: String) -> Unknown => match true { true => 1, false => 2 }',
			'fn go(x: Int, x: String) -> Unknown => if true then 1 else 2',
			'fn go(x: Int, x: String) -> Unknown? => match true { true => 1, false => 2 }',
			'fn go(x: Int, x: String) -> Unknown? => if true then 1 else 2',
			'fn go(x: Int, x: String) -> Option<Option<Unknown>> => match true { true => 1, false => 2 }',
			'fn go(x: Int, x: String) -> Option<Option<Unknown>> => if true then 1 else 2',
		];
		const valid = 'pub fn main() -> Int {\n let Bool = 1\n return Bool\n}';
		for (const text of [valid, ...rejected, valid]) {
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			const expectedAccepted = text === valid;
			assert.equal(stable.accepted, expectedAccepted, text);
			assert.equal(fresh.accepted, expectedAccepted, text);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, text);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics, text);
			if (!expectedAccepted) assert.deepEqual(fresh.emittedModules, [], text);
		}
		// A comparison with an unresolved operand still has Bool type.
		// Do not claim an invalid outer Option merely from the L1010.
		const text = 'fn go(x: Int, x: String) -> Option<Bool> => Some(missing == 1)';
		const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
		const stable = await compileWithLegacyKernel(project);
		const fresh = compileWithProjectCompilerBoundary(module, project);
		const warm = session.compile(project);
		assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
		assert.equal(fresh.accepted, false);
		assert.deepEqual(fresh.emittedModules, []);
		const diagnostics = projectCompilerResultToKernelOutput(fresh).diagnostics;
		assert.deepEqual(diagnostics.filter(d => d.code === 'L1010'), stable.diagnostics.filter(d => d.code === 'L1010'));
		assert.ok(diagnostics.every(d => !d.message.includes('Option<<invalid>>')));
	});
});

test('rejected bindings retain nominal origins in constructor return diagnostics', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('binding-recovery-nominal', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		for (const [resultType, expression] of [
			['String', 'Some(r)'],
			['String', 'Ok(r)'],
			['String', 'Err(r)'],
			['Result<Left, Int>', 'Ok(r)'],
			['Option<Left>', 'Some(r)'],
			['Result<Int, Left>', 'Err(r)'],
		]) {
			const text = 'import { Box as Left } from "./left.virune"\nimport { Box as Right } from "./right.virune"\n'
				+ 'fn f(x: Int, x: String, l: Left, r: Right) -> ' + resultType + ' => ' + expression;
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: 'src/left.virune', text: 'pub record Box { value: Int }' },
				{ path: 'src/right.virune', text: 'pub record Box { value: Int }' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.equal(stable.accepted, false, text);
			assert.equal(fresh.accepted, false, text);
			assert.deepEqual(fresh.emittedModules, [], text);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, text);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics, text);
		}
		// Same spelling across providers does not make the nominal types equal.
		for (const [resultType, expression] of [
			['Token?', 'Some(make())'],
			['Result<Token, Int>', 'Ok(make())'],
			['Result<Int, Token>', 'Err(make())'],
		]) {
			const text = 'import { Token } from "./left.virune"\nimport { make } from "./right.virune"\n'
				+ 'fn f(x: Int, x: String) -> ' + resultType + ' => ' + expression;
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: 'src/left.virune', text: 'pub record Token { value: Int }' },
				{ path: 'src/right.virune', text: 'pub record Token { value: Int }\npub fn make() -> Token => Token { value: 1 }' },
			] };
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.equal(stable.accepted, false, text);
			assert.equal(fresh.accepted, false, text);
			assert.deepEqual(fresh.emittedModules, [], text);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, text);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics, text);
		}

	});
});

test('local bindings honor the same predeclared values as project declarations', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const [text, codes] of [
			['fn f() -> Int {\n let String = 3\n return 1\n}\n', ['L1007']],
			['fn f(List: Int) -> Int => 1\n', ['L1006']],
			['fn f() -> Int {\n for Debug in [1] {\n let n = 0\n }\n return 1\n}\n', ['L1008']],
			['fn f() -> Int {\n return match 1 {\n panic => 1\n }\n}\n', ['L1011']],
			['fn f(Bool: Int) -> Int => Bool\n', []],
		] as const) {
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const candidate = projectCompilerResultToKernelOutput(compileWithProjectCompilerBoundary(module, project));
			for (const result of [stable, candidate]) {
				assert.equal(result.accepted, codes.length === 0, text);
				assert.deepEqual(result.diagnostics.map(diagnostic => diagnostic.code), codes, text);
				if (codes.length > 0) assert.deepEqual(result.emittedModules, []);
			}
		}
	});
});

test('imported record edits report both initializer and return diagnostics at Legacy spans', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const request = { ...input, entryPath, sources: [
			{ path: entryPath, text: 'import { Ticket as Pass } from "./helper.virune"\npub fn main() -> Int {\nlet t: Pass = Pass { value: 42 }\nreturn t.value\n}\n' },
			{ path: 'src/helper.virune', text: 'pub record Ticket { value: String }\n' },
		] };
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV1,
		);
		const valid = { ...request, sources: request.sources.map(source => ({
			...source, text: source.text.replace('value: String', 'value: Int'),
		})) };
		for (const project of [valid, request, valid]) {
			const stable = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const checked = session.compile(project);
			assert.deepEqual({ ...checked, stats: fresh.stats }, fresh);
			assert.equal(fresh.accepted, project === valid, JSON.stringify(fresh.diagnostics));
			assert.deepEqual(stable.diagnostics.map(item => item.code), project === valid ? [] : ['L2043', 'L2043', 'L2043']);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics);
			if (project === request) assert.deepEqual(fresh.emittedModules, []);
		}
	});
});

test('local initializer mismatches retain the Legacy call span after Unicode text', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const prefix of ['', '// 🚀\n']) {
			const text = prefix + 'fn read() -> Bool => false\npub fn main() -> Int {\nlet n: Int = read()\nreturn 42\n}\n';
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(project);
			const preview = await createSelfhostProjectKernel(module).compile(project);
			assert.deepEqual(stable.diagnostics.map(item => item.code), ['L2043']);
			assert.deepEqual(preview.diagnostics, stable.diagnostics);
		}
	});
});

test('inserting an unrelated earlier path preserves nominal checker identities', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('stable-record-owner', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const provider = { path: 'src/model.virune', text: 'pub record Node { value: Int }\npub fn make() -> Node => Node { value: 42 }\n' };
		const entry = { path: entryPath, text: 'import { make } from "./model.virune"\npub fn main() -> Int => make().value\n' };
		const unrelated = { path: 'src/a.virune', text: 'pub fn unrelated() -> Int => 17\n' };
		for (const [sources, hits] of [
			[[entry, provider], 0],
			[[unrelated, entry, provider], 2],
			[[entry, provider], 2],
		] as const) {
			const project = { ...input, entryPath, sources };
			const cold = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.equal(cold.accepted, true, JSON.stringify(cold.diagnostics));
			assert.deepEqual({ ...warm, stats: cold.stats }, cold);
			assert.equal(warm.stats.reusedParsedModules, hits);
			assert.equal(warm.stats.reusedCheckedModules, hits);
			assert.equal(warm.stats.checkedModules, sources.length - hits);
		}
		// A type delimiter and its encoded spelling must still identify different owners.
		const text = provider.text.replace('Node { value: Int }', 'Node derives Eq { value: Int }');
		const comparison = {
			...input, entryPath, sources: [
				{ path: 'src/a<b.virune', text },
				{ path: 'src/a%2%b.virune', text },
				{ path: entryPath, text: 'import { make } from "./a<b.virune"\nimport { make as other } from "./a%2%b.virune"\npub fn main() -> Bool => make() == other()\n' },
			],
		};
		const stable = await compileWithLegacyKernel(comparison);
		const fresh = compileWithProjectCompilerBoundary(module, comparison);
		const warm = session.compile(comparison);
		assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
		assert.equal(stable.diagnostics[0]?.code, 'L2043', JSON.stringify(stable.diagnostics));
		assert.equal(fresh.diagnostics[0]?.code, 'L2043', JSON.stringify(fresh.diagnostics));
		// Compare source spellings even on Legacy builds that expose private import IDs.
		const declared = stable.diagnostics[0]!.message.replace(/\$import_[a-f0-9]+_Node\b/gu, 'Node');
		assert.equal(declared, 'Node cannot be used as Node');
		assert.equal(fresh.diagnostics[0]?.message, declared);
		assert.deepEqual(fresh.emittedModules, []);
	});
});

test('imported tuple parameters and results bind renamed record elements in the provider scope', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('tuple-bindings', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		for (const [shape, value] of [
			['(Item, Int)', '(VALUE, 1)'],
			['(String, (Item, Int))', '("x", (VALUE, 1))'],
			['List<(Item, Int)>', '[(VALUE, 1)]'],
		] as const) {
			for (const name of ['Local', 'Item', 'Local']) {
				const request = { ...input, entryPath, sources: [
					{ path: 'src/helper.virune', text: `pub record Item { value: Int }\npub fn pass(p: ${shape}) -> ${shape} => p\npub fn read(p: ${shape}) -> Int => 42\n` },
					{ path: entryPath, text: `import { Item as Local, pass, read } from "./helper.virune"\nrecord Item { value: Int }\npub fn main() -> Int => read(pass(${value.replace('VALUE', name + ' { value: 41 }')}))\n` },
				] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				const checked = session.compile(request);
				assert.deepEqual({ ...checked, stats: fresh.stats }, fresh);
				assert.equal(stable.accepted, name === 'Local');
				assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
				if (stable.accepted) {
					assert.deepEqual(fresh.diagnostics, []);
					assert.equal((await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(fresh))).returnValue, 42);
				} else {
					assert.deepEqual(stable.diagnostics.map(d => d.code), ['L2043']);
					assert.deepEqual(fresh.diagnostics.map(d => [d.code, d.sourcePath]), [['L2043', entryPath]]);
					assert.deepEqual(fresh.emittedModules, []);
				}
			}
		}
	});
});

test('adjacent record bindings keep generic applications separate from provider facts', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const model = 'pub record A { count: Int }\npub record Box<T> { value: T }\npub record B { enabled: Bool }\n';
		for (const [value, valid] of [['"ok"', true], ['3', false]] as const) {
			const text = [
				'import { A, Box, B } from "./model.virune"',
				'pub fn main() -> Int {',
				'let a = A { count: 40 }',
				'let left = Box<Int> { value: 2 }',
				'let right = Box<String> { value: ' + value + ' }',
				'let b = B { enabled: true }',
				'if b.enabled && right.value == "ok" {',
				'return a.count + left.value',
				'}',
				'return 0',
				'}', '',
			].join('\n');
			const project = { ...input, entryPath, sources: [{ path: entryPath, text }, { path: 'src/model.virune', text: model }] };
			const stable = await compileWithLegacyKernel(project);
			const candidate = compileWithProjectCompilerBoundary(module, project);
			assert.equal(stable.accepted, valid, JSON.stringify(stable.diagnostics));
			assert.equal(candidate.accepted, valid, JSON.stringify(candidate.diagnostics));
			if (valid) {
				assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(candidate))).returnValue, 42);
			} else {
				assert.equal(candidate.diagnostics[0]?.code, stable.diagnostics[0]?.code);
				assert.deepEqual(candidate.emittedModules, []);
			}
		}
	});
});

test('optional record fields preserve nominal elements without depending on declaration order', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const leaf = 'record Leaf { value: Int }\nrecord Other { value: Int }\n';
		for (const annotation of ['Leaf?', 'Option<Leaf>']) {
			const wrapper = 'record Envelope { item: ' + annotation + ' }\n';
			for (const declarations of [leaf + wrapper, wrapper + leaf]) {
				for (const [item, field, expected] of [
					['Some(Leaf { value: 42 })', 'value', 42],
					['None', 'value', 0],
					['Some(Other { value: 42 })', 'value', undefined],
					['None', 'absent', undefined],
				] as const) {
					const text = declarations
						+ 'fn read(box: Envelope) -> Int => match box.item { Some(x) => x.' + field + ', None => 0 }\n'
						+ 'pub fn main() -> Int => read(Envelope { item: ' + item + ' })\n';
					const project = { ...input, entryPath, sources: [{ path: entryPath, text }] };
					const stable = await compileWithLegacyKernel(project);
					const candidate = compileWithProjectCompilerBoundary(module, project);
					assert.equal(stable.accepted, expected !== undefined);
					assert.equal(candidate.accepted, stable.accepted, JSON.stringify(candidate.diagnostics));
					assert.deepEqual(candidate.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
					if (expected === undefined) {
						assert.deepEqual(candidate.emittedModules, []);
					} else {
						assert.equal((await executeKernelOutputWithNode(project, stable)).returnValue, expected);
						assert.equal((await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(candidate))).returnValue, expected);
					}
				}
			}
		}
	});
});

test('strict and runtime bindings keep source property keys while escaping local names', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const name of ['arguments', 'eval', 'implements', 'interface', 'package', 'private', 'protected', 'public', 'intAdd', 'viruneEquals']) {
			const text = [
				'record Item { ' + name + ': Int }',
				'fn read(' + name + ': Item) -> Int => ' + name + '.' + name,
				'fn unwrap(x: Int?) -> Int => match x { Some(' + name + ') => ' + name + ', None => 0 }',
				'pub fn main() -> Int {',
				' let mut ' + name + ' = 41',
				' ' + name + ' = ' + name + ' + 1',
				' if ' + name + ' != 42 {', '  return 0', ' }',
				' return unwrap(Some(read(Item { ' + name + ': ' + name + ' })))',
				'}',
				'',
			].join('\n');
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			for (const result of [await compileWithLegacyKernel(request), await kernel.compile(request)]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				const execution = await executeKernelOutputWithNode(request, result);
				assert.equal(execution.panic, null, name);
				assert.equal(execution.returnValue, 42, name);
			}
		}
	});
});

test('runtime helpers and source functions keep distinct bindings across modules', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [name, local, annotation] of [
			['intAdd', 'intAdd', ''],
			['intAdd', 'viruneEquals', ''],
			['plus', 'intAdd', ''],
			['intAdd', 'intAdd', '@jsExport\n'],
		] as const) {
			const project = {
				...input, entryPath, sources: [
					{ path: 'src/lib.virune', text: `${annotation}pub fn ${name}(n: Int) -> Int => n + 1\n` },
					{ path: entryPath, text: [
						`import { ${name === local ? name : name + ' as ' + local} } from "./lib.virune"`,
						'fn stringNormalizeNfc(n: Int) -> Int => n + 1',
						`pub fn main() -> Int => stringNormalizeNfc(${local}(40))`,
						'',
					].join('\n') },
				],
			};
			for (const result of [await compileWithLegacyKernel(project), await kernel.compile(project)]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				const execution = await executeKernelOutputWithNode(project, result);
				assert.equal(execution.panic, null, JSON.stringify(execution.panic));
				assert.equal(execution.returnValue, 42);
			}
		}
	});
});

test('Legacy interpolation escapes the binding root and keeps property spelling', async () => {
	await withGeneratedCompiler(async (_module, input) => {
		const entryPath = 'src/main.virune';
		const text = [
			'record Box { intAdd: Int }',
			'pub fn main() -> String {',
			' let intAdd = 41',
			' let viruneEquals = Box { intAdd: intAdd + 1 }',
			' return "{intAdd}/{viruneEquals.intAdd}"',
			'}',
			'',
		].join('\n');
		const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
		const result = await compileWithLegacyKernel(request);
		assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
		const execution = await executeKernelOutputWithNode(request, result);
		assert.equal(execution.panic, null);
		assert.equal(execution.returnValue, '41/42');
	});
});

test('Legacy named imports retain provider enum values through escaped local aliases', async () => {
	await withGeneratedCompiler(async (_module, input) => {
		const entryPath = 'src/main.virune';
		for (const name of ['Intl', 'intAdd', 'MyMood']) {
			const request = {
				...input, entryPath, sources: [
					{ path: entryPath, text: `import { Mood as ${name} } from "./mood.virune"\npub fn main() -> ${name} => ${name}.Happy\n` },
					{ path: 'src/mood.virune', text: 'pub enum Mood { Happy }\n' },
				],
			};
			const result = await compileWithLegacyKernel(request);
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			const runtime = await executeKernelOutputWithNode(request, result);
			assert.equal(runtime.panic, null);
			assert.deepEqual(runtime.returnValue, { $tag: 'Happy', $values: [] });
		}
	});
});

test('Legacy interpolation keeps builtin names alongside escaped local bindings', async () => {
	await withGeneratedCompiler(async (_module, input) => {
		const entryPath = 'src/main.virune';
		const text = 'pub fn main() -> String {\n let intAdd = 42\n return "{None}/{intAdd}"\n}\n';
		const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
		const result = await compileWithLegacyKernel(request);
		assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
		const execution = await executeKernelOutputWithNode(request, result);
		assert.equal(execution.panic, null, JSON.stringify(execution.panic));
		assert.equal(execution.returnValue, '[object Object]/42');
	});
});

test('Legacy public and package constants retain export spelling and interpolation bindings', async () => {
	await withGeneratedCompiler(async (_module, input) => {
		const entryPath = 'src/main.virune';
		for (const name of ['Intl', 'intAdd']) {
			const request = {
				...input, entryPath, sources: [
					{ path: 'src/helper.virune', text: `internal const ${name}: Int = 41\n` },
					{ path: entryPath, text: [
						`import { ${name} as value } from "./helper.virune"`,
						`pub const ${name}: Int = 42`,
						`pub fn main() -> String => "{value}/{${name}}"`,
						'',
					].join('\n') },
				],
			};
			const result = await compileWithLegacyKernel(request);
			assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
			const execution = await executeKernelOutputWithNode(request, result);
			assert.equal(execution.panic, null, JSON.stringify(execution.panic));
			assert.equal(execution.returnValue, '41/42');
		}
	});
});

test('optional assignment is directional and leaves list and Result parameters invariant', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseModuleBodies: true, reuseUnchangedResult: true },
		);
		for (const [text, accepted] of [
			['pub fn main() -> Int? => 42', true],
			['pub fn main() -> Int? => if true then 42 else None', true],
			['pub fn main() -> Option<Int> => 42', true],
			['fn read(x: Int?) -> Int? => x\npub fn main() -> Int? => read(42)', true],
			['record Box { value: Int? }\npub fn main() -> Int? => Box { value: 42 }.value', true],
			['pub fn main() -> Int? {\n let mut value: Int? = None\n value = 42\n return value\n}', true],
			['pub fn main() -> Int? => match true { true => 42, false => 0 }', true],
			['pub fn main() -> Int? => match true { true => 42, false => Some(0) }', true],
			['pub fn main() -> Option<Int> => match true { true => Some(42), false => 0 }', true],
			['fn read(x: Int?) -> Int => x\npub fn main() -> Int => 42', false],
			['pub fn main() -> String? => 42', false],
			['pub fn main() -> List<Int?> => [42]', false],
			['pub fn main() -> Result<Int?, String> => Ok(42)', false],
			['pub fn main() -> Result<Int?, String> => Ok(if true then 42 else 0)', false],
			['pub fn main() -> Result<Int, String?> => Err("bad")', false],
			['pub fn main() -> Result<Int?, String> => Ok(Some(42))', true],
			['pub fn main() -> Int? => 42', true],
		] as const) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text: text + '\n' }] };
			const stable = await compileWithLegacyKernel(request);
			assert.equal(stable.accepted, accepted, text);
			const { stats: _fresh, ...fresh } = await kernel.compile(request);
			const checked = projectCompilerResultToKernelOutput(session.compile(request));
			const { stats: _cached, ...cached } = checked;
			assert.deepEqual(cached, fresh, text);
			assert.equal(checked.accepted, accepted, text);
			if (accepted) {
				assert.deepEqual(await executeKernelOutputWithNode(request, checked), await executeKernelOutputWithNode(request, stable), text);
			} else {
				assert.deepEqual(checked.emittedModules, []);
				assert.deepEqual(checked.diagnostics.map(item => item.code), stable.diagnostics.map(item => item.code), text);
			}
		}
		// A generic argument cannot borrow a concrete type from the enclosing result.
		for (const text of [
			'pub fn main() -> Option<Option<Int>> => Some(None)',
			'pub fn main() -> Result<Int?, String> => Ok(if true then None else None)',
			'pub fn main() -> Result<Int, String?> => Err(None)',
		]) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text: text + '\n' }] };
			assert.equal((await compileWithLegacyKernel(request)).accepted, false, text);
			const { stats: _fresh, ...fresh } = await kernel.compile(request);
			const { stats: _cached, ...cached } = projectCompilerResultToKernelOutput(session.compile(request));
			assert.deepEqual(cached, fresh, text);
			assert.equal(cached.accepted, false, text);
			assert.deepEqual(cached.emittedModules, []);
			assert.ok(cached.diagnostics.length > 0);
		}
	});
});

test('hidden imported record field diagnostics keep declared source spelling across compilers', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('hidden-field-display', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const request: ProjectInput = { ...input, entryPath, sources: [
			{ path: entryPath, text: 'import { make } from "./model.virune"\npub fn main() -> Int {\nlet item = make(42)\nreturn item.missing\n}\n' },
			{ path: 'src/model.virune', text: 'pub record Item derives Eq { value: Int }\npub fn make(value: Int) -> Item => Item { value: value }\n' },
		] };
		const legacy = await compileWithLegacyKernel(request);
		const cold = compileWithProjectCompilerBoundary(compiler, request);
		assert.equal(legacy.accepted, false);
		assert.equal(cold.accepted, false);
		assert.deepEqual(legacy.diagnostics.map(item => [item.code, item.message]), [['L2014', 'Type Item has no field missing']]);
		assert.deepEqual(cold.diagnostics.map(item => [item.code, item.message]), [['L2014', 'Type Item has no field missing']]);
		for (const result of [session.compile(request), session.compile(request)]) assert.deepEqual({ ...result, stats: cold.stats }, cold);
	});
});

test('mixed unavailable result and parameter preserve both import diagnostics in either order', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const warm = createCheckedProjectSession(
			createFrontendParseSession('mixed-unavailable', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const names of ['scan, useB', 'useB, scan']) {
			for (const state of ['bad', 'bad', 'homonym', 'repaired', 'bad']) {
				const valid = state === 'repaired';
				const project = { ...input, entryPath, sources: [
					{ path: 'src/lexer.virune', text: valid ? 'pub fn scan() -> Int => 42\npub fn useB(x: Int) -> Int => x\n' : 'import { A, B } from "./model.virune"\npub fn scan() -> A => A { value: 42 }\npub fn useB(x: B) -> Int => x.value\n' },
					{ path: entryPath, text: '//! 🎲\r\nimport { ' + names + ' } from "./lexer.virune"\r\n' + (state === 'homonym' ? 'record B {value: Int}\r\n' : '') + 'pub fn main() -> Int => ' + (valid ? 'useB(scan())' : '42') + '\n' },
					{ path: 'src/model.virune', text: 'pub record A { value: Int }\npub record B { value: Int }\n' },
				] };
				const legacy = await compileWithLegacyKernel(project);
				const fresh = compileWithProjectCompilerBoundary(module, project);
				assert.deepEqual({ ...warm.compile(project), stats: fresh.stats }, fresh);
				const out = projectCompilerResultToKernelOutput(fresh);
				assert.equal(fresh.accepted, valid);
				assert.deepEqual(out.diagnostics, legacy.diagnostics);
				if (valid) {
					assert.equal((await executeKernelOutputWithNode(project, out)).returnValue, 42);
				} else {
					assert.deepEqual(out.diagnostics.map(d => d.code), ['L4011', 'L4011']);
					assert.deepEqual(fresh.emittedModules, []);
				}
			}
		}
	});
});

test('record field diagnostics match Legacy ranges for local and imported constructors', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const declaration = 'pub record Box { value: Int }\n';
		for (const imported of [false, true]) {
			for (const fields of ['', 'value: 42, value: 1', 'wrong: 1 + 2', 'wrong: "🐈"', 'value: 42, wrong: (42)']) {
				const prefix = imported ? 'import { Box } from "./data.virune"\n' : declaration;
				const text = '//! 🎲\r\n' + prefix + 'pub fn main() -> Int {\nlet b = Box { ' + fields + ' }\nreturn 42\n}\n';
				const project = { ...input, entryPath, sources: [
					...(imported ? [{ path: 'src/data.virune', text: declaration }] : []),
					{ path: entryPath, text },
				] };
				const legacy = await compileWithLegacyKernel(project);
				const fresh = compileWithProjectCompilerBoundary(module, project);
				assert.equal(legacy.accepted, false);
				assert.equal(fresh.accepted, false);
				assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, legacy.diagnostics, text);
				assert.deepEqual(fresh.emittedModules, []);
			}
		}
	});
});

test('recovered import diagnostics survive structural record validation', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const warm = createCheckedProjectSession(
			createFrontendParseSession('unavailable-before-record', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const order of ['scan, Box', 'Box, scan']) {
			for (const stage of ['missing', 'missing', 'arity', 'valid', 'missing']) {
				const valid = stage === 'valid';
				const suffix = stage === 'arity'
					? 'record Holder { value: Box<Int> }\npub fn main() -> Int => 42\n'
					: 'pub fn main() -> Int {\n let boxed = Box{' + (valid ? 'value:42' : '') + '}\n return boxed.value\n}\n';
				const project = { ...input, entryPath, sources: [
					{ path: 'src/lexer.virune', text: 'import { Token } from "./model.virune"\n' + (valid ? 'internal' : 'pub') + ' fn scan() -> Token => Token { value: 42 }\npub record Box { value: Int }\npub fn make() -> Box => Box { value: 42 }\n' },
					{ path: entryPath, text: '//! 🎲\r\nimport { ' + order + ' } from "./lexer.virune"\r\n' + suffix },
					{ path: 'src/model.virune', text: 'pub record Token { value: Int }\n' },
				] };
				const legacy = await compileWithLegacyKernel(project);
				const fresh = compileWithProjectCompilerBoundary(module, project);
				const out = projectCompilerResultToKernelOutput(fresh);
				assert.deepEqual({ ...warm.compile(project), stats: fresh.stats }, fresh);
				assert.equal(fresh.accepted, valid);
				if (valid) {
					assert.deepEqual(out.diagnostics, legacy.diagnostics);
					assert.equal((await executeKernelOutputWithNode(project, out)).returnValue, 42);
				} else {
					const code = stage === 'arity' ? 'L2041' : 'L2027';
					assert.deepEqual(out.diagnostics.map(d => d.code), ['L4011', code]);
					assert.deepEqual(out.diagnostics, legacy.diagnostics);
					assert.deepEqual(fresh.emittedModules, []);
				}
			}
		}
	});
});

test('complete expression return ranges agree after incremental changes', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('return-body-range', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		const request = (expression: string, type = 'Int') => ({ ...input, entryPath, sources: [
			{ path: entryPath, text: '// 🚀\r\nimport { Ticket } from "./helper.virune"\r\nfn wrong(value: Ticket) -> Int => ' + expression + '\r\npub fn main() -> Int => 42\r\n' },
			{ path: 'src/helper.virune', text: 'pub record Ticket { value: ' + type + ' }\n' },
		] });
		for (const expression of ['value.value', '(value.value)', '(((value.value)))', 'if true then value.value else value.value', '(if true then (value.value) else (value.value))', 'if true then if true then value.value else value.value else value.value']) {
			for (const type of ['Int', 'Bool', 'Bool', 'Int']) {
				const project = request(expression, type);
				const source = project.sources[0]!.text;
				const start = source.indexOf(expression, source.indexOf('=>'));
				const stable = await compileWithLegacyKernel(project);
				const fresh = compileWithProjectCompilerBoundary(module, project);
				const warm = session.compile(project);
				assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, expression);
				assert.equal(stable.accepted, type === 'Int', expression);
				assert.equal(fresh.accepted, stable.accepted, JSON.stringify(fresh.diagnostics));
				assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics, expression);
				if (!fresh.accepted) {
					assert.deepEqual(stable.diagnostics.map(item => [item.code, item.span.start.offset, item.span.end.offset]), [['L2043', start, start + expression.length - 1]], expression);
					assert.deepEqual(fresh.emittedModules, []);
				}
			}
		}
	});
});

test('qualified byte and URL results retain complete expression-body diagnostic ranges', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('qualified-return-body-range', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		for (const [expression, resultType, wrongType] of [
			['(Bytes.length(Bytes.empty()))', 'Int', 'String'],
			['(MutableBytes.length(MutableBytes.fromBytes(Bytes.empty())))', 'Int', 'String'],
			['(if true then Bytes.length(Bytes.empty()) else 1)', 'Int', 'String'],
			['(Url.encodeComponent("雪"))', 'String', 'Int'],
		] as const) {
			for (const type of [resultType, wrongType, wrongType, resultType]) {
				const text = '// 🚀\r\npub fn main() -> ' + type + ' => ' + expression + '\r\n';
				const source = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(source);
				const fresh = compileWithProjectCompilerBoundary(module, source);
				const warm = session.compile(source);
				assert.equal(stable.accepted, type === resultType, text);
				assert.equal(fresh.accepted, stable.accepted, text);
				assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics, text);
				assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, text);
				if (!fresh.accepted) {
					const start = text.indexOf(expression);
					assert.deepEqual(stable.diagnostics.map(d => [d.code, d.span.start.offset, d.span.end.offset]), [['L2043', start, start + expression.length - 1]]);
					assert.deepEqual(fresh.emittedModules, []);
				} else {
					const actual = await executeKernelOutputWithNode(source, projectCompilerResultToKernelOutput(fresh));
					assert.equal(actual.panic, null);
					assert.deepEqual(actual.returnValue, (await executeKernelOutputWithNode(source, stable)).returnValue);
				}
			}
		}
		// Independent argument and returned-type errors must both retain their own spans.
		const expression = '(Bytes.length(42))';
		const text = '// 🚀\r\npub fn main() -> String => ' + expression + '\r\n';
		const source = { ...input, entryPath, sources: [{ path: entryPath, text }] };
		const stable = await compileWithLegacyKernel(source);
		const fresh = compileWithProjectCompilerBoundary(module, source);
		const warm = session.compile(source);
		assert.equal(fresh.accepted, false);
		assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics);
		assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
		const start = text.indexOf(expression);
		const argument = text.indexOf('42');
		assert.deepEqual(stable.diagnostics.map(d => [d.code, d.span.start.offset, d.span.end.offset]), [
			['L2043', start, start + expression.length - 1], ['L2043', argument, argument + 1],
		]);
		assert.deepEqual(fresh.emittedModules, []);
	});
});

test('String member calls and function values resolve the same runtime signatures', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = createSelfhostProjectKernel(module);
		for (const [type, expression, expected] of [
			['Bool', 'String.endsWith("xy🌿", "🌿")', true],
			['Bool', 'String.endsWith("🌿", "")', true],
			['Bool', 'String.isEmpty("") && String.isNotEmpty(" ")', true],
			['String', 'String.trim("  余白  ")', '余白'],
			['String', 'String.trimStart("  a  ")', 'a  '],
			['String', 'String.trimEnd("  a  ")', '  a'],
			['String', 'String.toUpperCase("Straße")', 'STRASSE'],
			['String', 'String.toLowerCase("İ")', 'i̇'],
			['List<String>', 'String.split("🔵a🔵", "🔵")', ['', 'a', '']],
			['String', 'String.join(String.split("a-b-c", "-"), ",")', 'a,b,c'],
			['String', 'String.replace("aba", "a", "x")', 'xbx'],
			['String', 'String.replace("ab", "", "-")', '-a-b-'],
			['String', 'match String.at("a🌿b", 1) { Some(x) => x, None => "missing" }', '🌿'],
			['String', 'match String.at("🌿", 1) { Some(x) => x, None => "missing" }', 'missing'],
			['String', 'match String.at("🌿", -1) { Some(x) => x, None => "missing" }', 'missing'],
		] as const) {
			const text = `pub fn main() -> ${type} => ${expression}\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const actual = await compiler.compile(request);
			assert.equal(stable.accepted, true, text);
			assert.deepEqual(actual.diagnostics, [], text);
			assert.equal(actual.accepted, true, text);
			const runtime = await executeKernelOutputWithNode(request, actual);
			assert.deepEqual(runtime, await executeKernelOutputWithNode(request, stable), text);
			assert.deepEqual(runtime.returnValue, expected, text);
		}
		for (const text of [
			'pub fn main() -> Bool {\n let suffix = String.endsWith\n return suffix("abc", "bc")\n}\n',
			'pub fn main() -> Bool {\n let trim = String.trim\n return trim(" 🌿 ") == "🌿"\n}\n',
			'pub fn main() -> Bool {\n let size = String.length\n return size("🚀") == 1\n}\n',
			'pub fn main() -> Bool {\n let stringEndsWith = String.endsWith\n return stringEndsWith("abc", "c")\n}\n',
			'fn apply(f: fn(String) -> String) -> String => f(" café ")\npub fn main() -> Bool => apply(String.trim) == "café"\n',
		]) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const actual = await compiler.compile(request);
			assert.equal(stable.accepted, true, text);
			assert.deepEqual(actual.diagnostics, [], text);
			assert.deepEqual(actual.emittedModules, stable.emittedModules, text);
			assert.equal((await executeKernelOutputWithNode(request, actual)).returnValue, true, text);
		}
	});
});

test('String calls validate argument types and arities before publishing HIR', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = createSelfhostProjectKernel(module);
		for (const [type, expression, code] of [
			['Bool', 'String.endsWith("abc")', 'L2013'],
			['Bool', 'String.endsWith("abc", false)', 'L2043'],
			['String', 'String.replace("x", "y")', 'L2013'],
			['String', 'String.replace("x", "y", 0)', 'L2043'],
			['String', 'String.trim(42)', 'L2043'],
			['String?', 'String.at("text", "0")', 'L2043'],
			['List<String>', 'String.split("text", 1)', 'L2043'],
			['Bool', 'String.isEmpty()', 'L2013'],
			['Int', 'String.length("ab", "cd")', 'L2013'],
			['Bool', 'String.contains("a")', 'L2013'],
			['String', 'String.join([])', 'L2013'],
			['String', 'String.slice("ab", 0)', 'L2013'],
			['String', 'String.trim<Int>("ab")', 'L2046'],
		] as const) {
			const text = `// 🌿\r\npub fn main() -> ${type} => ${expression}\r\n`;
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const actual = await compiler.compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), [code], text);
			assert.deepEqual(actual.diagnostics, stable.diagnostics, text);
			assert.equal(actual.accepted, false, text);
			assert.deepEqual(actual.emittedModules, []);
		}
	});
});

test('Unicode normalization and grapheme boundaries agree with Legacy', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		const request = (body: string, type: string): ProjectInput => ({
			...input, entryPath, sources: [{ path: entryPath, text: `pub fn main() -> ${type} => ${body}\n` }],
		});
		for (const [body, type, expected] of [
			['String.normalizeNfc("é")', 'String', 'é'],
			['String.normalizeNfd("é")', 'String', 'é'],
			['String.normalizeNfkc("Ａ")', 'String', 'A'],
			['String.normalizeNfkd("ﬁ")', 'String', 'fi'],
			['String.graphemeLength("é👩‍💻")', 'Int', 2],
			['List.length(String.graphemes("🇯🇵é"))', 'Int', 2],
			['String.graphemeLength(String.normalizeNfd("é")) == 1 && Url.isValid("https://example.com")', 'Bool', true],
			['String.normalizeNfc(match Url.decodeComponent("%65%CC%81") { Ok(value) => value, Err(_) => "" })', 'String', 'é'],
		] as const) {
			const project = request(body, type);
			for (const result of [await compileWithLegacyKernel(project), await kernel.compile(project)]) {
				assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
				const runtime = await executeKernelOutputWithNode(project, result);
				assert.equal(runtime.panic, null);
				assert.equal(runtime.returnValue, expected);
			}
		}
		for (const [body, type] of [
			['String.normalizeNfc(1)', 'String'],
			['String.graphemes()', 'List<String>'],
			['String.graphemeLength("a", "b")', 'Int'],
		] as const) {
			const project = request(body, type);
			const legacy = await compileWithLegacyKernel(project);
			const result = await kernel.compile(project);
			assert.equal(legacy.accepted, false);
			assert.equal(result.accepted, false);
			assert.deepEqual(result.diagnostics, legacy.diagnostics);
		}
	});
});

test('Unicode builtins preserve binding, diagnostic and incremental repair boundaries', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV1: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV1,
		);
		const sources = [
			'import { f as String } from "./helper.virune"\npub fn main() -> Int => String.graphemeLength("a")\n',
			'pub fn main() -> Int {\r\n let a = "😀😀"\r\n return String.graphemeLength(missing)\r\n}\r\n',
			'fn one(a: Int) -> Int => a\npub fn main() -> Int? => one()\n',
			'fn one(a: Int) -> Int => a\npub fn main() -> Option<Int> => one()\n',
			'fn String(a: Int) -> Int => a\npub fn main() -> Int => String.graphemeLength("a")\n',
			'// 🚀\r\nfn Url() -> Int => 7\r\npub fn main() -> Bool => String.graphemeLength("👩‍💻") == 1 && Url.isValid("https://example.com")\r\n',
			'// 🚀\r\nfn Url() -> Int => "wrong"\r\npub fn main() -> Int => String.graphemeLength(missing)\r\n',
			'fn String(a: Int) -> Int => a\npub fn main() -> Bool => Url.isValid("https://example.com")\n',
			'pub fn main() -> Int => String.graphemeLength("👩‍💻")\n',
			'pub fn main() -> Int => String.graphemeLength(0)\n',
			'pub fn main() -> Int => String.graphemeLength()\n',
			'pub fn main() -> String => String.normalizeNfc("é")\n',
			'pub fn main() -> String => String.normalizeNfc(1)\n',
			'pub fn main() -> String => String.normalizeNfc("é")\n',
		];
		for (const text of sources) {
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				...(text.startsWith('import ') ? [{ path: 'src/helper.virune', text: 'pub fn f(a: Int) -> Int => a\n' }] : []),
			] };
			const legacy = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			for (const actual of [fresh, session.compile(request), session.compile(request)]) {
				assert.equal(actual.accepted, legacy.accepted, text);
				assert.deepEqual(projectCompilerResultToKernelOutput(actual).diagnostics, legacy.diagnostics, text);
				assert.deepEqual({ ...actual, stats: fresh.stats }, fresh, text);
			}
		}
	});
});

test('reserved global binding collisions retain independent diagnostics in fresh and warm builds', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), exports.parseFrontendContract, () => undefined),
			exports.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const cases = [
			'fn Int() -> Int => 1\nfn Url() -> Int => 7\npub fn main() -> Bool => Url.isValid("https://example.com")\n',
			'fn Url() -> Int => false\nfn Int() -> Int => 1\npub fn main() -> Bool => Url.isValid("https://example.com")\n',
			'fn String(a: Int) -> Int => a\nfn Int() -> Int => 7\npub fn main() -> Int => String.graphemeLength("a")\n',
			'fn Int() -> Int => 1\nfn Int() -> Int => 7\npub fn main() -> Int => 1\n',
			'import { f as Int, g as Url } from "./helper.virune"\npub fn main() -> Bool => Url.isValid("a")\n',
			'import { g as Url, f as Int } from "./helper.virune"\npub fn main() -> Bool => Url.isValid("a")\n',
			'import { f as Int, g as String } from "./helper.virune"\npub fn main() -> Int => String.graphemeLength("a")\n',
			'fn String(a: Int) -> Int => a\nfn Url() -> Int => 7\npub fn main() -> Int => String.graphemeLength("a")\n',
			'fn Url() -> Int => 7\nfn String(a: Int) -> Int => a\npub fn main() -> Int => String.graphemeLength("a")\n',
			'// 🚀\r\nfn String(a: Int) -> Int => a\r\nfn Url() -> Int => false\r\npub fn main() -> Int => String.graphemeLength("a")\r\n',
			'fn String(a: Int) -> Int => "bad"\npub fn main() -> Int => String.graphemeLength("a")\n',
			'// 🚀\r\nfn String(a: Int) -> Int => (String.normalizeNfc("é"))\r\nfn Url() -> Int => (Url.isValid("x"))\r\npub fn main() -> Bool => Url.isValid("https://example.com")\r\n',
			'// 🚀\r\npub fn main() -> String => (String.graphemeLength("👩‍💻"))\r\n',
			'// 🚀\r\npub fn main() -> String => (if true then String.graphemeLength("é") else String.graphemeLength("👩‍💻"))\r\n',
			'// 🚀\r\npub fn main() -> String => (if true then Url.isValid("https://example.com") else Url.isValid("bad"))\r\n',
			'fn String(a: Int) -> Int => a\npub fn main() -> Int => String(1)\n',
			'pub fn main() -> Int => String(1)\n',
			'import { f as String, g as Url } from "./helper.virune"\npub fn main() -> Bool => Url.isValid(String.normalizeNfc("a"))\n',
			'import { g as Url, f as String } from "./helper.virune"\npub fn main() -> Bool => Url.isValid(String.normalizeNfc("a"))\n',
			'pub fn main() -> Bool => Url.isValid(String.normalizeNfc("https://example.com"))\n',
		];
		for (const text of cases) {
			const project = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: 'src/helper.virune', text: 'pub fn f(a: Int) -> Int => a\npub fn g() -> Int => 7\n' },
			] };
			const legacy = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			assert.equal(fresh.accepted, legacy.accepted, text);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, legacy.diagnostics, text);
			for (const actual of [session.compile(project), session.compile(project)]) {
				assert.deepEqual({ ...actual, stats: fresh.stats }, fresh, text);
			}
			if (legacy.accepted) {
				const runtime = await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(fresh));
				assert.equal(runtime.panic, null, text);
				assert.equal(runtime.returnValue, true, text);
			} else {
				assert.deepEqual(fresh.emittedModules, [], text);
			}
		}
	});
});

test('Unicode operations compose with Validation callables, byte namespaces and reserved-name recovery', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const providerPath = 'src/helper.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('unicode-qualified-namespace-receipts', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const valid = `fn normalize(value: String) -> String => String.normalizeNfc(value)
fn measure(value: String) -> Int => String.graphemeLength(value)
pub fn main() -> Bool {
 let v = Validation.valid<fn(String)->String,String>(normalize)
 let text = match v { Ok(f) => f("é"), Err(_) => "" }
 let length = match Validation.map<String,String,Int>(Validation.valid<String,String>(text), measure) { Ok(n) => n, Err(_) => 0 }
 return text == "é" && length == 1 && Bytes.length(Bytes.fromUtf8(text)) == 2 && Url.isValid("https://example.com")
}
`;
		const reserved = [
			'fn String(a: Int) -> Int => (String.normalizeNfc("é"))',
			'fn Bytes() -> Int => "bad"',
			'fn Validation() -> Int => "bad"',
			'fn Url() -> Int => 7',
			'fn Int() -> Int => 1',
		];
		const suffix = 'pub fn main() -> Bool => String.graphemeLength("é") == 1 && Bytes.length(Bytes.fromUtf8("x")) == 1\n';
		for (const [text, provider, accepted] of [
			[valid, '', true],
			['// 🚀\r\n' + reserved.join('\r\n') + '\r\n' + suffix, '', false],
			[[...reserved].reverse().join('\n') + '\n' + suffix, '', false],
			['import { a as String, b as Bytes, c as Validation, d as Url, e as Int } from "./helper.virune"\n' + suffix,
				'pub fn a() -> Int => 1\npub fn b() -> Int => 2\npub fn c() -> Int => 3\npub fn d() -> Int => 4\npub fn e() -> Int => 5\n', false],
			['import { e as Int, d as Url, c as Validation, b as Bytes, a as String } from "./helper.virune"\n' + suffix,
				'pub fn a() -> Int => 1\npub fn b() -> Int => 2\npub fn c() -> Int => 3\npub fn d() -> Int => 4\npub fn e() -> Int => 5\n', false],
			['// 🚀\r\npub fn main() -> Bool {\r\n let v: Validation<fn(Missing)->Int,String> = Validation.invalid(String.normalizeNfc("é"))\r\n return match v { Ok(_) => false, Err(_) => true }\r\n}\r\n', '', false],
			[valid, '', true],
		] as const) {
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				...(provider === '' ? [] : [{ path: providerPath, text: provider }]),
			] };
			const stable = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			assert.equal(stable.accepted, accepted, text);
			assert.equal(fresh.accepted, accepted, JSON.stringify(fresh.diagnostics));
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics, text);
			for (const warm of [session.compile(request), session.compile(request)]) {
				assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, text);
			}
			if (provider === '') {
				const standalone = await compileWithSelfhostMvp(module, request);
				assert.equal(standalone.accepted, accepted, text);
				assert.deepEqual(standalone.diagnostics.map(d => [d.code, d.message]).sort(), stable.diagnostics.map(d => [d.code, d.message]).sort(), text);
				if (accepted) assert.deepEqual(await executeKernelOutputWithNode(request, standalone), await executeKernelOutputWithNode(request, stable));
				else assert.deepEqual(standalone.emittedModules, []);
			}
			if (accepted) {
				assert.deepEqual(await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(fresh)), await executeKernelOutputWithNode(request, stable));
			} else {
				assert.deepEqual(fresh.emittedModules, []);
				if (text.includes('fn String(') || text.startsWith('import ')) {
					assert.equal(stable.diagnostics.filter(d => d.code === 'L1005').length, 5, text);
				}
			}
		}
	});
});

test('Unicode calls retain Validation visible-callable reuse counters across edited provider arities', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const providerPath = 'src/helper.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('unicode-validation-callable-leaf', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const text = `import { Box as Wrapped, Unused } from "./helper.virune"
pub fn main() -> Bool {
 let normalized = String.normalizeNfc("é")
 let invalid = Validation.invalid<fn(Wrapped<Int>)->Int,String>(normalized)
 let failed = match invalid { Ok(_) => false, Err(_) => true }
 return failed && String.graphemeLength(normalized) == 1 && Bytes.length(Bytes.fromUtf8(normalized)) == 2
}
`;
		const original = 'pub record Box<T> { value:T }\npub record Unused<T> { value:T }\n';
		const changedUnused = 'pub record Box<T> { value:T }\npub record Unused<T,U> { value:T\n other:U }\n';
		const changedUsed = 'pub record Box<T,U> { value:T\n other:U }\npub record Unused<T,U> { value:T\n other:U }\n';
		for (const [helper, accepted, counts] of [
			[original, true, [2, 0]], [original, true, [0, 2]], [changedUnused, true, [1, 1]],
			[changedUsed, false, [2, 0]], [changedUnused, true, [2, 0]], [changedUnused, true, [0, 2]],
		] as const) {
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }, { path: providerPath, text: helper }] };
			const stable = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const warm = session.compile(request);
			assert.equal(stable.accepted, accepted);
			assert.equal(fresh.accepted, accepted, JSON.stringify(fresh.diagnostics));
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.deepEqual([warm.stats.checkedModules, warm.stats.reusedCheckedModules], counts);
			if (accepted) assert.deepEqual(await executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(warm)), await executeKernelOutputWithNode(request, stable));
			else {
				assert.deepEqual(warm.emittedModules, []);
				assert.equal(warm.diagnostics.find(d => d.code === 'L2041')?.message, stable.diagnostics.find(d => d.code === 'L2041')?.message);
			}
		}
	});
});

test('imported record entry errors retain declared fields during checking and repair', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('record-recovery', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const [field, fields, result, codes] of [
			['value', 'value: 42', 'b.value', []],
			['other', 'value: 42', 'b.value', ['L2027', 'L2026', 'L2014']],
			['other', 'value: 42', '1 + b.value', ['L2027', 'L2026', 'L2014', 'L2043']],
			['other', 'value: 42', 'b.other', ['L2027', 'L2026']],
			['other', '', 'b.value', ['L2027', 'L2014']],
			['other', 'other: 1, other: 2', 'b.value', ['L2025', 'L2014']],
			['value', 'value: 42, other: 1', 'b.other', ['L2026', 'L2014']],
			['value', 'value: 42', 'b.value', []],
		] as const) {
			const project = { ...input, entryPath, sources: [
				{ path: 'src/data.virune', text: `pub record Box { ${field}: Int }\n` },
				{ path: entryPath, text: '//! 🐈\r\nimport { Box } from "./data.virune"\n'
					+ `pub fn main() -> Int {\nlet b = Box { ${fields} }\nreturn ${result}\n}\n` },
			] };
			const legacy = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			const warm = session.compile(project);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.deepEqual(legacy.diagnostics.map(item => item.code), codes);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, legacy.diagnostics);
			assert.equal(fresh.accepted, codes.length === 0);
			if (codes.length) assert.deepEqual(warm.emittedModules, []);
		}
	});
});

test('binary operands with invalid record fields preserve Legacy diagnostics without emitting', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const [type, expression] of [
			['Int', '1 + b.bad'], ['Int', 'b.bad - 1'], ['Int', 'b.value / b.bad'],
			['Int', '1 * b.bad + 1'], ['Int', '1 + 2 * b.bad'], ['Int', '1 + (b.bad)'],
			['String', '"s" + b.bad'], ['Bool', '1 == b.bad'], ['Bool', 'b.bad < 1'],
			['Bool', 'true && b.bad'], ['Bool', 'b.bad || false'],
			['Int', 'b.bad + b.other'], ['Bool', 'b.bad == b.other'],
			['Bool', 'b.bad < b.other'], ['Bool', 'b.bad && b.other'],
		]) {
			const project = { ...input, entryPath, sources: [
				{ path: 'src/data.virune', text: 'pub record Box { value: Int }\n' },
				{ path: entryPath, text: '//! 🎲\r\nimport { Box } from "./data.virune"\n'
					+ `pub fn main() -> ${type} {\nlet b = Box { value: 1 }\nreturn ${expression}\n}\n` },
			] };
			const legacy = await compileWithLegacyKernel(project);
			const actual = compileWithProjectCompilerBoundary(module, project);
			assert.equal(actual.accepted, false, expression);
			assert.ok(legacy.diagnostics.length >= 2, expression);
			assert.deepEqual(projectCompilerResultToKernelOutput(actual).diagnostics, legacy.diagnostics, expression);
			assert.deepEqual(actual.emittedModules, []);
		}
	});
});
