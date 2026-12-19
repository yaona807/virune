import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
	createEvidence,
	legacyBuildModules,
	main,
	parseArguments,
	runFixedSeedBootstrap,
	summarizeDifferences,
} from './run-selfhost-fixed-seed-bootstrap.mjs';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const SEED = '69c9d54a925377a2331ba39a229ab5809d946eef54bc43a5f14601eafd87d7b4';
const input = {
	contractVersion: '1',
	languageVersion: '1.0',
	platform: 'node',
	entryPath: 'src/main.virune',
	sources: [{ path: 'src/main.virune', text: 'fn main() -> Int { return 1 }' }],
	interopManifest: { version: '1', modules: [] },
	emit: { target: 'es2022', sourceMap: false, sourcesContent: true },
};

async function writeSeedManifest(root) {
	const path = join(root, '.github/self-hosting/stage0-seed.json');
	await mkdir(join(root, '.github/self-hosting'), { recursive: true });
	await writeFile(path, JSON.stringify({
		viruneVersion: '1.0.0',
		artifact: { sha256: SEED },
		baselines: { runtimeAbi: '2', interopAbi: '2' },
	}), 'utf8');
}

function stage1Build() {
	return {
		root: '/repo/selfhost/mvp',
		config: { languageVersion: '1.0', platform: 'node', target: 'es2022', sourceMap: false, sourcesContent: true },
		diagnostics: [],
		modules: [{
			source: { path: '/repo/selfhost/mvp/src/main.virune', text: 'x' },
			diagnostics: [],
			outputPath: '/repo/selfhost/mvp/dist/main.js',
			output: { code: 'export function compileMvp() {}\n', map: '{}' },
		}],
	};
}

function stageResult(code = 'export function compileMvp() {}\n') {
	return {
		accepted: true,
		diagnostics: [],
		emittedModules: [{
			sourcePath: 'src/main.virune',
			outputPath: 'dist/main.js',
			code,
			sourceMap: '{}',
		}],
	};
}

function fakeNormalizer(value) {
	const modules = value.modules.map(module => ({ ...module, path: module.path.replace('/repo/selfhost/mvp/', '') }));
	const artifact = { modules };
	const serialized = JSON.stringify(artifact);
	return { artifact, serialized, sha256: createHash('sha256').update(serialized).digest('hex') };
}

function dependencies({
	transitionEqual = true,
	fixedPointEqual = true,
	stage3Error = null,
} = {}) {
	let diffCall = 0;
	return {
		kernelInputFromProjectBuild: () => input,
		normalizeBootstrapArtifact: fakeNormalizer,
		extractGeneratedModuleExports: () => ['compileMvp'],
		snapshotProjectBuild: () => ({ artifact: { modules: [{ path: 'dist/main.js', code: 'x' }] }, sha256: A }),
		materializeBootstrapCompilerCandidate: async () => '/repo/.cache/candidate',
		loadBootstrapCompilerCandidate: async () => ({ compileMvp() {}, projectCompilerCapability() {}, compileProjectMvp() {} }),
		hasSelfhostProjectCompilerExports: () => true,
		readProjectCompilerCapability: () => ({ contractVersion: '1', ready: true, requestSchema: 'x', resultSchema: 'y', blockers: [] }),
		compileWithProjectCompilerBoundary: () => stageResult(),
		diffBootstrapArtifacts: (left, right) => {
			diffCall += 1;
			const equal = diffCall === 1 ? transitionEqual : fixedPointEqual;
			return {
				equal,
				beforeSha256: left.sha256,
				afterSha256: right.sha256,
				changes: equal ? [] : [
					{ section: 'modules', path: 'modules[0].code', before: 'a', after: 'b' },
					{ section: 'moduleOrder', path: 'moduleOrder[0]', before: 'a', after: 'b' },
				],
			};
		},
		stageArtifact: () => ({ sha256: B }),
		materializeBootstrapStageCompiler: async () => ({
			compiler: {
				compile: () => {
					if (stage3Error !== null) throw new Error(stage3Error);
					return stageResult();
				},
			},
			dispose: async () => {},
		}),
	};
}

