import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	benchmarkRevisions, benchmarkWorkloads, measureBenchmarkWorkload, validateFinalEmissionReuse, validateParserReuse, validateCheckerReuse, validateSelfhostWork,
} from './benchmark-selfhost-incremental.mjs';
import { runFixedSeedBootstrap } from './run-selfhost-fixed-seed-bootstrap.mjs';

// Separate, non-promotable evidence. The observation v1 reader/writer never uses it.
const claim = 'required-selfhost-incremental-performance-candidate';
const candidateSchemaVersion = 2;
const root = fileURLToPath(new URL('..', import.meta.url));
const outputDir = '.cache/selfhost-promotion-incremental-candidate';
const implementations = ['legacy', 'selfhost'];
const stageKeys = ['seedArtifactSha256', 'seedManifestSha256', 'inputSha256', 'normalizedSha256', 'payloadSha256'];
const workKeys = ['parsedModules', 'reusedParsedModules', 'checkedModules', 'reusedCheckedModules', 'emittedModules', 'reusedEmittedModules', 'invalidatedModules'];
const rowKeys = ['revision', 'sourceSha256', 'productSha256', 'freshProductSha256', 'accepted', 'diagnosticCount', 'stats', 'milliseconds', 'artifactSizeBytes', 'emittedSourcePaths'];
const rssScope = 'isolated-worker-including-compiler-load-and-fresh-parity-excluding-fixed-seed';
const sizeScope = 'workload-js-and-requested-source-map-utf8-bytes';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => sha(JSON.stringify(value));

function exact(value, keys, label) {
	assert(value !== null && typeof value === 'object' && !Array.isArray(value), label + ': expected object');
	assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), label + ': unknown or missing fields');
}
function validSha(value) {
	return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
}
function count(value, max = Number.MAX_SAFE_INTEGER) {
	return Number.isSafeInteger(value) && value >= 0 && value <= max;
}
function sampleCount(value) {
	assert(count(value, 10) && value > 0, 'samples must be 1–10');
	return value;
}

