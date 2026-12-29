import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

test('project call recovery checks supplied arguments independently of the declared result', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const declaration = 'fn read(flag: Bool, next: Int) -> Bool => flag\n';
		for (const [call, hasArityError] of [
			['read()', true],
			['(read)()', true],
			['(read)(1, Other)', false],
			['read((read)(), Side)', true],
			['read(3, true, 0)', true],
			['read(Other, Side, 0)', true],
			['read(Other, Side)', false],
			['read(1, Other)', false],
			['read(read(Other), Side)', true],
		] as const) {
			const text = '// 😀\r\n' + declaration + 'pub fn main() -> Int => ' + call + '\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.equal(result.accepted, false);
			assert.deepEqual(result.emittedModules, []);
			assert.equal(stable.diagnostics.some(d => d.code === 'L2013'), hasArityError);
			assert.ok(stable.diagnostics.some(d => d.code === 'L2043'));
			assert.deepEqual(projectCompilerResultToKernelOutput(result).diagnostics, stable.diagnostics, call);
			assert.deepEqual(stageKernelOutput(result).diagnostics, stable.diagnostics, call);
		}
	});
});

test('callback calls retain explicit return ranges and independent argument diagnostics', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const call of ['f()', '(f)()', '((f))()', '(f)(true, 1)', 'f(1, Other)', '(f)(1, Other)']) {
			const text = '// 😀\r\nfn run(f: fn(Bool, Int) -> Bool) -> Int {\nreturn ' + call + '\n}\npub fn main() -> Int => 0\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.equal(result.accepted, false);
			assert.deepEqual(result.emittedModules, []);
			assert.deepEqual(projectCompilerResultToKernelOutput(result).diagnostics, stable.diagnostics, call);
		}
	});
});

test('missing callback effects preserve arity, argument and result diagnostics', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const kernel = createSelfhostProjectKernel(module);
		for (const callee of ['cb', '(if true then cb else cb)']) {
			const call = callee + '(false, missing)';
			const codes = ['L2013', 'L2076', 'L2043', 'L1010'];
			for (const [body, expected] of [
				['=> ' + callee + '(false)', ['L2076', 'L2043']],
				['=> ' + callee + '(cb(false))', ['L2076', 'L2076', 'L2043']],
				['=> ' + call, codes],
				['{\n let n: Int = ' + call + '\n return n\n}', codes],
				['{\n let mut n = 1\n n = ' + call + '\n return n\n}', codes],
				['{\n discard ' + call + '\n return 1\n}', codes],
			] as const) {
				for (const newline of ['\n', '\r\n']) {
					const text = ('// 🌱\nfn take(cb: fn(Int) -> Int uses Console) -> Int ' + body
						+ '\npub fn main() -> Int => 42\n').replaceAll('\n', newline);
					const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
					const stable = await compileWithLegacyKernel(request);
					const result = await kernel.compile(request);
					assert.deepEqual(stable.diagnostics.map(item => item.code), expected, text);
					assert.equal(result.accepted, false, text);
					assert.deepEqual(result.diagnostics, stable.diagnostics, text);
					assert.deepEqual(result.emittedModules, []);
				}
			}
		}
	});
});

test('failed callees keep identifier ranges and independent argument errors', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const call of ['f(Other)', '((f))()', '(f)(Other, Side)', '(f)((f)(), Other)', 'absent(Other)', '(absent)(Other)']) {
			const text = '// 😀\r\nfn run(f: Int) -> Int => ' + call + '\npub fn main() -> Int => 0\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.equal(result.accepted, false);
			assert.deepEqual(result.emittedModules, []);
			assert.ok(stable.diagnostics.some(d => d.code === 'L2012'), call);
			assert.deepEqual(projectCompilerResultToKernelOutput(result).diagnostics, stable.diagnostics, call);
		}
	});
});

test('failed calls retain independent operand and branch diagnostics', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const body of [
			'if true then f() else 0',
			'if true then 0 else f()',
			'if true then f() else f()',
			'if true then f(1) else f(2)',
			'f() + f()',
			'f(bad) + f(other)',
			'f(1) + f(2)',
			'f() == f()',
		]) {
			const text = '// 😀\r\nfn f(v: Bool) -> Bool => v\npub fn main() -> Int => ' + body + '\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.equal(result.accepted, false);
			assert.deepEqual(result.emittedModules, []);
			assert.ok(stable.diagnostics.length >= 2, body);
			assert.deepEqual(projectCompilerResultToKernelOutput(result).diagnostics, stable.diagnostics, body);
		}
	});
});

test('operator and branch diagnostics preserve results when an operand fails', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const body of ['missing() + missing()', 'missing() + 1', '1 + missing()', 'missing() != missing()',
			'missing() <= missing()', 'missing() || missing()', 'left() && left()', 'right() < right()',
			'if true then false else missing()', 'if true then missing() else false']) {
			const text = '// 😀\r\nfn left(v: Int) -> Int => v\nfn right(v: Bool) -> Bool => v\npub fn main() -> Int => ' + body + '\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const result = compileWithProjectCompilerBoundary(module, request);
			assert.equal(result.accepted, false);
			assert.deepEqual(result.emittedModules, []);
			assert.ok(stable.diagnostics.length >= 2, body);
			assert.deepEqual(projectCompilerResultToKernelOutput(result).diagnostics, stable.diagnostics, body);
		}
	});
});

test('a rejected binder does not hide the original function during diagnostic recovery', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('rejected-binders', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const mode of ['', ' type']) {
			const header = '// 😀\r\nimport' + mode + ' { item as chosen } from "./A.virune"\n';
			for (const body of ['fn read(chosen: Int) -> Int => chosen', 'fn read() -> Int {\nlet chosen = 1\nreturn chosen\n}',
				'fn read(chosen: Int) -> Int => chosen(Other)']) {
				const request = { ...input, entryPath, sources: [
					{ path: 'src/A.virune', text: 'pub fn item() -> Int => 1\n' },
					{ path: entryPath, text: header + body + '\npub fn main() -> Int => 0\n' },
				] };
				const stable = await compileWithLegacyKernel(request);
				const result = compileWithProjectCompilerBoundary(module, request);
				assert.equal(result.accepted, false);
				assert.deepEqual({ ...session.compile(request), stats: result.stats }, result);
				assert.deepEqual(result.emittedModules, []);
				assert.deepEqual(projectCompilerResultToKernelOutput(result).diagnostics, stable.diagnostics, body);
			}
		}
	});
});

test('misplaced imports recover type declarations at token boundaries', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const mode of ['', 'type ', 'js type ']) {
			for (const clause of ['{ f as Read }', '{ f }', '{ f, g }', '{}', '{\n f as Read\n}', '* as M', 'f']) {
				const text = '// 😀\r\nenum Mode { Read, Off }\r\nimport ' + mode + clause
					+ ' from "./B.virune"\r\npub fn main() -> Int => 1\n';
				const request = { ...input, entryPath, sources: [
					{ path: 'src/B.virune', text: 'pub fn f() -> Int => 1\npub fn g() -> Int => 2\n' },
					{ path: entryPath, text },
				] };
				const stable = await compileWithLegacyKernel(request);
				const raw = compileWithProjectCompilerBoundary(module, request);
				assert.equal(raw.accepted, false);
				assert.deepEqual(raw.emittedModules, []);
				assert.deepEqual(projectCompilerResultToKernelOutput(raw).diagnostics, stable.diagnostics, text);
			}
		}
	});
});