test('runner uses the verified artifact and proves the Stage 2/Stage 3 fixed point', async () => {
	const root = await mkdtemp(join(tmpdir(), 'virune-fixed-seed-run-'));
	let disposed = false;
	const progress = [];
	try {
		await writeSeedManifest(root);
		const evidence = await runFixedSeedBootstrap({
			repositoryRoot: root,
			projectPath: '/repo/selfhost/mvp',
			artifactPath: join(root, '.cache/seed.tgz'),
			temporaryRoot: join(root, '.cache/fixed-seed'),
			dependencies: dependencies(),
			seedVerifier: async () => ({ passed: true, sha256: SEED, artifact: join(root, '.cache/seed.tgz') }),
			seedCompilerLoader: async () => ({
				module: { buildProject: async () => stage1Build() },
				dispose: async () => { disposed = true; },
			}),
			onProgress: async event => { progress.push(event.phase); },
		});
		assert.equal(disposed, true);
		assert.equal(evidence.stage0Source, 'fixed-seed-artifact');
		assert.equal(evidence.status, 'match');
		assert.equal(evidence.equivalent, true);
		assert.equal(evidence.fixedPoint.equivalent, true);
		assert.equal(evidence.seed.verified, true);
		assert.deepEqual(progress, [
			'seed-verification-start',
			'seed-verification-complete',
			'seed-load-start',
			'seed-load-complete',
			'stage1-start',
			'stage1-complete',
			'stage2-start',
			'stage2-complete',
			'stage3-start',
			'stage3-complete',
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('the optional runtime probe binds the actual Stage 3 result and the full build input', async t => {
	const root = await mkdtemp(join(tmpdir(), 'virune-stage3-probe-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await writeSeedManifest(root);
	const hash = value => createHash('sha256').update(value).digest('hex');
	const buildInput = structuredClone(input);
	const stage2 = { ...stageResult(), dependencies: ['helper'] };
	const stage3 = structuredClone(stage2);
	const freshResult = stageResult('export function freshProbe() {}\n');
	const disposed = [];
	const run = (onMatchedStage3, options) => runFixedSeedBootstrap({
		repositoryRoot: root, projectPath: root, temporaryRoot: root,
		seedVerifier: async () => ({ passed: true, sha256: SEED, artifact: 'seed.tgz' }),
		seedCompilerLoader: async () => ({ module: { buildProject: stage1Build }, dispose() {} }),
		dependencies: {
			...dependencies(options),
			materializeBootstrapCompilerCandidate: async () => join(root, 'candidate'),
			kernelInputFromProjectBuild: () => buildInput,
			compileWithProjectCompilerBoundary: () => stage2,
			stageArtifact: (stage, result) => {
				const serializedPayload = JSON.stringify(result);
				return { stage, result, serializedPayload, sha256: hash(serializedPayload) };
			},
			materializeBootstrapStageCompiler: async artifact => ({
				openCheckedProjectSession: () => artifact,
				compiler: { compile: () => artifact.result === stage3 ? freshResult : stage3 },
				dispose: () => disposed.push(artifact.result),
			}),
		},
		onMatchedStage3,
	});
	const control = await run();
	assert.equal(disposed.length, 1);
	const observed = [];
	let detached;
	const probe = ({ openCheckedProjectSession, compileFresh }, identity) => {
		const artifact = openCheckedProjectSession();
		assert.equal(artifact.stage, 'stage2');
		assert.equal(artifact.result, stage3);
		assert.equal(compileFresh(buildInput), freshResult);
		detached = compileFresh;
		assert.equal(identity.seedArtifactSha256, SEED);
		assert.equal(identity.seedManifestSha256, control.seed.manifestSha256);
		assert.equal(identity.inputSha256, hash(JSON.stringify(buildInput)));
		assert.equal(identity.normalizedSha256, control.stage3.sha256);
		assert.equal(identity.payloadSha256, hash(JSON.stringify(stage3)));
		observed.push(identity);
	};
	assert.deepEqual(await run(probe), control);
	assert.throws(() => detached(buildInput), /disposed/u);
	assert.equal(disposed[1], stage3);
	assert.equal(disposed[2], stage2);
	buildInput.emit.sourceMap = true;
	await run(probe);
	assert.notEqual(observed[0].inputSha256, observed[1].inputSha256);
	assert.equal((await run(probe, { fixedPointEqual: false })).status, 'mismatch');
	const beforeRejection = disposed.length;
	await assert.rejects(run(async ({ compileFresh }) => {
		detached = compileFresh;
		await Promise.resolve();
		assert.equal(disposed.length, beforeRejection);
		assert.equal(compileFresh(buildInput), freshResult);
		throw new Error('probe failed');
	}), /probe failed/u);
	assert.deepEqual(disposed.slice(beforeRejection), [stage3, stage2]);
	assert.throws(() => detached(buildInput), /disposed/u);

	// Dropping a dependency is invisible to the normalized module comparison.
	stage3.dependencies = [];
	assert.equal((await run()).status, 'match');
	await assert.rejects(run(probe), /runtime payloads differ/u);
	assert.equal(observed.length, 2);
});

test('Seed transition mismatch is preserved without invalidating a converged fixed point', () => {
	const stage1 = { sha256: A, artifact: { modules: [{}] } };
	const stage2 = { sha256: B, artifact: { modules: [{}] } };
	const stage3 = { sha256: B, artifact: { modules: [{}] } };
	const evidence = createEvidence({
		seed: { artifactSha256: A, manifestSha256: C },
		stage1,
		stage2,
		stage3,
		transitionDiff: {
			equal: false,
			changes: [
				{ section: 'modules', path: 'modules[0].code', before: 'a', after: 'b' },
				{ section: 'moduleOrder', path: 'moduleOrder[0]', before: 'a', after: 'b' },
			],
		},
		fixedPointDiff: { equal: true, changes: [] },
		capability: { ready: true },
	});
	assert.equal(evidence.productionEligible, false);
	assert.equal(evidence.status, 'match');
	assert.equal(evidence.transition.equivalent, false);
	assert.equal(evidence.transition.differenceCount, 2);
	assert.deepEqual(evidence.transition.differenceSummary.byField, { code: 1, path: 1 });
	assert.equal(evidence.fixedPoint.equivalent, true);
});

test('Stage 2 execution failure is blocked while retaining transition evidence', () => {
	const evidence = createEvidence({
		seed: { artifactSha256: A, manifestSha256: C },
		stage1: { sha256: A, artifact: { modules: [{}] } },
		stage2: { sha256: B, artifact: { modules: [{}] } },
		transitionDiff: { equal: false, changes: [{ section: 'modules', path: 'modules[0].code', before: 'a', after: 'b' }] },
		capability: { ready: true },
		stage3Error: 'List is not defined',
	});
	assert.equal(evidence.status, 'blocked');
	assert.equal(evidence.fixedPoint.attempted, true);
	assert.match(evidence.fixedPoint.error, /List is not defined/u);
	assert.equal(evidence.transition.differenceCount, 1);
});

test('difference summaries classify every change instead of only stored samples', () => {
	const summary = summarizeDifferences([
		{ section: 'modules', path: 'modules[0].code' },
		{ section: 'modules', path: 'modules[0].sourceMap.sources[0]' },
		{ section: 'moduleOrder', path: 'moduleOrder[0]' },
		{ section: 'metadata', path: 'metadata.target' },
	]);
	assert.deepEqual(summary, {
		total: 4,
		bySection: { metadata: 1, moduleOrder: 1, modules: 2 },
		byField: { code: 1, metadata: 1, path: 1, sourceMap: 1 },
	});
});

test('fixed-point mismatch remains non-promotable', () => {
	const evidence = createEvidence({
		seed: { artifactSha256: A, manifestSha256: C },
		stage1: { sha256: A, artifact: { modules: [{}] } },
		stage2: { sha256: B, artifact: { modules: [{}] } },
		stage3: { sha256: C, artifact: { modules: [{}] } },
		transitionDiff: { equal: false, changes: [] },
		fixedPointDiff: { equal: false, changes: [{ section: 'modules', path: 'modules[0].code', before: 'a', after: 'b' }] },
		capability: { ready: true },
	});
	assert.equal(evidence.productionEligible, false);
	assert.equal(evidence.status, 'mismatch');
	assert.equal(evidence.fixedPoint.differenceCount, 1);
});

test('failed fixed Seed project build cannot be treated as Stage 1', () => {
	const build = stage1Build();
	build.diagnostics.push({ severity: 'error', code: 'E1' });
	assert.throws(() => legacyBuildModules(build), /Fixed Seed project build failed/u);
});

test('CLI parsing is bounded and rejects duplicate options', () => {
	assert.deepEqual(parseArguments(['--json', '--project=selfhost/mvp']), {
		help: false,
		json: true,
		artifact: null,
		output: '.cache/selfhost/fixed-seed-bootstrap.json',
		project: 'selfhost/mvp',
		temporaryRoot: '.cache/selfhost/fixed-seed-bootstrap',
	});
	assert.throws(() => parseArguments(['--json', '--json']), /Duplicate option/u);
	assert.throws(() => parseArguments(['--wat']), /Unknown argument/u);
	assert.equal(parseArguments(['--stage3-witness=.cache/witness.json']).stage3Witness, '.cache/witness.json');
	assert.throws(() => parseArguments(['--stage3-witness=a', '--stage3-witness=b']), /Duplicate option/u);
	assert.throws(() => parseArguments(['--stage3-witness=a', '--diagnostic-stage3-witness=b']), /Cannot combine/u);
});

test('main writes blocked fixed-point evidence and progress before failing', async () => {
	const root = await mkdtemp(join(tmpdir(), 'virune-fixed-seed-bootstrap-'));
	try {
		await writeSeedManifest(root);
		await assert.rejects(() => main(['--output=.cache/report.json'], {
			repositoryRoot: root,
			dependencies: dependencies(),
			seedVerifier: async () => { throw new Error('seed unavailable'); },
		}), /fixed point/u);
		const report = JSON.parse(await readFile(join(root, '.cache/report.json'), 'utf8'));
		assert.equal(report.claim, 'fixed-seed-bootstrap-fixed-point');
		assert.equal(report.status, 'blocked');
		assert.match(report.error, /seed unavailable/u);
		const progress = JSON.parse(await readFile(join(root, '.cache/report.progress.json'), 'utf8'));
		assert.equal(progress.claim, 'fixed-seed-bootstrap-progress');
		assert.equal(progress.productionEligible, false);
		assert.equal(progress.status, 'blocked');
		assert.equal(progress.phase, 'bootstrap-complete');
		assert.deepEqual(progress.checkpoints.map(checkpoint => checkpoint.phase), [
			'bootstrap-start',
			'seed-verification-start',
			'bootstrap-complete',
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('optional CLI witness binds the exact matched Stage 3 runtime without changing bootstrap evidence', async t => {
	const root = await mkdtemp(join(tmpdir(), 'virune-stage3-witness-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await writeSeedManifest(root);
	const hash = value => createHash('sha256').update(value).digest('hex');
	const stage2 = { ...stageResult(), dependencies: ['helper'] };
	let stage3 = structuredClone(stage2);
	let failRequiredCleanup = false;
	const run = (...args) => main(['--output=.cache/report.json', ...args], {
		repositoryRoot: root,
		now: () => Date.UTC(2026, 11, 19),
		seedVerifier: async () => ({ passed: true, sha256: SEED, artifact: 'seed.tgz' }),
		seedCompilerLoader: async () => ({ module: { buildProject: stage1Build }, dispose() {
			if (failRequiredCleanup) throw new Error('Seed cleanup failed');
		} }),
		dependencies: {
			...dependencies(),
			materializeBootstrapCompilerCandidate: async () => join(root, 'candidate'),
			compileWithProjectCompilerBoundary: () => stage2,
			stageArtifact: (_stage, result) => {
				const serializedPayload = JSON.stringify(result);
				return { serializedPayload, sha256: hash(serializedPayload) };
			},
			materializeBootstrapStageCompiler: async () => ({
				compiler: { compile: () => stage3 }, dispose() {},
			}),
		},
	});
	const control = await run();
	const bootstrapPath = join(root, '.cache/report.json');
	const witnessPath = join(root, '.cache/witness.json');
	const controlBytes = await readFile(bootstrapPath, 'utf8');
	const progressPath = join(root, '.cache/report.progress.json');
	const controlProgress = await readFile(progressPath, 'utf8');
	await assert.rejects(() => readFile(witnessPath), { code: 'ENOENT' });
	assert.deepEqual(await run('--stage3-witness=.cache/witness.json'), control);
	assert.equal(await readFile(bootstrapPath, 'utf8'), controlBytes);
	const witnessBytes = await readFile(witnessPath, 'utf8');
	assert.deepEqual(JSON.parse(witnessBytes), {
		schemaVersion: 1,
		claim: 'fixed-seed-matched-stage3-runtime-identity',
		productionEligible: false,
		stage3: {
			seedArtifactSha256: SEED,
			seedManifestSha256: control.seed.manifestSha256,
			inputSha256: hash(JSON.stringify(input)),
			normalizedSha256: control.stage3.sha256,
			payloadSha256: hash(JSON.stringify(stage3)),
		},
	});
	const diagnosticPath = join(root, '.cache/diagnostic-witness.json');
	assert.deepEqual(await run('--diagnostic-stage3-witness=.cache/diagnostic-witness.json'), control);
	assert.equal(await readFile(diagnosticPath, 'utf8'), witnessBytes);
	assert.equal((await stat(diagnosticPath + '.ready')).isDirectory(), true);
	await assert.rejects(() => stat(witnessPath + '.ready'), { code: 'ENOENT' });
	assert.equal(await readFile(bootstrapPath, 'utf8'), controlBytes);
	assert.equal(await readFile(progressPath, 'utf8'), controlProgress);
	// Use distinct but valid JSON bytes so any rewriting is detectable.
	const previousBootstrap = controlBytes + '\n';
	const previousProgress = (await readFile(progressPath, 'utf8')) + '\n';
	await writeFile(bootstrapPath, previousBootstrap, 'utf8');
	await writeFile(progressPath, previousProgress, 'utf8');
	await assert.rejects(run('--stage3-witness=.cache/witness.json'), {
		code: 'EEXIST', message: /Stage 3 witness already exists/u,
	});
	assert.equal(await readFile(bootstrapPath, 'utf8'), previousBootstrap);
	assert.equal(await readFile(progressPath, 'utf8'), previousProgress);
	assert.equal(await readFile(witnessPath, 'utf8'), witnessBytes);
	for (const path of ['.cache/report.json', '.cache/report.progress.json']) {
		await assert.rejects(run('--stage3-witness=' + path), /must not overwrite bootstrap or progress evidence/u);
	}
	stage3 = { ...stage3, dependencies: [] };
	await assert.rejects(run('--stage3-witness=.cache/rejected.json'), /fixed point/u);
	assert.match(JSON.parse(await readFile(bootstrapPath, 'utf8')).error, /runtime payloads differ/u);
	await assert.rejects(() => readFile(join(root, '.cache/rejected.json')), { code: 'ENOENT' });
	const warning = t.mock.method(console, 'error', () => {});
	assert.deepEqual(await run('--diagnostic-stage3-witness=.cache/rejected.json'), control);
	assert.equal(await readFile(bootstrapPath, 'utf8'), controlBytes);
	assert.equal(await readFile(progressPath, 'utf8'), controlProgress);
	await assert.rejects(() => readFile(join(root, '.cache/rejected.json')), { code: 'ENOENT' });
	await assert.rejects(() => stat(join(root, '.cache/rejected.json.ready')), { code: 'ENOENT' });
	assert.match(warning.mock.calls[0].arguments[0], /witness unavailable: .*runtime payloads differ/u);

	stage3 = structuredClone(stage2);
	failRequiredCleanup = true;
	await assert.rejects(run('--diagnostic-stage3-witness=.cache/cleanup-failed.json'), /fixed point/u);
	assert.match(JSON.parse(await readFile(bootstrapPath, 'utf8')).error, /Seed cleanup failed/u);
	await assert.rejects(() => readFile(join(root, '.cache/cleanup-failed.json')), { code: 'ENOENT' });
});

test('blocked Stage 2 evidence keeps actionable diagnostics without dumping the full list', async () => {
	const root = await mkdtemp(join(tmpdir(), 'virune-fixed-seed-stage2-diagnostics-'));
	try {
		await writeSeedManifest(root);
		const diagnostics = [
			{ severity: 'warning', code: 'W0001', message: 'unrelated warning' },
			{
				severity: 'error',
				code: 'L2014',
				sourcePath: 'src/project-compiler-contract.virune',
				span: { start: { line: 1678, column: 6 } },
				message: 'Type Binding has no field name',
			},
			{ severity: 'error', code: 'L2041', message: 'first line\nsecond line' },
			{ severity: 'error', code: 'L2040', message: 'x'.repeat(1000) },
			{ severity: 'error', code: 'L9999', message: 'not shown' },
		];
		await assert.rejects(() => main(['--output=.cache/report.json'], {
			repositoryRoot: root,
			dependencies: {
				...dependencies(),
				compileWithProjectCompilerBoundary: () => ({ accepted: false, diagnostics, emittedModules: [] }),
			},
			seedVerifier: async () => ({ passed: true, sha256: SEED, artifact: join(root, '.cache/seed.tgz') }),
			seedCompilerLoader: async () => ({
				module: { buildProject: async () => stage1Build() },
				dispose: async () => {},
			}),
		}), /fixed point/u);
		const report = JSON.parse(await readFile(join(root, '.cache/report.json'), 'utf8'));
		assert.equal(report.status, 'blocked');
		assert.equal(report.equivalent, false);
		assert.match(report.error, /Stage 2 project compilation was rejected/u);
		assert.ok(report.error.includes('L2014 "src/project-compiler-contract.virune":1678:6 "Type Binding has no field name"'));
		assert.ok(report.error.includes('first line\\nsecond line'));
		assert.ok(!report.error.includes('\n'));
		assert.match(report.error, /1 more/u);
		assert.doesNotMatch(report.error, /W0001|L9999/u);
		assert.ok(report.error.length < 450);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