// expected must come from a trusted matched bootstrap invocation, not this report.
// legacyCompilerClosureSha256 binds the static Node ESM startup graph only;
// it is not complete runtime code/data provenance or formal promotion evidence.
export function validateCandidatePerformanceReport(report, expected) {
	exact(report, ['schemaVersion', 'claim', 'productionEligible', 'stage3', 'benchmarkSha256', 'legacyCompilerClosureSha256', 'nodeVersion', 'platform',
		'rssScope', 'sizeScope', 'samplesPerImplementation', 'workloads'], 'candidate');
	assert.equal(report.schemaVersion, candidateSchemaVersion, 'unknown incremental candidate schema');
	assert.equal(report.claim, claim, 'wrong incremental candidate claim');
	assert.equal(report.productionEligible, false, 'candidate is never promotion evidence');
	exact(expected?.stage3, stageKeys, 'expected matched Stage 3');
	exact(report.stage3, stageKeys, 'candidate Stage 3');
	for (const key of stageKeys) assert(validSha(expected.stage3[key]), 'unverified matched Stage 3 ' + key);
	assert.deepEqual(report.stage3, expected.stage3, 'stale or wrong Stage 3 identity');
	assert(validSha(expected.benchmarkSha256), 'missing benchmark identity');
	assert.equal(report.benchmarkSha256, expected.benchmarkSha256, 'stale benchmark identity');
	assert(validSha(expected.legacyCompilerClosureSha256), 'missing verified Legacy compiler closure');
	assert.equal(report.legacyCompilerClosureSha256, expected.legacyCompilerClosureSha256, 'stale or wrong Legacy compiler closure');
	assert.equal(report.nodeVersion, expected.nodeVersion, 'worker Node version mismatch');
	assert.equal(report.platform, expected.platform, 'worker platform mismatch');
	assert.equal(report.rssScope, rssScope);
	assert.equal(report.sizeScope, sizeScope);
	assert.equal(report.samplesPerImplementation, sampleCount(expected.samples), 'sample count mismatch');
	assert(Array.isArray(report.workloads) && report.workloads.length === benchmarkWorkloads.length, 'incomplete workload coverage');
	for (const [index, workload] of benchmarkWorkloads.entries()) {
		const entry = report.workloads[index];
		exact(entry, ['workload', 'samples'], 'workload');
		assert.equal(entry.workload, workload, 'wrong or out-of-order workload');
		const revisions = benchmarkRevisions(workload);
		const baselineProducts = new Map();
		assert(Array.isArray(entry.samples) && entry.samples.length === expected.samples, 'incomplete workload samples');
		for (const [index, sample] of entry.samples.entries()) {
			exact(sample, ['index', ...implementations, 'comparison'], 'sample');
			assert.equal(sample.index, index, 'duplicate or out-of-order sample');
			for (const implementation of implementations) {
				const measurement = sample[implementation];
				exact(measurement, ['peakRssKb', 'revisions'], 'worker measurement');
				assert(count(measurement.peakRssKb) && measurement.peakRssKb > 0, 'missing measured peak RSS');
				assert(Array.isArray(measurement.revisions) && measurement.revisions.length === revisions.length, 'incomplete revision sequence');
				let previous;
				for (const [i, revision] of revisions.entries()) {
					const row = measurement.revisions[i];
					exact(row, rowKeys, 'revision');
					assert.equal(row.revision, revision.name, 'wrong or out-of-order revision');
					assert.equal(row.sourceSha256, digest(revision.input), 'stale or wrong source revision');
					assert(validSha(row.productSha256) && row.productSha256 === row.freshProductSha256, 'fresh product mismatch');
					assert.equal(row.accepted, revision.accepted, 'wrong revision acceptance');
					assert(count(row.diagnosticCount) && (row.accepted || row.diagnosticCount > 0), 'invalid diagnostics count');
					assert(Number.isFinite(row.milliseconds) && row.milliseconds > 0, 'missing timing');
					assert(count(row.artifactSizeBytes) && (!row.accepted || row.artifactSizeBytes > 0), 'missing emitted artifact size');
					const sources = new Set(revision.input.sources.map(({ path }) => path));
					assert(Array.isArray(row.emittedSourcePaths) && row.emittedSourcePaths.every((path, i) =>
						sources.has(path) && (i === 0 || row.emittedSourcePaths[i - 1] < path)), 'invalid emitted source coverage');
					assert(row.artifactSizeBytes === 0 || row.emittedSourcePaths.length > 0, 'missing emitted source coverage');
					exact(row.stats, workKeys, 'work statistics');
					assert(workKeys.every(key => count(row.stats[key], Math.max(revision.input.sources.length, revisions[i - 1]?.input.sources.length ?? 0))), 'invalid work counters');
					const key = implementation + '/' + revision.name;
					const product = productIdentity(row);
					if (index === 0) baselineProducts.set(key, product);
					else assert.deepEqual(product, baselineProducts.get(key), 'revision product changed between samples');
					if (index > 0) {
						const first = entry.samples[0][implementation].revisions[i];
						assert.deepEqual(row.stats, first.stats, 'revision work changed between samples');
					}
					const entryChanged = i > 0 && revision.input.entryPath !== revisions[i - 1].input.entryPath;
					validateCacheProgress(row, previous, implementation, revision.input.sources.length, entryChanged);
					if (implementation === 'selfhost' && i > 0 && !entryChanged) {
						validateParserReuse(row.stats, revisions[i - 1].input, revision.input, revision.name);
						validateCheckerReuse(row.stats, revisions[i - 1], revision, previous.stats);
					}
					if (implementation === 'selfhost') {
						validateFinalEmissionReuse(row, previous, revision.input.sources.length, 'selfhost-checked');
					}
					previous = row;
				}
			}
			assert.deepEqual(sample.comparison, compareCandidateScopes(sample.legacy, sample.selfhost), 'incorrect comparison scope');
		}
	}
	return report;
}