test('failed call recovery uses directional return assignment', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const target of ['Int?', 'Option<Int>', 'Option<Bool>', 'Bool']) {
			const text = 'fn read(n: Int) -> Int => n\npub fn main() -> ' + target + ' => read()\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const raw = compileWithProjectCompilerBoundary(module, request);
			assert.equal(raw.accepted, false);
			assert.deepEqual(raw.emittedModules, []);
			assert.deepEqual(projectCompilerResultToKernelOutput(raw).diagnostics, stable.diagnostics, target);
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

test('callback annotations survive call, forwarding and assignment checks', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const check = async (declaration: string, ...codes: string[]) => {
			const text = declaration + '\npub fn main() -> Int => 42\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			assert.deepEqual(stable.diagnostics.map(item => item.code), codes, declaration);
			assert.equal(candidate.accepted, stable.accepted, declaration);
			assert.deepEqual(candidate.diagnostics, stable.diagnostics, declaration);
			if (codes.length > 0) assert.deepEqual(candidate.emittedModules, []);
		};
		const open = 'fn take(x: fn(Int) -> Int uses *) -> Int ';
		const concrete = 'fn take(x: fn(Int) -> Int uses Console) -> Int ';
		await check(open + '=> x(42)');
		await check(concrete + '=> x(42)', 'L2076');
		await check(concrete + '=> 42');
		await check('fn take(x: fn(Int) -> Int uses File, Console) -> Int => x(42)', 'L2076', 'L2076');
		for (const parameter of ['List<fn(Int) -> Int uses Console>', 'fn(fn(Int) -> Int uses Console) -> Int']) {
			await check('fn take(x: ' + parameter + ') -> Int => 42');
		}
		for (const value of ['x', '[x]']) {
			await check(open + '{\n let mut f = ' + value + '\n f = ' + value + '\n return 42\n}', 'L2113');
		}
		const forward = 'fn consume(f: fn(Int) -> Int uses File, Console) -> Int => 42\n';
		await check(forward + concrete + '=> consume(x)', 'L2076');
		await check(forward + 'fn take(x: fn(Int) -> Int) -> Int => consume(x)');
		await check(forward + open + '=> consume(x)', 'L2043');
		await check('fn take(f: fn(Int) -> Int uses Console, *) -> Int => 42');
		for (const callee of ['f', '(if true then f else f)']) {
			const invoke = (expected: string, supplied: string) =>
				'fn take(f: fn(fn(Int) -> Int' + expected + ') -> Int, cb: fn(Int) -> Int' + supplied + ') -> Int => ' + callee + '(cb)';
			await check(invoke(' uses Console', ''));
			await check(invoke(' uses Console', ' uses Console'), 'L2076');
			await check(invoke('', ' uses Console'), 'L2043', 'L2076');
			await check(invoke(' uses *', ' uses Console'), 'L2113', 'L2076');
			await check('fn take(f: fn(Int, fn(Int) -> Int) -> Int, cb: fn(Int) -> Int uses Timer) -> Int => '
				+ callee + '(false, cb)', 'L2043', 'L2043', 'L2076');
		}
		const nested = (expected: string, supplied: string) =>
			'fn consume(f: fn(fn(Int) -> Int' + expected + ') -> Int) -> Int => 42\n'
			+ 'fn take(f: fn(fn(Int) -> Int' + supplied + ') -> Int) -> Int => consume(f)';
		await check(nested('', ' uses Console'));
		await check(nested(' uses Console', ''), 'L2043');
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
			'enum Container derives Eq { Wrap(fn() -> Int uses *) }',
			'enum Container { Wrap(Int, List<fn() -> Int uses *>) }',
			'enum Container { Wrap(List<fn() -> Int uses *>, List<fn() -> Int uses *>) }',
			'enum Container { Wrap(fn() -> Int uses Console) }',
		]) {
			const text = '//! 🎲\r\n' + declaration + '\npub fn main() -> Int => 42\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			const expected = declaration.includes('derives Eq') ? ['L2061', 'L2113'] : declaration.includes('Unknown') ? ['L2085'] : declaration.includes('uses *') ? ['L2113'] : [];
			assert.equal(stable.accepted, expected.length === 0, declaration);
			assert.equal(candidate.accepted, stable.accepted, declaration);
			assert.deepEqual(candidate.diagnostics, stable.diagnostics, declaration);
			if (!stable.accepted) {
				assert.deepEqual(candidate.diagnostics.map(item => item.code), expected);
				assert.deepEqual(candidate.emittedModules, []);
			}
		}
		for (const parameter of ['List<fn(Int) -> Int uses *>', 'fn(fn(Int) -> Int uses *) -> Int', 'Box']) {
			const local = parameter === 'Box' ? 'enum Tag { A(fn(Int) -> Int uses *), B }\nrecord Box { value: Tag }\n' : '';
			const text = local + 'fn take(x: ' + parameter + ') -> Int => 42\npub fn main() -> Int => 42\n';
			const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
			const stable = await compileWithLegacyKernel(request);
			const result = await kernel.compile(request);
			assert.equal(stable.accepted, false);
			assert.deepEqual(result.diagnostics, stable.diagnostics, parameter);
			assert.deepEqual(result.emittedModules, []);
		}
		// Renamed records from different providers have distinct escape properties.
		const imports = 'import { Box as Left } from "./a.virune"\nimport { Box as Right } from "./b.virune"\n';
		for (const parameter of ['Right', 'Left', 'List<Left>', 'Option<Right>']) {
			const request = { ...input, entryPath, sources: [
				{ path: 'src/a.virune', text: 'pub enum Tag { A(fn(Int) -> Int uses *), B }\npub record Box { value: Tag }\n' },
				{ path: 'src/b.virune', text: 'pub record Box { value: Int }\n' },
				{ path: entryPath, text: imports + 'fn take(x: ' + parameter + ') -> Int => 42\npub fn main() -> Int => 42\n' },
			] };
			const stable = await compileWithLegacyKernel(request);
			const result = await kernel.compile(request);
			const consumer = stable.diagnostics.filter(d => d.sourcePath === entryPath);
			assert.equal(consumer.length, parameter.includes('Left') ? 1 : 0);
			assert.deepEqual(result.diagnostics.filter(d => d.sourcePath === entryPath), consumer);
			assert.deepEqual(result.diagnostics.map(d => d.code), parameter.includes('Left') ? ['L2113', 'L2113'] : ['L2113']);
			assert.deepEqual(result.emittedModules, []);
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

test('record field diagnostics preserve constructor suffixes and UTF-16 positions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('record-suffix', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3, { reuseUnchangedResult: false, reuseModuleBodies: true },
		);
		for (const [declaration, name] of [
			['record Token { value: Int }', 'Token'],
			['record Box<T> { value: T }', 'Box<Int>'],
		] as const) {
			for (const fields of ['{}', '  { }', '{ extra: "🌱" }', '{ value: 1, value: 2 }', '{ value: 42 }']) {
				const text = '// 🎲\r\n' + declaration + '\nfn make() -> ' + name + ' => ' + name + ' ' + fields
					+ '\npub fn main() -> Int => 42\n';
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(request);
				const cold = compileWithProjectCompilerBoundary(module, request);
				assert.equal(stable.accepted, fields === '{ value: 42 }');
				assert.equal(cold.accepted, stable.accepted);
				assert.deepEqual(cold.diagnostics.map(d => [d.code, d.message, d.sourcePath, d.span]),
					stable.diagnostics.map(d => [d.code, d.message, d.sourcePath, d.span]), text);
			}
			for (const [fields, parameter, codes] of [
				['{}', 'String', ['L2043', 'L2027']],
				['{ value: 42 }', 'String', ['L2043']],
				['{ value: 42 }', name, []],
				['  {}', 'String', ['L2043', 'L2027']],
			] as const) {
				const text = '// 🎲\r\n' + declaration + '\nfn take(x: ' + parameter + ') -> Int => 42\n'
					+ 'pub fn main() -> Int => take(' + name + ' ' + fields + ')\n';
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(request);
				const cold = compileWithProjectCompilerBoundary(module, request);
				assert.deepEqual(stable.diagnostics.map(d => d.code), codes);
				assert.equal(cold.accepted, stable.accepted);
				assert.deepEqual(cold.diagnostics.map(d => [d.code, d.message, d.sourcePath, d.span]),
					stable.diagnostics.map(d => [d.code, d.message, d.sourcePath, d.span]), text);
				assert.deepEqual({ ...session.compile(request), stats: cold.stats }, cold);
				if (codes.length) assert.deepEqual(cold.emittedModules, []);
			}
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

test('expression body mismatches use the annotated declaration span', async () => {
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
		assert.doesNotMatch(code, /(?:\/\/ record Box|#Box)/u);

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

test('ordinary imports erase repeated public aliases without erasing value bindings', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), api.parseFrontendContract, () => undefined),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const kernel = createSelfhostProjectKernel(module);
		const alias = 'pub type Count = Int';
		const same = 'import { Count as C, Count as C, get } from "./a.virune"\n';
		const separate = 'import { Count as C } from "./a.virune"\nimport { Count as C, get } from "././a.virune"\n';
		for (const [declaration, imports, accepted] of [
			[alias, same, true],
			['pub fn Count() -> Int => 1', same, false],
			[alias, same, true],
			[alias, separate, true],
			[alias, 'import { Count as get, get } from "./a.virune"\n', false],
			[alias, separate, true],
		] as const) {
			const request = {
				...input, entryPath, sources: [
					{ path: 'src/a.virune', text: declaration + '\npub fn get() -> Int => 42\n' },
					{ path: entryPath, text: '//! 🌲\r\n' + imports + 'pub fn main() -> Int => get()\n' },
				],
			};
			const stable = await compileWithLegacyKernel(request);
			const { stats: _cold, ...cold } = await kernel.compile(request);
			const { stats: _warm, ...warm } = projectCompilerResultToKernelOutput(session.compile(request));
			assert.deepEqual(warm, cold);
			assert.equal(stable.accepted, accepted);
			assert.equal(cold.accepted, accepted, JSON.stringify(cold.diagnostics));
			if (accepted) {
				const run = await executeKernelOutputWithNode(request, { ...cold, stats: _cold });
				assert.equal(run.returnValue, 42);
				assert.deepEqual(run, await executeKernelOutputWithNode(request, stable));
			} else assert.deepEqual(cold.emittedModules, []);
		}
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
		assert.deepEqual(legacy.diagnostics.map(item => item.code), ['L1003', 'L2081']);
		assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.sourcePath, item.span]),
			legacy.diagnostics.map(item => [item.code, item.message, item.sourcePath, item.span]));
		for (const type of ['List<Int>', 'Int?', 'List<Int, String>']) {
			const changed = request('// 😀\r\n' + duplicate.replace('value: Int\n}', 'value: ' + type + '\n}'));
			const stable = await compileWithLegacyKernel(changed);
			const actual = await kernel.compile(changed);
			assert.deepEqual(actual.diagnostics.map(item => [item.code, item.message, item.sourcePath, item.span]),
				stable.diagnostics.map(item => [item.code, item.message, item.sourcePath, item.span]));
		}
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
		assert.deepEqual(preview.dependencies.map(edge => edge.typeOnly).sort(), [false, true]);
		assert.equal(preview.accepted, stable.accepted);
		assert.deepEqual(preview.diagnostics, []);
		const run = await executeKernelOutputWithNode(project, projectCompilerResultToKernelOutput(preview));
		assert.deepEqual(run, await executeKernelOutputWithNode(project, stable));
		assert.equal(run.returnValue, 42);

		// The value import must not grant access to a private type.
		const hidden = { ...project, sources: project.sources.map(source => ({
			...source, text: source.text.replace('pub record Pair', 'record Pair'),
		})) };
		const rejected = compileWithProjectCompilerBoundary(module, hidden);
		const legacy = await compileWithLegacyKernel(hidden);
		assert.equal(legacy.accepted, false);
		assert.equal(rejected.accepted, false);
		assert.deepEqual(rejected.dependencies, legacy.dependencies);
		assert.deepEqual(rejected.diagnostics.map(d => d.code), ['L4004']);
		assert.deepEqual(rejected.emittedModules, []);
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

test('repeated type imports are idempotent only for the same declaration and spelling', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const text of ['pub record Item { x: Int }\n', 'pub enum Item { A, B }\n', 'pub type Item = Int\n']) {
			for (const [bindings, provider, accepted] of [
				['Item as M, Item as M', '', true],
				['Item as M', 'a', true],
				['Item as M', 'b', false],
				['Item as M, Item as N, Item as M', '', false],
			] as const) {
				const request = {
					...input, entryPath, sources: [
						{ path: 'src/a.virune', text }, { path: 'src/b.virune', text },
						{ path: entryPath, text: `import type { ${bindings} } from "./a.virune"\n`
							+ (provider ? `import type { Item as M } from "./${provider}.virune"\n` : '')
							+ 'pub fn main() -> Int => 42\n' },
					],
				};
				const stable = await compileWithLegacyKernel(request);
				const fresh = await kernel.compile(request);
				assert.equal(stable.accepted, accepted, JSON.stringify(request.sources));
				assert.equal(fresh.accepted, stable.accepted);
				assert.deepEqual(fresh.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
			}
		}
	});
});

