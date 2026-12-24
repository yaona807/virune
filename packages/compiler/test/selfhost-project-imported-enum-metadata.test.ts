import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import test from 'node:test';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFrontendParseSession } from '../src/selfhost/frontend-parse-session.js';
import { compileWithProjectCompilerBoundary, createCheckedProjectSession } from '../src/selfhost/project-compiler-adapter.js';
import { buildProject } from '../src/project/project.js';
import { snapshotProjectBuild } from '../src/selfhost/bootstrap-artifact-snapshot.js';
import {
	loadBootstrapCompilerCandidate,
	materializeBootstrapCompilerCandidate,
} from '../src/selfhost/bootstrap-execution-probe.js';
import { validateKernelInput, type KernelInputV1 } from '../src/selfhost/contract.js';
import {
	runDifferentialCorpus,
	type DifferentialFixtureV1,
} from '../src/selfhost/differential-harness.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';
import { executeKernelOutputWithNode } from '../src/selfhost/node-executor.js';
import { createSelfhostProjectKernel, projectCompilerResultToKernelOutput } from '../src/selfhost/project-differential-adapter.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const mvpRoot = join(repositoryRoot, 'selfhost', 'mvp');
const temporaryRoot = join(repositoryRoot, '.test-tmp');
const snapshotOptions = {
	stage: 'stage0' as const,
	compilerVersion: '1.0.0',
	runtimeAbi: '1',
	interopAbi: '1',
	seedSha256: 'f'.repeat(64),
};

type GeneratedCompiler = Awaited<ReturnType<typeof loadBootstrapCompilerCandidate>>;