// Fresh parity is checked within each compiler. Only compare timing between
// accepted, diagnostic-free runs that deliver the same set of source outputs.
export function compareCandidateScopes(legacy, selfhost) {
	return legacy.revisions.map((before, index) => {
		const after = selfhost.revisions[index];
		const reason = before.accepted !== after.accepted ? 'different-acceptance'
			: JSON.stringify(before.emittedSourcePaths) !== JSON.stringify(after.emittedSourcePaths) ? 'different-emitted-scope'
			: !before.accepted ? 'rejected-diagnostic-parity-not-compared-between-compilers'
			: before.diagnosticCount !== 0 || after.diagnosticCount !== 0 ? 'diagnostic-parity-not-compared-between-compilers'
			: null;
		return { revision: before.revision, comparable: reason === null, reason };
	});
}

function productIdentity(row) {
	return [row.productSha256, row.diagnosticCount, row.artifactSizeBytes, row.emittedSourcePaths];
}

function validateCacheProgress(row, previous, implementation, sources, entryChanged) {
	const stats = row.stats;
	if (implementation === 'selfhost') {
		assert.equal(stats.parsedModules + stats.reusedParsedModules, sources, 'incomplete Self-host parser accounting');
		validateSelfhostWork(stats, sources, row.accepted, row.revision);
		assert.equal(row.emittedSourcePaths.length, row.accepted ? sources : 0, 'inconsistent Self-host output');
	}
	const cold = row.revision === 'cold';
	if (cold || (implementation === 'selfhost' && entryChanged)) {
		const error = cold ? 'false cold reuse' : 'false reuse across Self-host entry restart';
		assert(stats.reusedParsedModules === 0 && stats.reusedCheckedModules === 0
			&& stats.reusedEmittedModules === 0 && stats.invalidatedModules === 0, error);
	} else if (row.revision.startsWith('unchanged')) {
		assert.equal(row.sourceSha256, previous.sourceSha256, 'unchanged revision modified source');
		assert.deepEqual(productIdentity(row), productIdentity(previous), 'unchanged revision modified product');
		assert(stats.reusedParsedModules > 0 && stats.reusedCheckedModules > 0, 'no unchanged work was reused');
	} else if (row.revision === 'implementation-edit') {
		assert.notEqual(row.productSha256, previous.productSha256, 'body edit did not change the product');
		assert(stats.reusedParsedModules > 0 && stats.checkedModules > 0, 'body edit did not recheck changed work and reuse prior work');
		if (implementation === 'selfhost') assert(stats.reusedCheckedModules > 0 && stats.reusedEmittedModules === 0, 'missing checker reuse or false final-emission reuse');
	} else if (row.revision.endsWith('signature-break') && implementation === 'selfhost') {
		assert(stats.checkedModules >= 2 && stats.invalidatedModules >= 2, 'signature edit did not invalidate provider and importer work');
	}
	if (implementation === 'legacy') {
		// Legacy may emit only a subset of the supplied modules, even on
		// failure. Each actual output is either newly emitted or reused.
		assert.equal(stats.emittedModules + stats.reusedEmittedModules,
			row.emittedSourcePaths.length, 'inconsistent Legacy emission coverage');
	}
}

function runWorker(implementation, workload, snapshot, execution) {
	const result = spawnSync(execution.execPath, [fileURLToPath(import.meta.url), '--worker'], {
		encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 90_000,
		cwd: execution.cwd, env: execution.env,
		input: JSON.stringify({ implementation, workload, snapshot }),
	});
	if (result.error || result.status !== 0) {
		throw new Error('candidate worker ' + implementation + '/' + workload + ' failed: ' + (result.error?.message ?? result.stderr.trim()));
	}
	const { invocation, ...measurement } = JSON.parse(result.stdout);
	assert.deepEqual(invocation, execution.identity, 'candidate worker execution context mismatch');
	return measurement;
}