test('fieldless record aliases share identity only within their declaring module', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const text = 'pub record Model {}\n';
		for (const owner of ['A', 'B']) {
			const request = {
				...input, entryPath, sources: [
					{ path: 'src/A.virune', text }, { path: 'src/B.virune', text },
					{ path: entryPath, text: 'import type { Model as L } from "./A.virune"\n'
						+ `import type { Model as R } from "./${owner}.virune"\n`
						+ 'fn read(v: L) -> R => v\npub fn main() -> Int => 42\n' },
				],
			};
			const stable = await compileWithLegacyKernel(request);
			const fresh = await kernel.compile(request);
			assert.equal(stable.accepted, owner === 'A');
			assert.equal(fresh.accepted, stable.accepted);
			assert.deepEqual(fresh.diagnostics.map(d => d.code), stable.diagnostics.map(d => d.code));
		}
	});
});

test('missing type imports leave lexical value resolution and invocation diagnostics intact', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('missing-type-value-use', api.parseFrontendContract, () => undefined),
			api.compileProjectCheckedV3, { reuseModuleBodies: true },
		);
		for (const [provider, body, codes, mode = 'import type'] of [
			['fn item() -> Int => 1', 'fn f() -> Int => Chosen()', ['L4004', 'L1010', 'L2012']],
			['pub fn moved() -> Int => 1', 'fn f() -> Int => Chosen', ['L4004', 'L1010']],
			['pub fn moved() -> Int => 1', 'fn f(Chosen: Int) -> Int => Chosen', ['L4004']],
			['pub fn moved() -> Int => 1', 'fn f(Chosen: Int) -> Int => Chosen()', ['L4004', 'L2012']],
			['pub fn moved() -> Int => 1', 'fn Chosen() -> Int => 7\nfn f() -> Int => Chosen()', ['L4004']],
			['pub fn item() -> Int => 1', 'fn f() -> Int => Chosen()', ['L1012']],
			['pub fn item() -> Int => 1', 'fn f() -> Int => 7', []],
			['fn item() -> Int => 1', 'fn f() -> Int => Chosen()', ['L4004', 'L1010', 'L2012']],
			['fn item() -> Int => 1', 'fn f() -> Int => Chosen()', ['L4004', 'L1010', 'L2012'], 'import'],
			['pub fn moved() -> Int => 1', 'fn f(Chosen: Int) -> Int => Chosen', ['L4004'], 'import'],
			['pub fn moved() -> Int => 1', 'fn f(Chosen: Int) -> Int => Chosen()', ['L4004', 'L2012'], 'import'],
			['pub fn item() -> Int => 1', 'fn f() -> Int => Chosen()', [], 'import'],
			['fn item() -> Int => 1', 'fn f() -> Int => Chosen()', ['L4004', 'L1010', 'L2012'], 'import'],
		] as const) {
			const request = { ...input, entryPath, sources: [
				{ path: 'src/A.virune', text: provider + '\n' },
				{ path: entryPath, text: '// 😀\r\n' + mode + ' { item as Chosen } from "./A.virune"\n' + body + '\npub fn main() -> Int => 42\n' },
			] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), codes, body);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			const incremental = session.compile(request);
			assert.deepEqual({ ...incremental, stats: fresh.stats }, fresh);
			assert.equal(fresh.accepted, stable.accepted);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics, body);
			assert.deepEqual(stageKernelOutput(fresh).diagnostics, stable.diagnostics, body);
			if (!fresh.accepted) assert.deepEqual(fresh.emittedModules, []);
		}
	});
});

test('denied type-only function uses retain the provider signature for diagnostics only', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('denied-signature', api.parseFrontendContract, () => undefined),
			api.compileProjectCheckedV3, { reuseModuleBodies: true, reuseUnchangedResult: false },
		);
		const entryPath = 'src/main.virune';
		for (const [provider, body, expected] of [
			['pub fn item() -> Int => 1', 'Chosen(1)', ['L1012', 'L2013']],
			['pub fn item(a: Int) -> Int => a', 'Chosen(1)', ['L1012']],
			['internal fn item() -> Int => 1', 'Chosen(1)', ['L1012', 'L2013']],
			['pub fn item() -> Int => 1', 'Chosen(Other)', ['L1012', 'L2013', 'L1010']],
			['pub fn item(n: Bool) -> Bool => n', 'Chosen(3, 4)', ['L1012', 'L2013', 'L2043', 'L2043']],
			['pub fn item(n: Bool) -> Bool => n', 'Chosen(Other)', ['L1012', 'L2043', 'L1010']],
			['fn item() -> Int => 1', 'Chosen(1)', ['L4004', 'L1010', 'L2012']],
			['pub fn item() -> Int => 1', 'Chosen', ['L1012', 'L2043']],
			['pub fn item() -> Int => 1', '42', []],
			['pub fn item() -> Int => 1', 'Chosen(1)', ['L1012', 'L2013']],
		] as const) {
			const request = { ...input, entryPath, sources: [
				{ path: 'src/A.virune', text: provider + '\n' },
				{ path: entryPath, text: '// 😀\r\nimport type { item as Chosen } from "./A.virune"\r\nfn f() -> Int => ' + body + '\npub fn main() -> Int => 42\n' },
			] };
			const stable = await compileWithLegacyKernel(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code).sort(), [...expected].sort());
			const fresh = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual({ ...session.compile(request), stats: fresh.stats }, fresh);
			assert.equal(fresh.accepted, stable.accepted);
			assert.deepEqual(fresh.dependencies, stable.dependencies);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, stable.diagnostics);
			if (!fresh.accepted) assert.deepEqual(fresh.emittedModules, []);
		}
	});
});

test('type-only imports validate declarations independently of lowered record fields', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), api.parseFrontendContract, () => undefined),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const kernel = createSelfhostProjectKernel(module);
		for (const [declaration, body, accepted] of [
			['pub record Model { x: Int }', '', true],
			['pub record Model {}', 'fn make() -> Model => Model {}', true],
			['pub record Model {}', 'fn make() -> Model => Model { x: 1 }', false],
			['pub record Model {}', 'fn read(v: Model<Int>) -> Int => 1', false],
			['pub record Model<T> { x: T }', 'fn read(v: Model<Int>) -> Int => 1', true],
			['pub record Model<T> { x: T }', 'fn read(v: Model<Int, Bool>) -> Int => 1', false],
			['pub record Model<T> { x: T }', 'fn make() -> Model => Model { x: 1 }', false],
			['record Model {}', '', false],
			['pub record Other {}', '', false],
			['pub record Model { x: Int }', '', true],
		] as const) {
			const request = {
				...input, entryPath, sources: [
					{ path: 'src/A.virune', text: 'pub type Key = Int\n' + declaration + '\n' },
					{ path: entryPath, text: '//! 🌲\r\nimport type { Key, Model } from "./A.virune"\r\n'
						+ body + '\npub fn main() -> Int => 42\n' },
				],
			};
			const stable = await compileWithLegacyKernel(request);
			const { stats: _fresh, ...fresh } = await kernel.compile(request);
			const { stats: _warm, ...warm } = projectCompilerResultToKernelOutput(session.compile(request));
			assert.deepEqual(warm, fresh);
			assert.equal(stable.accepted, accepted, declaration + body);
			assert.equal(fresh.accepted, accepted, declaration + body);
			if (!accepted) assert.deepEqual(fresh.emittedModules, []);
		}
	});
});

test('conditional branches join before checking the field alias or return type', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const model = 'import type { Item as Field } from "./A.virune"\nrecord Box { value: Field }\n';
		for (const [body, codes] of [
			['fn take(x: String) -> Int => 1\nfn f() -> Int => take(if true then Box { value: true } else Box { value: false })', ['L2043']],
			['record Other { value: Bool }\nfn take(x: String) -> Int => 1\nfn f() -> Int => take(if true then Box { value: true } else Other { value: false })', ['L2042']],
			['record G<T> { item: T }\nfn take(x: String) -> Int => 1\nfn f() -> Int => take(if true then G { item: 42 } else G<Int> { item: 0 })', ['L2043']],
			['record G<T> { item: T }\nfn take(x: String) -> Int => 1\nfn f() -> Int => take(if true then G { item: true } else G { item: 0 })', ['L2042']],
			['record Pair<A, B> { right: B, left: A }\nfn take(x: String) -> Int => 1\nfn f() -> Int => take(if true then Pair { right: true, left: 1 } else Pair { left: 2, right: false })', ['L2043']],
			['record G<T> { item: T }\nfn take(x: G<Int>) -> Int => 1\nfn f() -> Int => take(if true then G { item: 42 } else G<Int> { item: 0 })', []],
			['fn make() -> Box => Box { value: if true then 1 else 2 }', ['L2043']],
			['fn make() -> Box => Box { value: if true then true else 2 }', ['L2042']],
			['fn read() -> Int => if true then false else true', ['L2043']],
			['fn read() -> Int? => if true then 42 else Some(true)', ['L2042']],
			['fn read() -> Int {\n return if true then Some(1) else Some(2)\n}', ['L2043', 'L2043']],
			['fn read() -> Int? => if true then 42 else None', []],
			['fn read() -> List<Int> => if true then [] else [42]', []],
			['fn read() -> Result<Int, String> => if true then Ok(1) else Err("bad")', []],
		] as const) {
			const request = {
				...input, entryPath, sources: [
					{ path: 'src/A.virune', text: 'pub type Item = Bool\n' },
					{ path: entryPath, text: model + body + '\npub fn main() -> Int => 42\n' },
				],
			};
			const stable = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), codes, body);
			assert.equal(candidate.accepted, stable.accepted, body);
			assert.deepEqual(candidate.diagnostics.map(d => ({ notes: [], ...d })),
				stable.diagnostics.map(d => ({ notes: [], ...d })), body);
		}
	});
});

test('record assignments retain scalar alias spelling only for the field mismatch', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [provider, consumer, name] of [
			['pub type Item = Int\n', 'import type { Item as Field } from "./A.virune"\nrecord Box { value: Field }\n', 'Field'],
			['pub type Item = Int\npub record Box { value: Item }\n', 'import { Box } from "./A.virune"\n', 'Item'],
		] as const) {
			for (const [expression, messages] of [
				['true', [`Bool cannot be used as ${name}`]],
				['bad(1)', ['Int cannot be used as Bool']],
				['42', []],
			] as const) {
				const request = {
					...input, entryPath, sources: [
						{ path: 'src/A.virune', text: provider },
						{ path: entryPath, text: consumer + 'fn bad(value: Bool) -> Int => 1\n'
							+ `fn make() -> Box => Box { value: ${expression} }\npub fn main() -> Int => 42\n` },
					],
				};
				const stable = await compileWithLegacyKernel(request);
				const candidate = await kernel.compile(request);
				assert.deepEqual(stable.diagnostics.map(d => d.message), messages);
				assert.equal(candidate.accepted, stable.accepted);
				assert.deepEqual(candidate.diagnostics.map(d => ({ notes: [], ...d })),
					stable.diagnostics.map(d => ({ notes: [], ...d })));
			}
		}
	});
});