async function withGeneratedCompiler<T>(run: (module: GeneratedCompiler) => T | Promise<T>): Promise<T> {
	await mkdir(temporaryRoot, { recursive: true });
	const build = await buildProject(mvpRoot, { write: false });
	const errors = build.diagnostics.filter(item => item.severity === 'error');
	assert.deepEqual(errors.map(item => `${item.code}:${item.message}`), []);
	const artifact = snapshotProjectBuild(build, snapshotOptions);
	const root = await materializeBootstrapCompilerCandidate(artifact, temporaryRoot);
	try {
		return await run(await loadBootstrapCompilerCandidate(root, 'dist/main.js'));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function projectInput(domain: string, main: string): KernelInputV1 {
	return validateKernelInput({
		contractVersion: '1',
		languageVersion: '1.0',
		platform: 'node',
		entryPath: 'src/main.virune',
		sources: [
			{ path: 'src/domain.virune', text: domain },
			{ path: 'src/main.virune', text: main },
		],
		interopManifest: { version: '1', modules: [] },
		emit: { target: 'es2022', sourceMap: false, sourcesContent: true },
	});
}

function assertEntryNotEmitted(
	output: { readonly emittedModules: readonly { readonly sourcePath: string }[] },
	context: string,
): void {
	assert.equal(
		output.emittedModules.some(item => item.sourcePath === 'src/main.virune'),
		false,
		context,
	);
}

const zeroPayloadInput = projectInput(
	`pub enum Status {
	Pending
	Failed(String)
}
`,
	`import { Status } from "./domain.virune"

pub fn main() -> Status {
	return Status.Pending
}
`,
);

const payloadAliasInput = projectInput(
	`pub enum Status {
	Pending
	Failed(String)
}
`,
	`import { Status as State } from "./domain.virune"

pub fn main() -> State {
	return State.Failed("boom")
}
`,
);

const canonicalDifferentialFixtures: readonly DifferentialFixtureV1[] = [
	{
		id: 'project-multimodule-public-enum',
		tags: ['project', 'multi-module', 'runtime', 'enum'],
		input: zeroPayloadInput,
		expectedDivergences: [],
	},
];

const legacyRuntimeCases = [
	{
		id: 'imported-enum-zero-payload',
		input: zeroPayloadInput,
		expectedReturnValue: { $tag: 'Pending', $values: [] },
	},
	{
		id: 'imported-enum-payload-alias',
		input: payloadAliasInput,
		expectedReturnValue: { $tag: 'Failed', $values: ['boom'] },
	},
] as const;

test('canonical imported enum differential matches and payload aliases preserve Legacy runtime meaning', async () => {
	for (const runtimeCase of legacyRuntimeCases) {
		const output = await compileWithLegacyKernel(runtimeCase.input);
		assert.equal(output.accepted, true, `${runtimeCase.id}: Legacy compiler rejected fixture`);
		assert.deepEqual(output.diagnostics, [], `${runtimeCase.id}: Legacy diagnostics`);
		const execution = await executeKernelOutputWithNode(runtimeCase.input, output);
		assert.equal(execution.exitCode, 0, `${runtimeCase.id}: Legacy runtime exit code`);
		assert.equal(execution.signal, null, `${runtimeCase.id}: Legacy runtime signal`);
		assert.equal(execution.panic, null, `${runtimeCase.id}: Legacy runtime panic`);
		assert.deepEqual(execution.returnValue, runtimeCase.expectedReturnValue, `${runtimeCase.id}: Legacy runtime value`);
	}

	await withGeneratedCompiler(async module => {
		const kernel = createSelfhostProjectKernel(module);
		const report = await runDifferentialCorpus({
			fixtures: canonicalDifferentialFixtures,
			left: {
				name: 'legacy-project',
				compile: compileWithLegacyKernel,
				execute: executeKernelOutputWithNode,
			},
			right: {
				...kernel,
				execute: executeKernelOutputWithNode,
			},
		});
		for (const caseReport of report.cases) {
			assert.deepEqual(caseReport.unexplainedDifferences, [], `${caseReport.fixtureId}: unexplained differences`);
			assert.deepEqual(caseReport.staleExpectedDivergences, [], `${caseReport.fixtureId}: stale expected divergences`);
			assert.equal(caseReport.status, 'match', `${caseReport.fixtureId}: differential status`);
			assert.equal(caseReport.passed, true, `${caseReport.fixtureId}: differential pass`);
		}
		assert.deepEqual(report.totals, {
			fixtures: 1,
			matched: 1,
			expectedDivergence: 0,
			failed: 0,
		});

		const payloadOutput = await kernel.compile(payloadAliasInput);
		assert.equal(payloadOutput.accepted, true, JSON.stringify(payloadOutput.diagnostics, null, 2));
		assert.deepEqual(payloadOutput.diagnostics, []);
		const payloadExecution = await executeKernelOutputWithNode(payloadAliasInput, payloadOutput);
		assert.equal(payloadExecution.exitCode, 0);
		assert.equal(payloadExecution.signal, null);
		assert.equal(payloadExecution.panic, null);
		assert.deepEqual(payloadExecution.returnValue, { $tag: 'Failed', $values: ['boom'] });
	});
});

test('imported enum metadata remains fail-closed outside the supported public value-import boundary', async t => {
	await withGeneratedCompiler(async module => {
		const kernel = createSelfhostProjectKernel(module);

		await t.test('unknown variant', async () => {
			const output = await kernel.compile(projectInput(
				'pub enum Status {\n\tPending\n}\n',
				'import { Status } from "./domain.virune"\n\npub fn main() -> Status {\n\treturn Status.Missing\n}\n',
			));
			assert.equal(output.accepted, false);
			assertEntryNotEmitted(output, 'unknown variant must not emit the rejected entry module');
			assert.ok(output.diagnostics.some(item =>
				item.sourcePath === 'src/main.virune'
				&& item.code === 'L1010'
				&& item.message === 'Unknown name Status.Missing'
			));
		});

		await t.test('private enum import never creates runtime constructor metadata', async () => {
			const input = projectInput(
				'enum Status {\n\tPending\n}\n',
				'import { Status } from "./domain.virune"\n\npub fn main() -> Status {\n\treturn Status.Pending\n}\n',
			);
			const legacy = await compileWithLegacyKernel(input);
			assert.equal(legacy.accepted, false, 'Legacy must reject importing a private enum');
			assertEntryNotEmitted(legacy, 'Legacy private enum rejection must not emit the entry module');
			const output = await kernel.compile(input);
			assert.equal(output.accepted, false);
			assertEntryNotEmitted(output, 'private enum use must not emit the rejected entry module');
			assert.deepEqual(legacy.diagnostics.map(item => item.code), ['L4004', 'L2040', 'L1010', 'L2014']);
			assert.deepEqual(output.diagnostics, legacy.diagnostics);
		});

		await t.test('public enum from another module remains unavailable without an import binding', async () => {
			const input = projectInput(
				'pub enum Status {\n\tPending\n}\n',
				'fn bad() -> Int {\n\treturn Status.Pending\n}\n\npub fn main() -> Int {\n\treturn 1\n}\n',
			);
			const legacy = await compileWithLegacyKernel(input);
			assert.equal(legacy.accepted, false, 'Legacy must reject an unimported cross-module enum reference');
			assert.deepEqual(legacy.emittedModules, []);
			const output = await kernel.compile(input);
			assert.equal(output.accepted, false);
			assertEntryNotEmitted(output, 'unimported enum use must not emit the rejected entry module');
			assert.ok(output.diagnostics.some(item =>
				item.sourcePath === 'src/main.virune'
				&& item.code === 'L1010'
				&& item.message === 'Unknown name Status.Pending'
			));
		});

		await t.test('zero-payload enum variant remains a value rather than a zero-argument function', async () => {
			const input = projectInput(
				'pub enum Status {\n\tPending\n}\n',
				'import { Status } from "./domain.virune"\n\npub fn main() -> Status {\n\treturn Status.Pending()\n}\n',
			);
			const legacy = await compileWithLegacyKernel(input);
			assert.equal(legacy.accepted, false, 'Legacy must reject calling a zero-payload enum value');
			assertEntryNotEmitted(legacy, 'Legacy zero-payload call rejection must not emit the entry module');
			const output = await kernel.compile(input);
			assert.equal(output.accepted, false);
			assertEntryNotEmitted(output, 'invalid zero-payload call must not emit the rejected entry module');
			assert.ok(output.diagnostics.some(item =>
				item.sourcePath === 'src/main.virune'
				&& item.code === 'L1010'
				&& item.message === 'Unknown name Status.Pending'
			));
		});

		await t.test('payload type mismatch uses the declared payload type', async () => {
			const output = await kernel.compile(projectInput(
				'pub enum Status {\n\tFailed(String)\n}\n',
				'import { Status } from "./domain.virune"\n\npub fn main() -> Status {\n\treturn Status.Failed(7)\n}\n',
			));
			assert.equal(output.accepted, false);
			assertEntryNotEmitted(output, 'payload mismatch must not emit the rejected entry module');
			assert.ok(output.diagnostics.some(item =>
				item.sourcePath === 'src/main.virune'
				&& item.code === 'L2043'
				&& item.message === 'Int cannot be used as String'
			));
		});

		await t.test('type-only imports reject value access at the qualified expression', async () => {
			const input = projectInput(
				'pub enum Status {\n\tPending\n}\n',
				'import type { Status } from "./domain.virune"\n\npub fn main() -> Status {\n\treturn Status.Pending\n}\n',
			);
			const legacy = await compileWithLegacyKernel(input);
			assert.equal(legacy.accepted, false, 'Legacy must reject runtime use through import type');
			assertEntryNotEmitted(legacy, 'Legacy type-only runtime rejection must not emit the entry module');
			const output = await kernel.compile(input);
			assert.equal(output.accepted, false);
			assertEntryNotEmitted(output, 'type-only runtime use must not emit the rejected entry module');
			assert.deepEqual(legacy.diagnostics.map(item => item.code), ['L1012']);
			assert.deepEqual(output.diagnostics, legacy.diagnostics);
		});

		await t.test('duplicate local import aliases never select one external enum signature', async () => {
			const input = validateKernelInput({
				contractVersion: '1',
				languageVersion: '1.0',
				platform: 'node',
				entryPath: 'src/main.virune',
				sources: [
					{ path: 'src/a.virune', text: 'pub enum Status {\n\tPending\n}\n' },
					{ path: 'src/b.virune', text: 'pub enum Other {\n\tPending\n}\n' },
					{
						path: 'src/main.virune',
						text: 'import { Status as State } from "./a.virune"\n'
							+ 'import { Other as State } from "./b.virune"\n\n'
							+ 'pub fn main() -> State {\n\treturn State.Pending\n}\n',
					},
				],
				interopManifest: { version: '1', modules: [] },
				emit: { target: 'es2022', sourceMap: false, sourcesContent: true },
			});
			const legacy = await compileWithLegacyKernel(input);
			assert.equal(legacy.accepted, false, 'Legacy must reject duplicate local import aliases');
			assertEntryNotEmitted(legacy, 'Legacy duplicate-alias rejection must not emit the entry module');
			const output = await kernel.compile(input);
			assert.equal(output.accepted, false);
			assertEntryNotEmitted(output, 'duplicate aliases must not emit the rejected entry module');
			assert.ok(output.diagnostics.some(item =>
				item.sourcePath === 'src/main.virune'
				&& item.code === 'L1001'
				&& item.message === 'Duplicate imported name State'
			));
		});

		await t.test('import alias colliding with a local declaration never creates enum metadata', async () => {
			const input = projectInput(
				'pub enum Status {\n\tPending\n}\n',
				'import { Status as State } from "./domain.virune"\n\nrecord State {\n\tid: Int\n}\n\nfn bad() -> State {\n\treturn State.Pending\n}\n\npub fn main() -> Int {\n\treturn 1\n}\n',
			);
			const legacy = await compileWithLegacyKernel(input);
			assert.equal(legacy.accepted, false, 'Legacy must reject an import alias that collides with a local declaration');
			assertEntryNotEmitted(legacy, 'Legacy local-declaration collision must not emit the entry module');
			const output = await kernel.compile(input);
			assert.equal(output.accepted, false);
			assertEntryNotEmitted(output, 'local declaration collision must not emit the rejected entry module');
			assert.ok(output.diagnostics.some(item =>
				item.sourcePath === 'src/main.virune'
				&& item.code === 'L1010'
				&& item.message === 'Unknown name State.Pending'
			));
		});

		await t.test('user-defined payload identity is not guessed from an unqualified type name', async () => {
			const output = await kernel.compile(projectInput(
				'pub record User {\n\tname: String\n}\n\npub enum Status {\n\tFailed(User)\n}\n',
				'import { Status } from "./domain.virune"\n\nrecord User {\n\tid: Int\n}\n\nfn wrap(user: User) -> Status {\n\treturn Status.Failed(user)\n}\n\npub fn main() -> Int {\n\treturn 1\n}\n',
			));
			assert.equal(output.accepted, false);
			assertEntryNotEmitted(output, 'unimported nominal payload identity must not emit the rejected entry module');
			assert.ok(output.diagnostics.some(item =>
				item.sourcePath === 'src/main.virune'
				&& item.code === 'L1010'
				&& item.message === 'Unknown name Status.Failed'
			));
		});

		await t.test('generic enum remains unsupported rather than monomorphically guessed', async () => {
			const output = await kernel.compile(projectInput(
				'pub enum Box<T> {\n\tFull(T)\n}\n',
				'import { Box } from "./domain.virune"\n\npub fn main() -> Box<Int> {\n\treturn Box.Full(1)\n}\n',
			));
			assert.equal(output.accepted, false);
			assertEntryNotEmitted(output, 'generic enum guess must not emit the rejected entry module');
			assert.ok(output.diagnostics.some(item =>
				item.sourcePath === 'src/main.virune'
				&& item.code === 'L1010'
				&& item.message === 'Unknown name Box.Full'
			));
		});
	});
});

test('enum payload edits invalidate consumers even when the imported alias and caller are unchanged', async () => {
	await withGeneratedCompiler(async module => {
		const compiler = module as GeneratedCompiler & {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('enum-payload', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseModuleBodies: true, reuseUnchangedResult: true },
		);
		for (const [index, type] of ['String', 'Int', 'String', 'String'].entries()) {
			const input = { ...payloadAliasInput, sources: payloadAliasInput.sources.map(source =>
				source.path === 'src/domain.virune'
					? { ...source, text: source.text.replace('Failed(String)', 'Failed(' + type + ')') }
					: source) };
			const legacy = await compileWithLegacyKernel(input);
			const fresh = compileWithProjectCompilerBoundary(module, input);
			const checked = session.compile(input);
			assert.equal(legacy.accepted, type === 'String');
			assert.equal(fresh.accepted, legacy.accepted);
			assert.deepEqual({ ...checked, stats: fresh.stats }, fresh);
			if (index === 1) {
				assert.equal(checked.stats.reusedParsedModules, 1);
				assert.equal(checked.stats.reusedCheckedModules, 0);
				assert.deepEqual(checked.emittedModules, []);
				assert.deepEqual(checked.diagnostics.map(d => d.code), legacy.diagnostics.map(d => d.code));
			}
			if (index === 3) assert.equal(checked.stats.reusedEmittedModules, 2);
		}
	});
});

test('enum scope follows provider functions and derive-only revisions', async () => {
	await withGeneratedCompiler(async module => {
		const kernel = createSelfhostProjectKernel(module);
		const domain = 'pub enum Status {\n Pending\n Failed(String)\n}\n';
		for (const name of ['Status', 'S']) {
			const binding = name === 'Status' ? name : 'Status as S';
			const input = projectInput(
				domain + 'pub fn value() -> Status => Status.Failed("bad")\n',
				`import { ${binding}, value } from "./domain.virune"\npub fn main() -> ${name} => value()\n`,
			);
			const legacy = await compileWithLegacyKernel(input);
			const self = await kernel.compile(input);
			assert.equal(legacy.accepted, true);
			assert.deepEqual(self.diagnostics, legacy.diagnostics);
			assert.deepEqual(await executeKernelOutputWithNode(input, self), await executeKernelOutputWithNode(input, legacy));
		}
		const compiler = module as unknown as {
			parseFrontendContract: Parameters<typeof createFrontendParseSession>[1];
			compileProjectCheckedV3: Parameters<typeof createCheckedProjectSession>[1];
		};
		const session = createCheckedProjectSession(
			createFrontendParseSession('enum-equality', compiler.parseFrontendContract, () => {}),
			compiler.compileProjectCheckedV3,
			{ reuseModuleBodies: true, reuseUnchangedResult: true },
		);
		for (const [index, derives] of [true, false, true, true].entries()) {
			const input = projectInput(
				derives ? domain.replace('Status {', 'Status derives Eq {') : domain,
				'import { Status } from "./domain.virune"\npub fn main() -> Bool => Status.Pending == Status.Pending\n',
			);
			const legacy = await compileWithLegacyKernel(input);
			const fresh = compileWithProjectCompilerBoundary(module, input);
			const checked = session.compile(input);
			assert.equal(legacy.accepted, derives);
			assert.equal(fresh.accepted, derives);
			assert.deepEqual(projectCompilerResultToKernelOutput(fresh).diagnostics, legacy.diagnostics);
			if (!derives) {
				assert.equal(fresh.diagnostics[0]?.code, 'L2049');
				assert.equal(fresh.diagnostics[0]?.span.end.offset, legacy.diagnostics[0]!.span.end.offset + 1);
			}
			assert.deepEqual({ ...checked, stats: fresh.stats }, fresh);
			if (index === 1 || index === 2) {
				assert.equal(checked.stats.reusedParsedModules, 1);
				assert.equal(checked.stats.reusedCheckedModules, 0);
			}
			if (index === 3) assert.equal(checked.stats.reusedEmittedModules, 2);
		}
	});
});

test('function-only imports preserve nominal enum identity without a constructor binding', async () => {
	await withGeneratedCompiler(async module => {
		const kernel = createSelfhostProjectKernel(module);
		for (const derives of [false, true]) {
			const provider = `pub enum Status${derives ? ' derives Eq' : ''} {\n Pending\n Failed(String)\n}\npub fn value() -> Status => Status.Pending\n`;
			for (const distinct of [false, true]) {
				const source = 'import { value } from "./domain.virune"\n'
					+ (distinct ? 'import { value as other } from "./other.virune"\n' : '')
					+ `pub fn main() -> Bool => value() == ${distinct ? 'other' : 'value'}()\n`;
				const base = projectInput(provider, source);
				const input = distinct ? validateKernelInput({
					...base, sources: [...base.sources, { path: 'src/other.virune', text: provider }],
				}) : base;
				const legacy = await compileWithLegacyKernel(input);
				const self = await kernel.compile(input);
				assert.equal(legacy.accepted, derives && !distinct);
				assert.equal(self.accepted, legacy.accepted);
				if (legacy.accepted) {
					assert.deepEqual(await executeKernelOutputWithNode(input, self), await executeKernelOutputWithNode(input, legacy));
				} else {
					assert.deepEqual(self.emittedModules, []);
					assert.deepEqual(self.diagnostics.map(d => d.code), [distinct ? 'L2043' : 'L2049']);
					for (const output of [legacy, self]) {
						assert.equal(output.diagnostics[0]?.sourcePath, 'src/main.virune');
						assert.equal(output.diagnostics[0]?.span.start.offset, source.indexOf(distinct ? 'other()' : 'value()'));
					}
				}
			}
		}
	});
});

test('enum namespace properties retain source names when JavaScript bindings need escaping', async () => {
	await withGeneratedCompiler(async module => {
		const kernel = createSelfhostProjectKernel(module);
		for (const [binding, local, expression, tag, values] of [
			['Status', 'Status', 'class', 'class', []],
			['Status as switch', 'switch', 'default(42)', 'default', [42]],
			['Status as Alias', 'Alias', '__proto__', '__proto__', []],
		] as const) {
			const input = projectInput(
				'pub enum Status {\n class\n default(Int)\n __proto__\n}\n',
				`import { ${binding} } from "./domain.virune"\npub fn main() -> ${local} => ${local}.${expression}\n`,
			);
			const legacy = await compileWithLegacyKernel(input);
			const self = await kernel.compile(input);
			assert.equal(legacy.accepted, true, JSON.stringify(legacy.diagnostics));
			assert.equal(self.accepted, true, JSON.stringify(self.diagnostics));
			const actual = await executeKernelOutputWithNode(input, self);
			assert.deepEqual(actual.returnValue, { $tag: tag, $values: values });
			assert.deepEqual(actual, await executeKernelOutputWithNode(input, legacy));
		}
	});
});