async function measureWorker(request) {
	exact(request, ['implementation', 'workload', 'snapshot'], 'worker request');
	const { implementation, workload, snapshot } = request;
	assert(implementations.includes(implementation) && benchmarkWorkloads.includes(workload), 'unknown candidate worker selection');
	const revisions = benchmarkRevisions(workload);
	let loaded;
	try {
		if (implementation === 'selfhost') {
			exact(snapshot, ['path', 'sha256', 'payloadSha256'], 'matched artifact input');
			assert(validSha(snapshot.sha256) && validSha(snapshot.payloadSha256), 'missing matched artifact identity');
			const bytes = await readFile(snapshot.path);
			assert.equal(sha(bytes), snapshot.sha256, 'matched artifact file changed');
			const artifact = JSON.parse(bytes.toString('utf8'));
			assert.equal(artifact.sha256, snapshot.payloadSha256, 'wrong matched artifact payload');
			const { materializeBootstrapStageCompiler, verifyBootstrapStageArtifact } = await import('../packages/compiler/dist/src/selfhost/bootstrap-stage-loader.js');
			verifyBootstrapStageArtifact(artifact);
			loaded = await materializeBootstrapStageCompiler(artifact, resolve(snapshot.path, '..'));
		} else {
			assert.equal(snapshot, null, 'Legacy worker must not load a Self-host artifact');
		}
		const rows = await measureBenchmarkWorkload({
			mode: loaded ? 'selfhost-checked' : 'legacy', revisions, artifactEvidence: true,
			open: loaded?.openCheckedProjectSession, compileFresh: loaded?.compiler.compile,
		});
		// On Linux getrusage can retain the parent's resident footprint across
		// exec. VmHWM belongs to this worker's current address space.
		const status = readFileSync('/proc/self/status', 'utf8');
		const peakRssKb = Number(/^VmHWM:[ \t]+([0-9]+)[ \t]+kB$/mu.exec(status)?.[1]);
		assert(Number.isSafeInteger(peakRssKb) && peakRssKb > 0, 'missing Linux worker peak RSS');
		return { peakRssKb, revisions: rows, invocation: workerIdentity() };
	} finally {
		await loaded?.dispose();
	}
}

function workerIdentity() {
	return {
		nodeVersion: process.version, platform: process.platform + '-' + process.arch,
		nodeOptionsSha256: sha(process.env.NODE_OPTIONS ?? ''), execArgv: process.execArgv,
	};
}

// Do not alter inherited options. Fail closed rather than attest an ESM graph
// after an unmodeled preload/loader may have executed. Explicitly support the
// resolution options and a small set of ordinary non-executable Node flags.
function assertSupportedNodeOptions(options) {
	const tokens = options.trim() === '' ? [] : options.trim().split(/\s+/u);
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === '--no-addons' || token === '--enable-source-maps') continue;
		const option = /^(--conditions|-C|--max-old-space-size|--max-semi-space-size)(?:=(.+))?$/u.exec(token);
		assert(option, 'unsupported candidate NODE_OPTIONS: unverified execution flags');
		const value = option[2] ?? tokens[++i] ?? '';
		const valid = option[1] === '--conditions' || option[1] === '-C' ? /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u : /^[0-9]+$/u;
		assert(valid.test(value), 'unsupported candidate NODE_OPTIONS value');
	}
}

function candidateExecution(env = process.env) {
	const snapshot = { ...env };
	assertSupportedNodeOptions(snapshot.NODE_OPTIONS ?? '');
	return {
		execPath: process.execPath, cwd: process.cwd(), env: snapshot,
		identity: { ...workerIdentity(), nodeOptionsSha256: sha(snapshot.NODE_OPTIONS ?? ''), execArgv: [] },
	};
}