test('duplicate imported types point to the original signature across aliases and line endings', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const declaration of [
			'record Item { a:Int, b:Int }', 'record Item {}', 'record Item<T> { a:T }',
			'record Item derives Eq { a:Int }', 'enum Item { A(Int), B }',
			'enum Item { A\n B }', 'type Item = Int',
		]) {
			const request = {
				...input, entryPath, sources: [
					{ path: 'src/A.virune', text: '//! 🎲\r\npub ' + declaration + '\n' },
					{ path: entryPath, text: 'import type { Item as Int } from "./A.virune"\npub fn main() -> Int => 42\n' },
				],
			};
			const stable = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), ['L1001']);
			assert.deepEqual(candidate.diagnostics.map(d => ({ notes: [], ...d })),
				stable.diagnostics.map(d => ({ notes: [], ...d })), declaration);
		}
	});
});

test('duplicate value imports identify the second resolved function declaration', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const owner of ['a', 'b']) {
			const request = {
				...input, entryPath, sources: [
					{ path: 'src/a.virune', text: 'pub fn read() -> Int => 1\n' },
					{ path: 'src/b.virune', text: '// 🐦\r\npub fn read() -> Int => 2\n' },
					{ path: entryPath, text: 'import { read as load } from "./a.virune"\n'
						+ `import { read as load } from "./${owner}.virune"\n`
						+ 'pub fn main() -> Int => 42\n' },
				],
			};
			const stable = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			assert.equal(stable.accepted, false);
			assert.equal(candidate.accepted, false);
			assert.deepEqual(candidate.emittedModules, []);
			assert.deepEqual(stable.diagnostics.map(d => d.code), ['L1005']);
			assert.equal(stable.diagnostics[0]?.sourcePath, `src/${owner}.virune`);
			assert.deepEqual(candidate.diagnostics.map(d => ({ notes: [], ...d })),
				stable.diagnostics.map(d => ({ notes: [], ...d })));
		}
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
			[project(original + 'import { read } from "./a.virune"\n' + main), 'L1005', 'L1005'],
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
			for (const type of ['Item', 'Item?', 'List<Item>']) {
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

test('function signatures resolve explicit arguments against local nominal declarations', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const declaration of ['enum Tag { A, B }', 'record Tag { value: Int }']) {
			for (const signature of ['fn read(x: Tag<Int>) -> Int => 42', 'fn read(x: List<Tag<Int>>) -> Int => 42']) {
				const project = { ...input, entryPath, sources: [
					{ path: entryPath, text: declaration + '\n' + signature + '\npub fn main() -> Int => 42\n' },
				] };
				const legacy = await compileWithLegacyKernel(project);
				const preview = compileWithProjectCompilerBoundary(module, project);
				assert.equal(legacy.accepted, false);
				assert.equal(preview.accepted, false);
				assert.deepEqual(legacy.diagnostics.map(item => item.code), ['L2041']);
				assert.deepEqual(preview.diagnostics.map(item => [item.code, item.message, item.span]),
					legacy.diagnostics.map(item => [item.code, item.message, item.span]));
				assert.deepEqual(preview.emittedModules, []);
			}
		}
	});
});

test('imported record fields retain Unit in nested argument positions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const entryPath = 'src/main.virune';
		for (const field of ['List<Unit>', 'Result<Unit, String>', 'Result<String, Unit>', 'List<Result<Unit, String>>']) {
			const project = { ...input, entryPath, sources: [
				{ path: 'src/model.virune', text: `pub record Box { value: ${field} }\n` },
				{ path: entryPath, text: [
					'import { Box } from "./model.virune"',
					'internal fn check(box: Box) -> Bool => consume(box.value)',
					`fn consume(value: ${field}) -> Bool => true`,
					'pub fn main() -> Int => 42',
					'',
				].join('\n') },
			] };
			const legacy = await compileWithLegacyKernel(project);
			const preview = compileWithProjectCompilerBoundary(module, project);
			assert.equal(legacy.accepted, true, field);
			assert.equal(preview.accepted, true, field);
			assert.deepEqual(preview.diagnostics, legacy.diagnostics, field);
		}
	});
});

test('project diagnostics keep empty List inference separate from assignment and return errors', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('empty-list-errors', exports.parseFrontendContract, () => {}),
			exports.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const call = (type: string, value: string) =>
			`fn consume(a: ${type}) -> Int => 42\npub fn main() -> Int => consume(${value})\n`;
		for (const [text, codes] of [
			[call('List<Int>', '[]'), []],
			[call('Int', '[]'), ['L2030', 'L2043']],
			[call('Int', '[[]]'), ['L2043', 'L2030']],
			[call('Int', '[[], []]'), ['L2043', 'L2030', 'L2030']],
			[call('Int', '[[], [1]]'), ['L2042', 'L2043', 'L2030']],
			[call('Int', '[[1], []]'), ['L2042', 'L2043', 'L2030']],
			[call('Int', '[[[]]]'), ['L2043', 'L2030']],
			[call('List<List<Int>>', '[[]]'), ['L2043', 'L2030']],
			['pub fn main() -> Int => []\n', ['L2043', 'L2030']],
			['pub fn main() -> Int {\n let xs = []\n return 42\n}\n', ['L2030']],
			['pub fn main() -> Int {\n let xs: Int = []\n return 42\n}\n', ['L2030', 'L2043']],
			['//! 🎯\r\n' + call('Int', '[]'), ['L2030', 'L2043']],
			[call('List<Int>', '[]'), []],
		] as const) {
			const request: ProjectInput = { ...input, entryPath: 'src/main.virune', sources: [{ path: 'src/main.virune', text }] };
			const legacy = await compileWithLegacyKernel(request);
			const fresh = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual(legacy.diagnostics.map(item => item.code), codes, text);
			assert.equal(fresh.accepted, legacy.accepted, text);
			assert.deepEqual(fresh.diagnostics.map(item => [item.code, item.message, item.span]),
				legacy.diagnostics.map(item => [item.code, item.message, item.span]), text);
			assert.deepEqual({ ...session.compile(request), stats: fresh.stats }, fresh);
		}
	});
});

test('a rejected record edit reports checks completed before import validation stopped', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const open = () => createCheckedProjectSession(
			createFrontendParseSession('partial-record-check', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const request = (field: string) => ({
			...input, entryPath: 'src/main.virune',
			sources: [
				{ path: 'src/base.virune', text: 'pub fn base() -> Int => 1\n' },
				{ path: 'src/data.virune', text: 'pub record Box { ' + field + ': Int }\n' },
				{ path: 'src/main.virune', text: 'import { Box } from "./data.virune"\nimport { base } from "./base.virune"\n'
					+ 'pub fn main() -> Int {\n let box = Box { value: 42 }\n return base()\n}\n' },
			],
		});
		const session = open();
		const valid = request('value');
		const original = session.compile(valid);
		assert.equal(original.accepted, true);
		const renamed = request('renamed');
		const rejected = session.compile(renamed);
		const fresh = open().compile(renamed);
		assert.deepEqual({ ...rejected, stats: fresh.stats }, fresh);
		assert.equal(rejected.accepted, false);
		assert.deepEqual(rejected.emittedModules, []);
		assert.deepEqual(projectCompilerResultToKernelOutput(rejected).diagnostics, (await compileWithLegacyKernel(renamed)).diagnostics);
		assert.equal(rejected.stats.reusedCheckedModules, 1);
		assert.equal(rejected.stats.checkedModules + 1, fresh.stats.checkedModules);
		assert.equal(fresh.stats.reusedCheckedModules, 0);
		assert.deepEqual({ ...session.compile(valid), stats: original.stats }, original);
	});
});

test('inferred layouts bind imported fields in the declaration scope before substitution', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('generic-template-scope', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const [binding, name, local] of [
			['Remote', 'Remote', ''],
			['Remote as R', 'R', 'record Remote { value: Int }\n'],
		] as const) {
			const value = name + ' { value: 1 }';
			for (const [field, literal, read, valid] of [
				[name, value, 'x.fixed.value + x.item', true],
				[name, local ? 'Remote { value: 1 }' : 'false', 'x.item', false],
				['List<' + name + '>', '[' + value + ']', 'x.item + 1', true],
				[name + '?', 'false', 'x.item', false],
				[name, value, 'x.fixed', false],
				[name, value, 'x.fixed.value + x.item', true],
			] as const) {
				for (const reverse of [false, true]) {
					const fields = ['item: 41', 'fixed: ' + literal];
					const text = ('// 🌱\nimport { ' + binding + ' } from "./helper.virune"\n'
						+ local + 'record G<T> { item: T, fixed: ' + field + ' }\npub fn main() -> Int {\n let x = G { '
						+ (reverse ? fields.reverse() : fields).join(', ') + ' }\n return ' + read + '\n}\n')
						.replaceAll('\n', reverse ? '\r\n' : '\n');
					const request = { ...input, entryPath, sources: [
						{ path: entryPath, text },
						{ path: 'src/helper.virune', text: 'pub record Remote { value: Int }\n' },
					] };
					const stable = await compileWithLegacyKernel(request);
					const fresh = compileWithProjectCompilerBoundary(module, request);
					const output = projectCompilerResultToKernelOutput(fresh);
					assert.equal(stable.accepted, valid, text);
					assert.equal(output.accepted, valid, text);
					assert.deepEqual(output.diagnostics, stable.diagnostics, text);
					assert.deepEqual({ ...session.compile(request), stats: fresh.stats }, fresh, text);
					if (valid) {
						for (const product of [stable, output]) {
							assert.equal((await executeKernelOutputWithNode(request, product)).returnValue, 42, text);
						}
					} else {
						assert.deepEqual(output.emittedModules, []);
					}
				}
			}
		}
	});
});

test('generic callback fields infer through parameters and results and recheck their provider', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('callback-records', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		const signature = 'fn(T) -> T';
		const identity = '(x: Int) -> Int => x';
		for (const constructor of ['G', 'G<Int>']) {
			const inferred = constructor === 'G';
			for (const [field, implementation, use, codes] of [
				[signature, identity, 'g.cb(42)', []],
				[signature, '(x: Int) -> Bool => true', 'g.cb(42)', ['L2043']],
				[signature, '(x: Bool) -> Bool => x', 'g.cb(42)', inferred ? ['L2043', 'L2043', 'L2043'] : ['L2043']],
				[signature, identity, 'g.cb(42)', []],
				[signature, identity, 'g.cb(true)', ['L2043']],
				[signature, identity, 'g.cb()', ['L2013']],
				[signature, identity, 'g.cb(unknown)', ['L1010']],
				[signature, identity, 'g.missing(unknown)', ['L2012', 'L2014', 'L1010']],
				['fn(Count) -> T', identity, 'g.cb(42)', []],
				['fn(fn(T) -> T) -> Int', '(f: fn(Int) -> Int) -> Int => f(42)', 'g.cb(id)', []],
				['fn() -> fn(T) -> T', '() -> fn(Int) -> Int => id', 'g.cb()(42)', []],
				['fn() -> T', '() -> Int => 42', 'g.cb()', []],
				['fn(T) -> Int', identity, 'g.cb(42)', []],
				[signature, '(x: Int, y: Int) -> Int => x', '42', inferred ? ['L2045', 'L2043'] : ['L2043']],
				[signature, identity, '(g.cb)(42)', []],
				[signature, identity, 'g.cb(42)', []],
			] as const) {
				const text = [
					'// 🌱',
					'import { action } from "./helper.virune"',
					'type Count = Int',
					'record G<T> { cb: ' + field + ' }',
					'fn id(x: Int) -> Int => x',
					'pub fn main() -> Int {',
					' let g = ' + constructor + ' { cb: action }',
					' return ' + use,
					'}',
					'',
				].join('\r\n');
				const helper = 'fn id(x: Int) -> Int => x\npub fn action' + implementation + '\n';
				const project = { ...input, entryPath, sources: [
					{ path: entryPath, text },
					{ path: 'src/helper.virune', text: helper },
				] };
				const legacy = await compileWithLegacyKernel(project);
				const fresh = compileWithProjectCompilerBoundary(module, project);
				const warm = session.compile(project);
				const output = projectCompilerResultToKernelOutput(warm);
				const example = text + helper;
				assert.deepEqual(legacy.diagnostics.map(issue => issue.code), codes, example);
				assert.equal(legacy.accepted, codes.length === 0, example);
				assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, example);
				assert.equal(output.accepted, legacy.accepted, example);
				assert.deepEqual(output.diagnostics, legacy.diagnostics, example);
				if (output.accepted) {
					const stable = await executeKernelOutputWithNode(project, legacy);
					assert.equal(stable.returnValue, 42, example);
					assert.deepEqual(await executeKernelOutputWithNode(project, output), stable, example);
				} else {
					assert.deepEqual(output.emittedModules, [], example);
				}
			}
		}
	});
});


test('generic field assignment follows scalar aliases without erasing invariant arguments', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const api = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('generic-field-alias', api.parseFrontendContract, () => {}),
			api.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const [binding, name] of [['Count', 'Count'], ['Count as Amount', 'Amount']] as const) {
			for (const [field, literal, target, valid] of [
				[name, '1', 'Int', true],
				[name, '1', 'Bool', false],
				[name, '1', 'String', false],
				[name, '1', 'Int', true],
				[name + '?', '1', 'Int', true],
				[name + '?', 'Some(1)', 'Int', false],
				[name + '?', 'None', 'Int', true],
				['List<' + name + '>', '[1]', 'Int', false],
				['List<' + name + '>', '[]', 'Int', true],
				[name, '1', 'Int', true],
			] as const) {
				const text = [
					'// 🌱',
					`import { ${binding} } from "./helper.virune"`,
					`record G<T> { item: T, fixed: ${field} }`,
					'pub fn main() -> Int {',
					` let x = G { fixed: ${literal}, item: 42 }`,
					' return x.item',
					'}',
					'',
				].join('\r\n');
				const request = { ...input, entryPath, sources: [
					{ path: entryPath, text },
					{ path: 'src/helper.virune', text: `pub type Count = ${target}\n` },
				] };
				const stable = await compileWithLegacyKernel(request);
				const fresh = compileWithProjectCompilerBoundary(module, request);
				const warm = session.compile(request);
				const output = projectCompilerResultToKernelOutput(warm);
				assert.equal(stable.accepted, valid, text);
				assert.equal(output.accepted, valid, text);
				assert.deepEqual(output.diagnostics, stable.diagnostics, text);
				assert.deepEqual({ ...warm, stats: fresh.stats }, fresh, text);
				if (!valid) assert.deepEqual(output.emittedModules, []);
				if (target !== 'Int') {
					assert.equal(warm.stats.reusedParsedModules, 1);
					assert.equal(warm.stats.reusedCheckedModules, 0);
				}
				if (valid && field === name) {
					assert.equal((await executeKernelOutputWithNode(request, output)).returnValue, 42);
				}
			}
		}
	});
});

test('record inference checks each entry in order and retains its type after a failed assignment', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [field, literal, annotated, first, valid] of [
			['Count?', '1', false, true, false],
			['Count?', '1', false, false, true],
			['Count?', '1', true, true, true],
			['Count?', 'Some(true)', false, true, false],
			['Result<Count, String>', 'Ok(1)', false, true, true],
			['Result<Count, String>', 'Ok(true)', true, true, false],
			['List<Count>', '[]', false, true, false],
			['List<Count>', '[]', true, true, true],
		] as const) {
			const entries = ['item: 42', 'fixed: ' + literal];
			const text = [
				'import { Count } from "./types.virune"',
				`record G<Count> { item: Count, fixed: ${field} }`,
				'pub fn main() -> Int {',
				` let x${annotated ? ': G<Int>' : ''} = G { ${(first ? entries.reverse() : entries).join(', ')} }`,
				' return x.item',
				'}',
				'',
			].join('\n');
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text },
				{ path: 'src/types.virune', text: 'pub type Count = Bool\n' },
			] };
			const stable = await compileWithLegacyKernel(request);
			const candidate = await kernel.compile(request);
			assert.equal(stable.accepted, valid, text);
			assert.equal(candidate.accepted, valid, text);
			assert.deepEqual(candidate.diagnostics, stable.diagnostics, text);
			if (!valid) assert.deepEqual(candidate.emittedModules, []);
		}
	});
});

test('inferred record applications validate the whole layout and preserve runtime keys', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		for (const [fields, values, valid] of [
			['item: T, flag: Bool', 'item: 42, flag: 7', false],
			['item: T, flag: Bool', 'flag: 7, item: 42', false],
			['item: T, other: T', 'item: 42, other: false', false],
			['item: T, other: List<T>', 'item: 42, other: [true]', false],
			['item: T, other: List<T>', 'item: 42, other: []', true],
			['item: T, other: T?', 'item: 42, other: None', true],
			['default: T', 'default: 42', true],
		] as const) {
			for (const constructor of ['G', 'G<Int>']) {
				const field = fields.startsWith('default') ? 'default' : 'item';
				const text = '// 🌱\r\nrecord G<T> { ' + fields + ' }\n'
					+ 'pub fn main() -> Int {\n let x = ' + constructor + ' { ' + values + ' }\n return x.' + field + '\n}\n';
				const request = { ...input, entryPath, sources: [{ path: entryPath, text }] };
				const stable = await compileWithLegacyKernel(request);
				const result = await kernel.compile(request);
				assert.deepEqual(stable.diagnostics.map(d => d.code), valid ? [] : ['L2043'], text);
				assert.equal(result.accepted, valid, text);
				assert.deepEqual(result.diagnostics, stable.diagnostics, text);
				if (valid) {
					for (const output of [stable, result]) {
						assert.equal((await executeKernelOutputWithNode(request, output)).returnValue, 42, text);
					}
				} else {
					assert.deepEqual(result.emittedModules, []);
				}
			}
		}
	});
});

test('imported field aliases and signature dependencies invalidate checked revisions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('signature-dependencies', compiler.parseFrontendContract, () => undefined),
			compiler.compileProjectCheckedV3, { reuseLoweringParses: true, reuseModuleBodies: true },
		);
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const check = async (source: string, provider: string, codes: string[], types?: string) => {
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text: '// 🌱\r\n' + source + 'pub fn main() -> Int => 42\n' },
				{ path: 'src/helper.virune', text: provider },
				...(types ? [{ path: 'src/types.virune', text: types }] : []),
			] };
			const stable = await compileWithLegacyKernel(request);
			const fresh = await kernel.compile(request);
			const checked = projectCompilerResultToKernelOutput(session.compile(request));
			assert.deepEqual(stable.diagnostics.map(d => d.code), codes, source);
			for (const output of [fresh, checked]) {
				assert.equal(output.accepted, stable.accepted, source);
				assert.deepEqual(output.diagnostics, stable.diagnostics, source);
				if (codes.length) assert.deepEqual(output.emittedModules, []);
			}
			assert.deepEqual(checked.emittedModules, fresh.emittedModules);
		};
		for (const alias of ['Count', 'Amount', 'Count']) {
			await check('import { Box } from "./helper.virune"\nfn call() -> Box => Box { value: true }\n',
				'pub type Count = Int\npub type Amount = Int\npub record Box { value: ' + alias + ' }\n', ['L2043']);
		}
		const signature = 'pub fn right(value: Count) -> Count => value\n';
		for (const kind of ['type ', '']) {
			for (const type of ['pub type Count = Int', 'pub record Count { value: Int }', 'pub enum Count { Red, Blue }']) {
				await check('import ' + kind + '{ right } from "./helper.virune"\n',
					'import type { Count } from "./types.virune"\n' + signature, ['L4011'], type + '\n');
			}
			await check('import ' + kind + '{ Tag, Tag as Tag } from "./helper.virune"\n', 'pub enum Tag { First, Second }\n', []);
		}
		await check('import type { helper as reserved } from "./helper.virune"\nfn read(reserved: Int) -> Int => 42\n',
			'pub fn helper(x: Int) -> Int => x\n', ['L1006']);
	});
});