const legacyClosureProbe = fileURLToPath(new URL('./selfhost-promotion-legacy-candidate-closure.mjs', import.meta.url));

// The existing bundled closure is only an independent static-scope guard.
// The identity covers the observed Node ESM startup graph (edges and source bytes).
// It does not attest arbitrary runtime module loads, external inputs, or environment
// state accessed when compiler functions run. It is not formal promotion evidence.
// The probe runs in a separate, unmeasured process; worker RSS is unaffected.
export async function hashLegacyCandidateCompiler(repositoryRoot = root, execution = candidateExecution()) {
	assertSupportedNodeOptions(execution.env.NODE_OPTIONS ?? '');
	const { hashBundledRuntimeClosure } = await import('./selfhost-promotion-host-contract.mjs');
	const closure = await hashBundledRuntimeClosure({
		repositoryRoot,
		entryPoint: 'packages/compiler/dist/src/project/incremental.js',
		claim: 'legacy-incremental-candidate-static-scope-v1',
	});
	assert(closure.manifest.inputs.every(file => file.imports.every(item => item.kind === 'import-statement')),
		'candidate Legacy closure requires exclusively static ESM imports');
	// createRequire can load an unenumerated payload through an ordinary
	// function call. Exclude the module-loader builtin from this static scope.
	assert(closure.manifest.inputs.every(file => file.imports.every(item => !item.external || (item.path !== 'node:module' && item.path !== 'module'))),
		'unsupported Legacy module-loader builtin in static ESM scope');
	const probe = spawnSync(execution.execPath, [legacyClosureProbe, resolve(repositoryRoot)], {
		encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 90_000,
		cwd: execution.cwd, env: execution.env,
	});
	if (probe.error || probe.status !== 0) {
		throw new Error('candidate Legacy Node closure probe failed: ' + (probe.error?.message ?? probe.stderr.trim()));
	}
	const observed = JSON.parse(probe.stdout);
	exact(observed, ['version', 'claim', 'entries', 'nodeVersion', 'platform', 'nodeOptionsSha256', 'files', 'edges'], 'Legacy Node closure');
	assert.equal(observed.version, 1, 'unknown Legacy Node closure version');
	assert.equal(observed.claim, 'legacy-incremental-candidate-static-node-esm-startup-v1', 'wrong Legacy Node closure claim');
	assert.deepEqual(observed.entries, ['packages/compiler/dist/src/project/project.js', 'packages/compiler/dist/src/project/incremental.js'], 'wrong Legacy Node entry points');
	assert(Array.isArray(observed.edges) && observed.edges.length >= observed.entries.length, 'missing Legacy Node resolution edges');
	assert.equal(observed.nodeVersion, execution.identity.nodeVersion, 'Legacy closure Node version mismatch');
	assert.equal(observed.platform, execution.identity.platform, 'Legacy closure platform mismatch');
	assert.equal(observed.nodeOptionsSha256, execution.identity.nodeOptionsSha256, 'Legacy closure NODE_OPTIONS mismatch');
	const fileIdentity = ({ path, bytes, sha256 }) => [path, bytes, sha256];
	assert.deepEqual(observed.files.map(fileIdentity), closure.manifest.inputs.map(fileIdentity),
		'Legacy Node execution closure differs from bundled static scope');
	return digest(observed);
}

async function benchmarkIdentity() {
	const sources = [
		import.meta.url, './benchmark-selfhost-incremental.mjs', './selfhost-promotion-host-contract.mjs',
		'./selfhost-promotion-legacy-candidate-closure.mjs', './run-selfhost-fixed-seed-bootstrap.mjs', './verify-selfhost-seed.mjs',
	];
	return digest(await Promise.all(sources.map(async path => sha(await readFile(new URL(path, import.meta.url))))));
}