test('record traits capture declaration and import order across generic applications', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const check = async (declarations: string, codes: string[], provider?: string) => {
			const request = { ...input, entryPath, sources: [
				{ path: entryPath, text: declarations + 'pub fn main() -> Int => 42\n' },
				...(provider ? [{ path: 'src/helper.virune', text: provider }] : []),
			] };
			const stable = await compileWithLegacyKernel(request);
			const result = await kernel.compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), codes, declarations);
			assert.equal(result.accepted, stable.accepted, declarations);
			assert.deepEqual(result.diagnostics, stable.diagnostics, declarations);
			if (codes.length) assert.deepEqual(result.emittedModules, []);
		};
		const inner = 'pub record Good<T> derives Eq { value: Int }\n';
		const outer = 'pub record Box { value: Good<Int> }\n';
		const equal = 'fn equal(x: Box) -> Bool => x.value == x.value\n';
		await check(inner + outer + equal, []);
		await check(outer + inner + equal, ['L2049']);
		for (const source of [inner + outer, outer + inner]) {
			await check('import { Good, Box } from "./helper.virune"\n' + equal, [], source);
			await check('import { Box, Good } from "./helper.virune"\n' + equal, ['L2049'], source);
		}
		for (const type of ['Validation<Int, String>', 'Result<Int, List<String>>', 'Validation<List<Int>, Validation<Int, String>>']) {
			await check('record Box derives Eq, Hash, Json { value: ' + type + ' }\n', []);
		}
		await check('record Box derives Eq, Hash, Json { value: Validation<Int, fn(Int) -> Int> }\n', ['L2061', 'L2062', 'L2093']);
	});
});

test('nested generic record layouts respect explicit imports and scalar alias edits', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const kernel = createSelfhostProjectKernel(module);
		const entryPath = 'src/main.virune';
		const check = async (provider: string, source: string, code?: string) => {
			const request = { ...input, entryPath, sources: [
				{ path: 'src/A.virune', text: provider },
				{ path: entryPath, text: source + 'pub fn main() -> Int => 42\n' },
			] };
			const stable = await compileWithLegacyKernel(request);
			const self = await kernel.compile(request);
			assert.deepEqual(stable.diagnostics.map(d => d.code), code ? [code] : [], source);
			assert.equal(self.accepted, stable.accepted, source);
			assert.deepEqual(self.diagnostics, stable.diagnostics, source);
			if (code) assert.deepEqual(self.emittedModules, []);
		};
		const inner = 'pub record Good<T> { value: T }\n';
		const box = 'pub record Box { value: Good<Int> }\n';
		for (const provider of [inner + box, box + inner]) {
			const read = 'internal fn read(x: Box) -> Int => x.value.value\n';
			const implicit = 'import { Box } from "./A.virune"\n';
			const explicit = 'import { Good, Box } from "./A.virune"\n';
			await check(provider, implicit + read, 'L2014');
			await check(provider, explicit + read);
			await check(provider, explicit + read.replace('-> Int', '-> Bool'), 'L2043');
		}
		const unused = 'pub fn unused() -> Int => 1\n';
		const read = 'internal fn read(x: Box) -> Int => x.value.value\n';
		for (const visibility of ['pub', 'internal']) {
			const localBox = box.replace('pub', visibility);
			const localInner = inner.replace('pub', visibility);
			await check(unused, localInner + localBox + read);
			await check(unused, localInner + localBox + read.replace('-> Int', '-> Bool'), 'L2043');
			await check(unused, localBox + localInner + read, 'L2014');
			const early = localBox.replace('Box', 'Early');
			await check(unused, early + localInner + localBox + read);
			await check(unused, early + localInner + localBox + read.replace('Box', 'Early'), 'L2014');
			const both = 'internal fn read(x: Early, y: Box) -> Int => ';
			await check(unused, early + localInner + localBox + both + 'x.value.value\n', 'L2014');
			await check(unused, early + localInner + localBox + both + 'y.value.value\n');
		}
		const factory = inner + box + 'pub fn make() -> Good<Int> => Good<Int> { value: 42 }\n';
		for (const items of ['Box, make', 'make, Box', 'Box, make, Good', 'make, Box, Good as Renamed']) {
			const link = 'import { ' + items + ' } from "./A.virune"\n';
			const read = 'internal fn read(x: Box) -> Int => ';
			await check(factory, link + read + 'make().value\n');
			await check(factory, link + read + 'x.value.value\n', items.startsWith('Box') ? 'L2014' : undefined);
		}
		for (const mode of ['', ' type']) {
			const link = 'import' + mode + ' { Item as Field } from "./A.virune"\n';
			const declaration = 'record Box { value: Field }\n';
			await check('pub type Item = Int\n', link + declaration + 'fn make() -> Box => Box { value: 1 }\n');
			await check('pub type Item = Bool\n', link + declaration + 'fn make() -> Box => Box { value: true }\n');
			await check('pub type Item = Float\n', link + 'enum Tag derives Eq { Value(Field) }\n', 'L2061');
		}
	});
});

test('resolved enum and function imports reserve their local names before lowering', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('imported-binders', exports.parseFrontendContract, () => {}),
			exports.compileProjectCheckedV3,
			{ reuseModuleBodies: true },
		);
		const entryPath = 'src/main.virune';
		for (const provider of ['pub enum Item { A, B }', 'pub fn Item() -> Int => 1']) {
			for (const mode of ['', ' type']) {
				const header = '// 😀\r\nimport' + mode + ' { Item as chosen } from "./model.virune"\r\n';
				for (const [body, code] of [
					['fn read(Item: Int) -> Int => Item', undefined],
					['fn read(chosen: Int) -> Int => 42', 'L1006'],
					['fn chosen() -> Int => 42', 'L1005'],
					['fn f() -> Int {\n let chosen = 42\n return 42\n}', 'L1007'],
					['fn f() -> Int {\n for chosen in [1] {\n let other = 1\n }\n return 42\n}', 'L1008'],
					['fn f() -> Int => match Some(42) { Some(chosen) => 42, None => 0 }', 'L1011'],
					['fn read(Item: Int) -> Int => Item', undefined],
				] as const) {
					const request = { ...input, entryPath, sources: [
						{ path: entryPath, text: header + body + '\r\npub fn main() -> Int => 42\r\n' },
						{ path: 'src/model.virune', text: provider + '\n' },
					] };
					const stable = await compileWithLegacyKernel(request);
					const cold = compileWithProjectCompilerBoundary(module, request);
					assert.equal(stable.accepted, code === undefined, body);
					assert.equal(cold.accepted, stable.accepted, body);
					assert.deepEqual(cold.diagnostics.map(d => [d.code, d.sourcePath, d.span, d.message]),
						stable.diagnostics.map(d => [d.code, d.sourcePath, d.span, d.message]), body);
					assert.deepEqual({ ...session.compile(request), stats: cold.stats }, cold);
					if (code) {
						assert.equal(cold.diagnostics[0]?.code, code);
						assert.deepEqual(cold.emittedModules, []);
					}
				}
			}
		}
	});
});

test('imported variants share scope with other imports and validate all enum payloads', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('enum-provider-revisions', exports.parseFrontendContract, () => {}),
			exports.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const check = async (model: string, source: string, codes: string[], other?: string) => {
			const request: ProjectInput = {
				...input,
				entryPath: 'src/main.virune',
				sources: [
					{ path: 'src/main.virune', text: source + 'pub fn main() -> Int => 42\n' },
					{ path: 'src/model.virune', text: model },
					...(other ? [{ path: 'src/other.virune', text: other }] : []),
				],
			};
			const stable = await compileWithLegacyKernel(request);
			const cold = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual(stable.diagnostics.map(item => item.code), codes, source);
			assert.deepEqual(cold.diagnostics.map(item => item.code), codes, source);
			assert.equal(cold.accepted, stable.accepted, source);
			assert.deepEqual({ ...session.compile(request), stats: cold.stats }, cold);
			if (codes.includes('L4012')) assert.deepEqual(cold.diagnostics[0]?.span, stable.diagnostics[0]?.span);
			if (codes.includes('L2012') || codes.includes('L2043') || codes.includes('L2061') || codes.includes('L2062') || codes.includes('L4011') || source.includes('enum Mode')) {
				assert.deepEqual(cold.diagnostics.map(d => [d.sourcePath, d.message, d.span]),
					stable.diagnostics.map(d => [d.sourcePath, d.message, d.span]), model);
			}
		};
		// The callee span excludes parentheses and generic arguments. Changing
		// only the provider must also change whether the value is callable.
		for (const mode of ['', ' type']) {
			const header = '// 😀\r\nimport' + mode + ' { item as Chosen } from "./model.virune"\r\n';
			const denied = mode ? ['L1012'] : [];
			const invalid = [...denied, 'L2012'];
			const call = header + 'fn f() -> Int => (Chosen)()\n';
			const callable = 'pub fn item() -> Int => 42\n';
			await check(callable, call, denied);
			for (const provider of ['pub type item = Int', 'pub enum item { A, B }', 'pub record item { a: Int }', 'internal record item { a: Int }']) {
				await check(provider + '\n', call, invalid);
				await check(provider + '\n', header + 'fn f() -> Int => Chosen<Int>(42)\n', invalid);
				await check(provider + '\n', header + 'fn f() -> Int => Chosen(Chosen())\n', [...invalid, ...invalid]);
			}
			await check('pub record item { a: Int }\n', header + 'fn f() -> Int => Chosen { a: 42 }.a\n', []);
			await check(callable, call, denied);
		}
		const model = 'pub enum Tag { A, B }\npub record Box { value: Tag }\n';
		const direct = 'import { Box, Tag as Chosen } from "./model.virune"\n';
		const read = 'internal fn read(x: Box) -> Bool => consume(x.value)\nfn consume(t: Chosen) -> Bool => true\n';
		for (const [mode, other] of [
			['', 'pub fn Item() -> Int => 1\n'],
			['', 'pub record Item { i: Int }\n'],
			[' type', 'pub record Item { i: Int }\n'],
			[' type', 'pub enum Item { Green, Blue }\n'],
			[' type', 'pub type Item = Int\n'],
		] as const) {
			const edge = 'import' + mode + ' { Item as A } from "./other.virune"\n';
			const codes = other.startsWith('pub fn') ? ['L1005'] : ['L1004', 'L1005'];
			await check(model, direct + edge + read, codes, other);
			await check(model, edge + direct + read, codes, other);
			await check(model, direct + edge.replace('as A', 'as Other') + read, [], other);
		}
		for (const mode of ['', ' type']) {
			const local = 'enum Mode { Read, Off }\n';
			const provider = 'pub fn f() -> Int => 1\n';
			const link = 'import' + mode + ' { f as Read } from "./other.virune"\n';
			await check(model, link + local, ['L1005'], provider);
			await check(model, link.replace('Read', 'Free') + local, [], provider);
		}
		// Distinct unavailable leaves need separate witnesses. A shared
		// dependency is visited once even when Box exposes it twice.
		const leaves = 'pub record Foreign { v: Int }\npub record Other { v: Int }\n';
		for (const [child, codes] of [
			['record Child { x: Foreign, y: Other }', ['L4011', 'L4011']],
			['enum Child { A(Other), B(Foreign) }', ['L4011', 'L4011']],
			['record Child { x: Foreign, y: Foreign }', ['L4011']],
			['record Child { x: Int, y: Int }', []],
			['record Child { x: Foreign, y: Other }', ['L4011', 'L4011']],
		] as const) {
			const provider = 'import { Foreign, Other } from "./other.virune"\npub ' + child
				+ '\npub record Box { x: Child, y: Child }\n';
			await check(provider, 'import { Box } from "./model.virune"\n', [...codes], leaves);
		}
		// A visibility error in Box does not invalidate an unrelated local
		// declaration's arity. The imported name must remain in its own scope.
		for (const type of ['Child<Int>', 'Child', 'Child<Int>']) {
			const provider = 'import { Foreign } from "./other.virune"\npub record Child { x: Foreign }\n'
				+ 'pub record Box { x: Child }\nrecord Unused { y: ' + type + ' }\n';
			await check(provider, 'import { Box } from "./model.virune"\n',
				type === 'Child' ? ['L4011'] : ['L4011', 'L2041'], leaves);
		}
		// The leaf's traits and the right to expose it are independent.
		// Change only its owner, then restore it to exercise cached imports.
		for (const trait of ['Eq', 'Json']) {
			const use = 'import { Box } from "./model.virune"\n' + (trait === 'Eq'
				? 'internal fn same(x: Box) -> Bool => x == x\n'
				: 'internal fn keep(x: Box) -> Int => 42\n');
			// A provider without imports still exposes unresolved payloads through Box.
			// Keep the consumer unchanged across failure, recovery and rollback.
			const deriveCode = trait === 'Eq' ? 'L2061' : 'L2062';
			for (const declaration of ['record Tag derives TRAIT { value: TYPE }', 'enum Tag derives TRAIT { A(TYPE), B }']) {
				const provider = (payload: string) => 'pub record Inner<T> { value: T }\n'
					+ 'pub ' + declaration.replace('TRAIT', trait).replace('TYPE', payload) + '\n'
					+ 'pub record Box derives ' + trait + ' { value: Tag }\n';
				for (const payload of ['Missing<Int>', 'Inner<T>', 'List<Missing?>', 'Int', 'Missing<Int>']) {
					await check(provider(payload), use, payload === 'Int' ? [] : ['L4011', deriveCode, 'L2040']);
				}
			}
			for (const leaf of ['Inner', 'Local']) {
				const binding = leaf === 'Inner' ? leaf : 'Inner as Local';
				const exposed = 'import { ' + binding + ' } from "./other.virune"\n' +
					'pub enum Tag derives ' + trait + ' { A(' + leaf + '), B }\n' +
					'pub record Box derives ' + trait + ' { value: Tag }\n';
				for (const supported of [false, true, false]) {
					const other = 'pub record Inner' + (supported ? ' derives ' + trait : '') + ' { value: Int }\n';
					await check(exposed, use, supported ? ['L4011'] : ['L4011', trait === 'Eq' ? 'L2061' : 'L2062'], other);
				}
			}
		}
		const internal = 'internal fn item() -> Int => 1\n';
		const edge = 'import { item as A } from "./other.virune"\n';
		await check(model, edge + direct + read, ['L1005'], internal);
		await check(model, direct + edge + read, ['L1005'], internal);
		await check(model + internal, direct.replace('Chosen', 'Chosen, item as A') + read, ['L1005']);
		await check(model + internal, direct.replace('Chosen', 'Chosen, item as Free') + read, []);
		for (const trait of ['Eq', 'Json']) {
			const consumer = 'import { Box } from "./model.virune"\n' + (trait === 'Json'
				? 'internal fn keep(x: Box) -> Int => 42\n'
				: 'internal fn same(x: Box) -> Bool => x == x\n');
			const declaration = 'pub record Inner<T> { value: T }\n' +
				'pub record Good<T> derives ' + trait + ' { value: Int }\n';
			for (const payload of [
				'fn(Int) -> Int', 'List<fn(Int) -> Bool>', 'Inner<Int>', 'List<Inner<Int>>',
				'fn(Unknown) -> Int', 'fn(Int) -> JsonError', 'List<fn(Unknown) -> Int>', 'Inner<Unknown>',
				'async fn(Unknown) -> Int', 'fn(Int) -> Int uses Console', 'async fn(Unknown) -> Int uses Timer, Console',
				'fn(UInt64) -> Int', 'Inner<UInt64>', 'Good<Float>', 'Good<Unknown>', 'Good<fn(Int) -> Unknown>',
			]) {
				const supplier = declaration + 'pub enum Tag derives ' + trait + ' { A(' + payload +
					'), B }\npub record Box derives ' + trait + ' { value: Tag }\n';
				await check(supplier, consumer, payload.startsWith('Good<') ? [] : [trait === 'Json' ? 'L2062' : 'L2061']);
			}
		}
		for (const visibility of ['pub', 'internal']) {
			const other = visibility + ' fn item() -> Int => 1\n';
			const signature = 'import type { item as A } from "./other.virune"\n';
			await check(model, signature + direct + read, ['L1005'], other);
			await check(model, direct + signature + read, ['L1005'], other);
			await check(model, direct + signature.replace('as A', 'as Safe') + read, [], other);
		}
		const useBox = 'import { Box } from "./model.virune"\ninternal fn keep(x: Box) -> Int => 42\n';
		for (const [trait, payload, codes] of [
			['Eq', 'Unknown', ['L2061']],
			['Eq', 'JsonError', ['L2061']],
			['Json', 'Unknown', []],
			['Json', 'JsonError', []],
			['Eq', 'Option<Amount>', ['L2061']],
			['Json', 'fn(Unknown) -> Int', ['L2062']],
		] as const) {
			const aliases = 'pub type Number = Float\npub type Amount = Number\n';
			await check(aliases + 'pub enum Tag derives ' + trait + ' { A(' + payload +
				'), B }\npub record Box derives ' + trait + ' { value: Tag }\n', useBox, [...codes]);
		}
		const hiddenValue = 'import type { item as Chosen } from "./other.virune"\n';
		for (const visibility of ['pub', 'internal']) {
			const other = visibility + ' fn item() -> Int => 1\n';
			await check(model, direct + hiddenValue + read, ['L1005'], other);
			await check(model, hiddenValue + direct + read, ['L1005'], other);
			const ordinary = hiddenValue.replace('import type', 'import');
			await check(model, direct + ordinary + read, ['L1005'], other);
			await check(model, ordinary + direct + read, ['L1005'], other);
		}
		// Changing only the provider must invalidate any prior decision
		// to omit a signature-only import during lowering.
		const hidden = '// 😀\r\nimport type { item as Hidden } from "./other.virune"\n';
		for (const visibility of ['pub', 'internal']) {
			const other = visibility + ' fn item() -> Int => 1\n';
			const source = hidden + direct + read;
			await check(model, source, [], other);
			await check(model, source, ['L4004'], 'fn item() -> Int => 1\n');
			await check(model, source, [], other);
			await check(model, source + 'fn use(x: Hidden) -> Int => 1\n', ['L2040'], other);
			await check(model, source + 'fn call() -> Int => Hidden()\n', ['L1012'], other);
			await check(model, source + 'fn Hidden() -> Int => 1\n', ['L1005'], other);
		}
		for (const expected of ['List<Chosen?>', 'List<List<Chosen?>>', 'List<Chosen?>?']) {
			await check(model, direct + read.replace('Chosen', expected), ['L2043']);
		}
		const rejected = direct.replace('Chosen', 'Chosen, Tag as Rejected');
		await check(model, rejected + read, ['L4012']);
		await check(model, rejected + read.replace('Chosen', 'Rejected?'), ['L4012', 'L2040']);
		for (const wrapper of ['List<Rejected>', 'List<Rejected?>', 'List<Rejected>?', 'List<List<Rejected?>>']) {
			await check(model, rejected + read.replace('Chosen', wrapper), ['L4012', 'L2043', 'L2040']);
			await check(model, direct + read.replace('Chosen', wrapper.replace('Rejected', 'Chosen')), ['L2043']);
		}
		for (const [trait, payload, codes] of [
			['Eq', 'Int, Float', ['L2061']],
			['Eq, Hash', 'List<Result<Int, Float>>', ['L2061', 'L2093']],
			['Json', 'Stream<Int>', ['L2062']],
			['Json', 'String', []],
			['Eq', 'Int', []],
		] as const) {
			await check(
				'pub enum Tag derives ' + trait + ' { A(' + payload + '), B }\npub record Box derives ' + trait + ' { value: Tag }\n',
				'import { Box } from "./model.virune"\n' + (trait === 'Json' ? 'internal fn keep(x: Box) -> Int => 42\n' : 'internal fn same(x: Box) -> Bool => x == x\n'),
				[...codes],
			);
		}
	});
});