export async function runIncrementalCandidateCommand(args) {
	assert(process.platform === 'linux', 'candidate peak RSS is defined for Linux workers');
	const options = new Map();
	for (const arg of args) {
		const match = /^--(artifact|samples|output)=([^\r\n]+)$/u.exec(arg);
		assert(match && !options.has(match[1]), 'invalid or duplicate incremental candidate option');
		options.set(match[1], match[2]);
	}
	assert(options.has('artifact'), '--artifact=<verified fixed Seed tarball> is required');
	const samples = sampleCount(options.has('samples') ? Number(options.get('samples')) : 3);
	const output = options.get('output') ?? 'candidate.json';
	assert(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.json$/u.test(output), 'candidate output must be a .json filename');
	const directory = join(root, outputDir);
	await mkdir(directory, { recursive: true });
	const temp = await mkdtemp(join(directory, 'run-'));
	try {
		const execution = candidateExecution();
		const expected = {
			benchmarkSha256: await benchmarkIdentity(),
			legacyCompilerClosureSha256: await hashLegacyCandidateCompiler(root, execution),
			nodeVersion: execution.identity.nodeVersion, platform: execution.identity.platform, samples,
		};
		let report;
		const bootstrap = await runFixedSeedBootstrap({
			repositoryRoot: root, projectPath: join(root, 'selfhost/mvp'),
			artifactPath: resolve(options.get('artifact')), temporaryRoot: temp,
			onMatchedStage3: async (_session, identity, runtime) => {
				expected.stage3 = identity;
				const bytes = JSON.stringify(runtime);
				const snapshot = { path: join(temp, 'stage3.json'), sha256: sha(bytes), payloadSha256: identity.payloadSha256 };
				await writeFile(snapshot.path, bytes, { flag: 'wx' });
				const workloads = benchmarkWorkloads.map(workload => ({
					workload,
					samples: Array.from({ length: samples }, (_, index) => {
						const order = index % 2 === 0 ? implementations : [...implementations].reverse();
						const measurements = Object.fromEntries(order.map(mode => [mode, runWorker(mode, workload, mode === 'selfhost' ? snapshot : null, execution)]));
						const { legacy, selfhost } = measurements;
						return { index, legacy, selfhost, comparison: compareCandidateScopes(legacy, selfhost) };
					}),
				}));
				report = {
					schemaVersion: candidateSchemaVersion, claim, productionEligible: false,
					stage3: identity, benchmarkSha256: expected.benchmarkSha256,
					legacyCompilerClosureSha256: expected.legacyCompilerClosureSha256,
					nodeVersion: expected.nodeVersion, platform: expected.platform, rssScope, sizeScope,
					samplesPerImplementation: samples, workloads,
				};
			},
		});
		assert(bootstrap.status === 'match' && report, 'missing verified matched Stage 3 candidate evidence');
		// The Legacy startup graph must match before and after measurements.
		// Measure in an isolated, immutable build; runtime inputs are not attested.
		assert.equal(await hashLegacyCandidateCompiler(root, execution), expected.legacyCompilerClosureSha256,
			'Legacy compiler closure changed during candidate measurement');
		assert.equal(await benchmarkIdentity(), expected.benchmarkSha256, 'candidate benchmark sources changed during measurement');
		validateCandidatePerformanceReport(report, expected);
		const serialized = JSON.stringify(report);
		const finished = join(temp, 'report.json');
		await writeFile(finished, serialized, { flag: 'wx' });
		await link(finished, join(directory, output)); // Publish atomically; never overwrite an old report.
		console.log(JSON.stringify({ output: outputDir + '/' + output, evidenceSha256: sha(serialized), productionEligible: false }));
		return report;
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	assert.deepEqual(process.argv.slice(2), ['--worker'], 'candidate must be invoked through the performance runner');
	console.log(JSON.stringify(await measureWorker(JSON.parse(readFileSync(0, 'utf8')))));
}