test('enum imports bind one declared type and reserve variants in the importing module', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('enum-import-recovery', exports.parseFrontendContract, () => {}),
			exports.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		const read = 'internal fn read(x: Box) -> Bool => consume(x.value)\nfn consume(items: List<Tag>) -> Bool => true\n';
		const imports = (bindings: string) => 'import { Box, ' + bindings + ' } from "./model.virune"\n';
		const direct = imports('Tag');
		for (const [source, codes] of [
			[imports('Tag, Tag as Tag') + read, []],
			[imports('Tag as Tag, Tag') + read, []],
			[imports('Tag, Tag as Other, Tag as Other') + read, ['L4012', 'L4012']],
			[imports('Tag, Tag as Other, Tag as Other') + read.replace('List<Tag>', 'List<Other>'), ['L4012', 'L4012', 'L2043', 'L2040']],
			[direct + read.replace('List<Tag>', 'List<Missing>'), ['L2043', 'L2040']],
			[imports('Tag, Tag as Tag') + read.replace('List<Tag>', 'List<Missing>'), ['L2043', 'L2040']],
			[direct + 'fn A() -> Int => 0\n' + read, ['L1005']],
			[direct + 'enum More { A, C }\n' + read, ['L1005']],
			[direct + 'record A { i: Int }\n' + read, ['L1004', 'L1005']],
			['fn first() -> Int => 0\n' + direct + read, ['L0002']],
			[direct + read, []],
		] as const) {
			const request: ProjectInput = {
				...input,
				entryPath: 'src/main.virune',
				sources: [
					{ path: 'src/main.virune', text: source + 'pub fn main() -> Int => 42\n' },
					{ path: 'src/model.virune', text: 'pub enum Tag { A, B }\npub record Box { value: List<Tag> }\n' },
				],
			};
			const stable = await compileWithLegacyKernel(request);
			const cold = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual(stable.diagnostics.map(item => item.code), codes, source);
			assert.deepEqual(cold.diagnostics.map(item => item.code), codes, source);
			assert.equal(cold.accepted, stable.accepted, source);
			assert.deepEqual({ ...session.compile(request), stats: cold.stats }, cold);
		}
	});
});

test('record derives check each nested argument across provider revisions', async () => {
	await withGeneratedCompiler(async (module, input) => {
		const exports = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('nested-derives', exports.parseFrontendContract, () => {}),
			exports.compileProjectCheckedV3,
			{ reuseUnchangedResult: true, reuseModuleBodies: true },
		);
		for (const [field, trait, tag, codes] of [
			['Result<Tag, String>', 'Eq', '', ['L2061']],
			['Result<Tag, String>', 'Eq', ' derives Eq', []],
			['Result<Tag, String>', 'Eq', '', ['L2061']],
			['List<Result<String, Tag>>', 'Eq, Hash', '', ['L2061', 'L2093']],
			['List<Result<String, Tag>>', 'Eq, Hash', ' derives Eq, Hash', []],
			['Map<String, Tag>', 'Eq', '', ['L2061']],
			['Map<String, Tag>', 'Json', ' derives Json', []],
			['Map<Int, Tag>', 'Json', ' derives Json', ['L2062']],
			['Stream<Tag>', 'Json', ' derives Json', ['L2062']],
		] as const) {
			const request: ProjectInput = {
				...input,
				entryPath: 'src/main.virune',
				sources: [
					{ path: 'src/A.virune', text: `pub enum Tag${tag} { A, B }\npub record Box derives ${trait} { value: ${field} }\n` },
					{ path: 'src/main.virune', text: 'import { Box } from "./A.virune"\ninternal fn keep(x: Box) -> Int => 42\npub fn main() -> Int => 42\n' },
				],
			};
			const stable = await compileWithLegacyKernel(request);
			const cold = compileWithProjectCompilerBoundary(module, request);
			assert.deepEqual(stable.diagnostics.map(item => item.code), codes, field);
			assert.equal(cold.accepted, stable.accepted, field);
			assert.deepEqual(cold.diagnostics.map(item => [item.code, item.message, item.span.start.offset]),
				stable.diagnostics.map(item => [item.code, item.message, item.span.start.offset]), field);
			assert.deepEqual({ ...session.compile(request), stats: cold.stats }, cold);
		}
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
		const local = (provider: string): ProjectInput => ({
			...input,
			entryPath: 'src/main.virune',
			sources: [
				{ path: 'src/model.virune', text: provider },
				{ path: 'src/main.virune', text: 'import { Token as Input } from "./model.virune"\ninternal fn read(token: Input) -> Int => token.span.start.offset\npub fn main() -> Int => 42\n' },
			],
		});
		const enumFields = (field: string, eq: boolean, cross: boolean): ProjectInput => {
			const provider = (name: string) =>
				`pub enum Tag${eq ? ' derives Eq' : ''} { A, B }\npub record ${name} { value: ${field} }\n`;
			return {
				...input,
				entryPath: 'src/main.virune',
				sources: [
					{ path: 'src/model.virune', text: provider('Box') },
					{ path: 'src/other.virune', text: provider('Other') },
					{ path: 'src/main.virune', text: [
						'import { Box } from "./model.virune"',
						'import { Other } from "./other.virune"',
						`internal fn same(x: Box, y: ${cross ? 'Other' : 'Box'}) -> Bool => x.value == y.value`,
						'pub fn main() -> Int => 42',
						'',
					].join('\n') },
				],
			};
		};
		const explicitEnum = (cross: boolean, extra = '', separate = ''): ProjectInput => {
			const project = enumFields('Tag', true, cross);
			return {
				...project,
				sources: project.sources.map(source => source.path === project.entryPath ? {
					...source,
					text: [
						cross ? 'import { Box } from "./model.virune"' : `import { Box, Tag as Chosen${extra} } from "./model.virune"`,
						cross ? `import { Tag as Chosen${extra} } from "./other.virune"` : separate,
						'internal fn read(x: Box) -> Bool => consume(x.value)',
						'fn consume(value: Chosen) -> Bool => true',
						'pub fn main() -> Int => 42',
						'',
					].join('\n'),
				} : source),
			};
		};
		// Both bindings are valid type references. Their variants collide,
		// but that must not hide the independent argument mismatch.
		const mixed = explicitEnum(true);
		const conflict = { ...mixed, sources: mixed.sources.map(source => source.path === mixed.entryPath
			? { ...source, text: source.text.replace('{ Box }', '{ Box, Tag }') }
			: source) };
		const legacyConflict = await compileWithLegacyKernel(conflict);
		assert.deepEqual(legacyConflict.diagnostics.map(item => item.code), ['L2043', 'L1005', 'L1005']);
		const freshConflict = compileWithProjectCompilerBoundary(module, conflict);
		assert.deepEqual(freshConflict.diagnostics.map(item => item.code), legacyConflict.diagnostics.map(item => item.code));
		assert.deepEqual(freshConflict.emittedModules, []);
		assert.deepEqual(session.compile(conflict).diagnostics, freshConflict.diagnostics);
		// Within one import the first alias survives. The rejected alias
		// cannot resolve an annotation or mask a separate provider mismatch.
		const duplicate = explicitEnum(true, ', Tag as Rejected');
		const rejectedUse = { ...duplicate, sources: duplicate.sources.map(source => source.path === duplicate.entryPath
			? { ...source, text: source.text.replace('value: Chosen', 'value: Rejected') }
			: source) };
		const nestedUse = { ...rejectedUse, sources: rejectedUse.sources.map(source => ({
			...source, text: source.text.replace('value: Rejected', 'value: List<Rejected>').replace('value: Tag', 'value: List<Tag>'),
		})) };
		for (const [project, expected] of [
			[duplicate, ['L2043']],
			[rejectedUse, ['L2040']],
			[nestedUse, ['L2043', 'L2040']],
			[duplicate, ['L2043']],
		] as const) {
			const legacy = await compileWithLegacyKernel(project);
			const fresh = compileWithProjectCompilerBoundary(module, project);
			assert.deepEqual(legacy.diagnostics.map(item => item.code), ['L4012', ...expected]);
			assert.deepEqual(fresh.diagnostics.map(item => item.code), legacy.diagnostics.map(item => item.code));
			assert.deepEqual(fresh.emittedModules, []);
			assert.deepEqual(session.compile(project).diagnostics, fresh.diagnostics);
		}
		for (const shape of ['Option<Tag>', 'List<Tag?>', 'List<List<Tag>>', 'Result<Tag, String>', 'Map<String, Tag>', 'Set<Tag>']) {
			for (const cross of [false, true]) {
				const original = explicitEnum(cross);
				const project = { ...original, sources: original.sources.map(source => ({
					...source, text: source.text.replace('value: Chosen', 'value: ' + shape.replace('Tag', 'Chosen')).replace('value: Tag', 'value: ' + shape),
				})) };
				const legacy = await compileWithLegacyKernel(project);
				const fresh = compileWithProjectCompilerBoundary(module, project);
				assert.equal(legacy.accepted, !cross, shape);
				assert.equal(fresh.accepted, legacy.accepted, shape);
				assert.deepEqual(fresh.diagnostics.map(item => item.code), legacy.diagnostics.map(item => item.code), shape);
				assert.deepEqual(session.compile(project).diagnostics, fresh.diagnostics, shape);
			}
		}
		const invalidConstructor = (imported: boolean, contents: string): ProjectInput => ({
			...input,
			entryPath: 'src/main.virune',
			sources: [
				...(imported ? [{ path: 'src/model.virune', text: 'pub enum Tag { A, B }\n' }] : []),
				{ path: 'src/main.virune', text: [
					imported ? 'import { Tag as Choice } from "./model.virune"' : 'enum Choice { A, B }',
					`fn make() -> Choice => Choice {${contents}}`,
					'pub fn main() -> Int => 42',
					'',
				].join('\n') },
			],
		});
		const derivedEnum = (traits: string) => fixture(
			'import { identity } from "./lexer.virune"\npub fn main() -> Int => 42\n',
			'import { Box } from "./model.virune"\ninternal fn identity(x: Box) -> Box => x\n',
			`pub enum Tag derives ${traits} { A, B }\npub record Box derives Eq, Json { value: Tag }\n`,
		);
		for (const [project, expected] of [
			[invalidConstructor(true, ''), 'L2024'],
			[invalidConstructor(false, ' value: 1 '), 'L2024'],
			[explicitEnum(false), 42],
			[explicitEnum(false, ', Tag as Chosen'), 42],
			[explicitEnum(false, ', Tag as OtherName'), 'L4012'],
			[explicitEnum(false, '', 'import { Tag as OtherName } from "./model.virune"'), 'L1005'],
			[explicitEnum(true, ', Tag as Chosen'), 'L2043'],
			[explicitEnum(true), 'L2043'],
			[explicitEnum(false), 42],
			[derivedEnum('Eq, Json'), 42],
			[derivedEnum('Json'), 'L2061'],
			[derivedEnum('Eq'), 'L2062'],
			[derivedEnum('Eq, Json'), 42],
			...['Tag', 'Tag?', 'List<Tag>'].flatMap(field => [
				[enumFields(field, true, false), 42],
				[enumFields(field, false, false), 'L2049'],
				[enumFields(field, true, true), 'L2043'],
				[enumFields(field, true, false), 42],
			] as const),
			[local(model), 42],
			[local(shapeEdit), 'L2043'],
			[local(model), 42],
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
			'	let raw = Json.parse(' + JSON.stringify(json) + ')?',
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
