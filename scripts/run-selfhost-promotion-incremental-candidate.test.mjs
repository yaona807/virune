import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { benchmarkRevisions, benchmarkWorkloads } from './benchmark-selfhost-incremental.mjs';
import { compareCandidateScopes, validateCandidatePerformanceReport } from './run-selfhost-promotion-incremental-candidate.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const expected = {
	stage3: {
		seedArtifactSha256: '1'.repeat(64), seedManifestSha256: '2'.repeat(64), inputSha256: '3'.repeat(64),
		normalizedSha256: '4'.repeat(64), payloadSha256: '5'.repeat(64),
	},
	benchmarkSha256: '6'.repeat(64), legacyCompilerClosureSha256: '7'.repeat(64), nodeVersion: process.version,
	platform: 'linux-x64', samples: 1,
};
function fixture() {
	return {
		schemaVersion: 2, claim: 'required-selfhost-incremental-performance-candidate', productionEligible: false,
		stage3: { ...expected.stage3 }, benchmarkSha256: expected.benchmarkSha256,
		legacyCompilerClosureSha256: expected.legacyCompilerClosureSha256,
		nodeVersion: expected.nodeVersion, platform: expected.platform,
		rssScope: 'isolated-worker-including-compiler-load-and-fresh-parity-excluding-fixed-seed',
		sizeScope: 'workload-js-and-requested-source-map-utf8-bytes', samplesPerImplementation: 1,
		workloads: benchmarkWorkloads.map(workload => {
			const revisions = benchmarkRevisions(workload).map(({ name, input, accepted }) => {
				const sourceSha256 = digest(input);
				const productSha256 = digest({ sourceSha256, accepted });
				const reusable = name.startsWith('unchanged') || name === 'implementation-edit' ? 1 : 0;
				return {
					revision: name, sourceSha256, productSha256, freshProductSha256: productSha256,
					accepted, diagnosticCount: accepted ? 0 : 1, milliseconds: 1, artifactSizeBytes: accepted ? 100 : 0,
					emittedSourcePaths: accepted ? input.sources.map(({ path }) => path).sort() : [],
					stats: {
						parsedModules: input.sources.length - reusable, reusedParsedModules: reusable,
						checkedModules: accepted ? input.sources.length - reusable : name.endsWith('signature-break') ? 2 : 1, reusedCheckedModules: reusable,
						emittedModules: accepted ? input.sources.length : 0, reusedEmittedModules: 0,
						invalidatedModules: name.endsWith('signature-break') ? 2 : 0,
					},
				};
			});
			const worker = { peakRssKb: 8000, revisions };
			const legacy = structuredClone(worker);
			const inputs = benchmarkRevisions(workload).map(item => item.input);
			for (const [index, row] of revisions.entries()) {
				const before = inputs[index - 1];
				const current = inputs[index];
				if (before?.entryPath !== current.entryPath) continue;
				const hits = current.sources.filter(source => before.sources.some(
					old => old.path === source.path && old.text === source.text)).length;
				row.stats.reusedParsedModules = hits;
				row.stats.parsedModules = current.sources.length - hits;
				if (row.sourceSha256 === revisions[index - 1].sourceSha256) {
					row.stats.checkedModules = 0;
					row.stats.reusedCheckedModules = current.sources.length;
					row.stats.emittedModules = 0;
					row.stats.reusedEmittedModules = current.sources.length;
				}
				if (row.accepted && revisions[index - 1].accepted) {
					const shared = current.sources.filter(source => before.sources.some(old => old.path === source.path));
					row.stats.invalidatedModules = shared.length - row.stats.reusedCheckedModules;
				}
			}
			return { workload, samples: [{ index: 0, legacy, selfhost: worker, comparison: compareCandidateScopes(legacy, worker) }] };
		}),
	};
}
function selfhostRows(report) { return report.workloads[0].samples[0].selfhost.revisions; }

test('new candidate preserves all checked workloads and cannot claim promotion acceptance', () => {
	const report = fixture();
	assert.equal(validateCandidatePerformanceReport(report, expected), report);
	assert.throws(() => validateCandidatePerformanceReport({ ...report, productionEligible: true }, expected), /never promotion evidence/u);
	assert.throws(() => validateCandidatePerformanceReport({ ...report, status: 'passed' }, expected), /unknown or missing/u);
	assert.throws(() => validateCandidatePerformanceReport({ ...report, schemaVersion: 3 }, expected), /unknown incremental candidate schema/u);
});

test('rejects missing, stale, normalized-only and wrong-artifact identities', () => {
	const report = fixture();
	assert.throws(() => validateCandidatePerformanceReport(report, {}), /expected matched Stage 3/u);
	assert.throws(() => validateCandidatePerformanceReport({ ...report, benchmarkSha256: '0'.repeat(64) }, expected), /stale benchmark/u);
	report.stage3.payloadSha256 = 'a'.repeat(64);
	// Identical normalized artifact hashes do not license loading different runtime bytes.
	assert.throws(() => validateCandidatePerformanceReport(report, expected), /stale or wrong Stage 3/u);
	delete report.stage3.payloadSha256;
	assert.throws(() => validateCandidatePerformanceReport(report, expected), /unknown or missing/u);
});

test('an old candidate report cannot be rebound to another Legacy compiler', () => {
	const old = { ...fixture(), schemaVersion: 1 };
	delete old.legacyCompilerClosureSha256;
	// Same Stage 3, workload, and benchmark identities; only the expected
	// Legacy executable changes. The previous report format had no binding.
	assert.throws(() => validateCandidatePerformanceReport(old, {
		...expected, legacyCompilerClosureSha256: '8'.repeat(64),
	}), /unknown or missing|unknown incremental candidate schema/u);
});

test('requires the independently supplied Legacy compiler closure identity', () => {
	const report = fixture();
	for (const legacyCompilerClosureSha256 of [undefined, '', 'not-a-sha']) {
		assert.throws(() => validateCandidatePerformanceReport(report, {
			...expected, legacyCompilerClosureSha256,
		}), /missing verified Legacy compiler closure/u);
	}
	assert.throws(() => validateCandidatePerformanceReport(report, {
		...expected, legacyCompilerClosureSha256: '8'.repeat(64),
	}), /stale or wrong Legacy compiler closure/u);
	delete report.legacyCompilerClosureSha256;
	assert.throws(() => validateCandidatePerformanceReport(report, expected), /unknown or missing/u);
});

test('candidate Legacy provenance follows the compiled entry and actual resolved dependency files', async () => {
	const { hashLegacyCandidateCompiler } = await import('./run-selfhost-promotion-incremental-candidate.mjs');
	const temp = await mkdtemp(join(tmpdir(), 'virune-legacy-candidate-'));
	try {
		const projectDir = join(temp, 'packages', 'compiler', 'dist', 'src', 'project');
		const dependencyDir = join(temp, 'node_modules', 'legacy-candidate-dependency');
		await mkdir(projectDir, { recursive: true });
		await mkdir(dependencyDir, { recursive: true });
		await writeFile(join(temp, 'package.json'), '{"type":"module"}');
		await writeFile(join(projectDir, 'incremental.js'),
			'import { buildProject } from "./project.js"; export const compile = buildProject;\n');
		const project = join(projectDir, 'project.js');
		const projectBody = 'import { value } from "legacy-candidate-dependency"; export function buildProject() { return value; }\n';
		await writeFile(project, projectBody);
		await writeFile(join(dependencyDir, 'package.json'), '{"name":"legacy-candidate-dependency","type":"module","exports":"./index.js"}');
		const dependency = join(dependencyDir, 'index.js');
		await writeFile(dependency, 'export const value = 1;\n');

		const initial = await hashLegacyCandidateCompiler(temp);
		const report = { ...fixture(), legacyCompilerClosureSha256: initial };
		assert.equal(validateCandidatePerformanceReport(report, { ...expected, legacyCompilerClosureSha256: initial }), report);
		// Unloaded files in dist are not part of this execution identity.
		await writeFile(join(projectDir, 'unrelated.js'), 'export const ignored = 99;\n');
		assert.equal(await hashLegacyCandidateCompiler(temp), initial);

		// Actual installed dependency bytes can change without changing a
		// source commit or lockfile. The report must then be stale.
		await writeFile(dependency, 'export const value = 2;\n');
		const changedDependency = await hashLegacyCandidateCompiler(temp);
		assert.notEqual(changedDependency, initial);
		assert.throws(() => validateCandidatePerformanceReport(report, {
			...expected, legacyCompilerClosureSha256: changedDependency,
		}), /stale or wrong Legacy compiler closure/u);
		await writeFile(dependency, 'export const value = 1;\n');
		assert.equal(await hashLegacyCandidateCompiler(temp), initial);

		await writeFile(project, projectBody.replace('return value;', 'return value + 1;'));
		const changedCompiler = await hashLegacyCandidateCompiler(temp);
		assert.notEqual(changedCompiler, initial);
		assert.throws(() => validateCandidatePerformanceReport(report, {
			...expected, legacyCompilerClosureSha256: changedCompiler,
		}), /stale or wrong Legacy compiler closure/u);

		// Preserve the existing closure scanner's fail-closed behavior:
		// a runtime target that cannot be enumerated is not a valid identity.
		await writeFile(project, 'export const buildProject = specifier => import(specifier);\n');
		await assert.rejects(() => hashLegacyCandidateCompiler(temp), /non-analyzable module loading/u);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});

test('Legacy Node provenance rejects conditional scope mismatch and binds changed edges when both files load', async () => {
	const { hashLegacyCandidateCompiler } = await import('./run-selfhost-promotion-incremental-candidate.mjs');
	const { hashBundledRuntimeClosure } = await import('./selfhost-promotion-host-contract.mjs');
	const temp = await mkdtemp(join(tmpdir(), 'virune-legacy-resolution-'));
	try {
		const projectDir = join(temp, 'packages', 'compiler', 'dist', 'src', 'project');
		const dependencyDir = join(temp, 'node_modules', 'legacy-condition-dependency');
		await mkdir(projectDir, { recursive: true });
		await mkdir(dependencyDir, { recursive: true });
		await writeFile(join(temp, 'package.json'), '{"type":"module"}');
		await writeFile(join(projectDir, 'incremental.js'), 'export { buildProject } from "./project.js";\n');
		const project = join(projectDir, 'project.js');
		const source = 'import { value } from "legacy-condition-dependency"; export function buildProject() { return value; }\n';
		await writeFile(project, source);
		await writeFile(join(dependencyDir, 'actual.js'), 'export const value = 11;\n');
		await writeFile(join(dependencyDir, 'scanned.js'), 'export const value = 99;\n');
		const condition = 'virune-candidate-closure-probe';
		const manifest = selected => JSON.stringify({
			name: 'legacy-condition-dependency', type: 'module', exports: {
				'.': { [condition]: './' + selected + '.js', import: './scanned.js', default: './scanned.js' },
				'./actual': './actual.js', './scanned': './scanned.js',
			},
		});
		const metadata = join(dependencyDir, 'package.json');
		await writeFile(metadata, manifest('actual'));
		// Only this isolated fixture's child process receives this option.
		// Neither the current environment nor measured workers are altered.
		const nodeOptions = '--conditions=' + condition;
		const execution = {
			execPath: process.execPath, cwd: process.cwd(), env: { ...process.env, NODE_OPTIONS: nodeOptions },
			identity: { nodeVersion: process.version, platform: process.platform + '-' + process.arch,
				nodeOptionsSha256: createHash('sha256').update(nodeOptions).digest('hex'), execArgv: [] },
		};
		await assert.rejects(() => hashLegacyCandidateCompiler(temp, execution),
			/Legacy Node execution closure differs from bundled static scope/u);

		// Both files are now loaded whichever export condition is chosen.
		// Their bytes and the bundled graph stay the same; the Node edge
		// from the bare specifier must nevertheless change the digest.
		await writeFile(project, source + 'import "legacy-condition-dependency/actual"; import "legacy-condition-dependency/scanned";\n');
		const staticScope = () => hashBundledRuntimeClosure({ repositoryRoot: temp,
			entryPoint: 'packages/compiler/dist/src/project/incremental.js', claim: 'legacy-incremental-candidate-static-scope-v1' });
		const bundled = await staticScope();
		const actual = await hashLegacyCandidateCompiler(temp, execution);
		await writeFile(metadata, manifest('scanned'));
		assert.equal((await staticScope()).sha256, bundled.sha256);
		assert.notEqual(await hashLegacyCandidateCompiler(temp, execution), actual);
		await writeFile(metadata, manifest('actual'));
		assert.equal(await hashLegacyCandidateCompiler(temp, execution), actual);

		for (const NODE_OPTIONS of ['--require=unverified-preload', '--conditions -r', '--conditions="unverified quoted"']) {
			await assert.rejects(() => hashLegacyCandidateCompiler(temp, {
				...execution, env: { ...execution.env, NODE_OPTIONS },
			}), /unsupported candidate NODE_OPTIONS/u);
		}
		// Even a literal dynamic import is outside this static-only model.
		await writeFile(project, 'export const buildProject = () => import("legacy-condition-dependency");\n');
		await assert.rejects(() => hashLegacyCandidateCompiler(temp, execution), /exclusively static ESM imports/u);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});

test('candidate Legacy startup provenance rejects createRequire through either module builtin spelling', async () => {
	const { hashLegacyCandidateCompiler } = await import('./run-selfhost-promotion-incremental-candidate.mjs');
	const { hashBundledRuntimeClosure } = await import('./selfhost-promotion-host-contract.mjs');
	const temp = await mkdtemp(join(tmpdir(), 'virune-legacy-create-require-'));
	try {
		const projectDir = join(temp, 'packages', 'compiler', 'dist', 'src', 'project');
		await mkdir(projectDir, { recursive: true });
		await writeFile(join(temp, 'package.json'), '{"type":"module"}');
		await writeFile(join(projectDir, 'incremental.js'), 'export { buildProject } from "./project.js";\n');
		const project = join(projectDir, 'project.js');
		const payload = join(projectDir, 'payload.cjs');
		const scope = () => hashBundledRuntimeClosure({ repositoryRoot: temp,
			entryPoint: 'packages/compiler/dist/src/project/incremental.js', claim: 'legacy-incremental-candidate-static-scope-v1' });
		const runBuild = () => {
			const script = 'const { buildProject } = await import(' + JSON.stringify(pathToFileURL(project).href) + '); console.log(buildProject());';
			const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 90_000 });
			assert.equal(result.status, 0, result.stderr);
			return result.stdout.trim();
		};
		for (const builtin of ['node:module', 'module']) {
			await writeFile(project, 'import { createRequire as makeRequire } from "' + builtin + '";\n'
				+ 'const load = makeRequire(import.meta.url); export function buildProject() { return load("./payload.cjs"); }\n');
			await writeFile(payload, 'module.exports = 11;\n');
			assert.equal(runBuild(), '11');
			const initial = await scope();
			assert(!initial.manifest.inputs.some(file => file.path.endsWith('/payload.cjs')));
			await writeFile(payload, 'module.exports = 13;\n');
			assert.equal(runBuild(), '13');
			assert.equal((await scope()).sha256, initial.sha256);
			// Both payload versions are outside the supported static ESM startup
			// scope, rather than two executions with an identical candidate identity.
			await assert.rejects(() => hashLegacyCandidateCompiler(temp), /unsupported Legacy module-loader builtin/u);
			const probe = fileURLToPath(new URL('./selfhost-promotion-legacy-candidate-closure.mjs', import.meta.url));
			const result = spawnSync(process.execPath, [probe, temp], { encoding: 'utf8', timeout: 90_000 });
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /unsupported Legacy module-loader builtin/u);
			await writeFile(payload, 'module.exports = 11;\n');
			await assert.rejects(() => hashLegacyCandidateCompiler(temp), /unsupported Legacy module-loader builtin/u);
		}
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});

test('rejects absent measurements, duplicate coverage, stale sources, and fresh mismatch', () => {
	const report = fixture();
	report.workloads[0].samples[0].legacy.peakRssKb = 0;
	assert.throws(() => validateCandidatePerformanceReport(report, expected), /missing measured peak RSS/u);
	report.workloads[0].samples[0].legacy.peakRssKb = 8000;
	selfhostRows(report)[2].sourceSha256 = 'a'.repeat(64);
	assert.throws(() => validateCandidatePerformanceReport(report, expected), /stale or wrong source/u);
	const actual = fixture();
	selfhostRows(actual)[2].freshProductSha256 = 'a'.repeat(64);
	assert.throws(() => validateCandidatePerformanceReport(actual, expected), /fresh product mismatch/u);
	const wrongOutput = fixture();
	selfhostRows(wrongOutput)[2].emittedSourcePaths = ['src/other.virune'];
	assert.throws(() => validateCandidatePerformanceReport(wrongOutput, expected), /invalid emitted source coverage/u);
	const duplicate = fixture();
	duplicate.workloads[1] = duplicate.workloads[0];
	assert.throws(() => validateCandidatePerformanceReport(duplicate, expected), /wrong or out-of-order workload/u);
	const changed = fixture();
	selfhostRows(changed)[3].stats.invalidatedModules = 1;
	assert.throws(() => validateCandidatePerformanceReport(changed, expected), /did not invalidate/u);
});

test('Self-host entry restarts preserve fresh cache accounting', () => {
	const statsFor = (report, implementation, name) => report.workloads
		.find(({ workload }) => workload === 'configuration')
		.samples[0][implementation].revisions.find(({ revision }) => revision === name).stats;
	for (const name of ['switch-entry', 'restore-entry']) {
		for (const counter of ['reusedParsedModules', 'reusedCheckedModules', 'reusedEmittedModules', 'invalidatedModules']) {
			const report = fixture();
			const stats = statsFor(report, 'selfhost', name);
			stats[counter] = 1;
			if (counter === 'reusedParsedModules') stats.parsedModules -= 1;
			if (counter === 'reusedCheckedModules') stats.checkedModules -= 1;
			if (counter === 'reusedEmittedModules') stats.emittedModules -= 1;
			assert.throws(() => validateCandidatePerformanceReport(report, expected), /false reuse across Self-host entry restart/u);
		}
	}
	const report = fixture();
	const legacyStats = statsFor(report, 'legacy', 'switch-entry');
	legacyStats.parsedModules -= 1;
	legacyStats.reusedParsedModules = 1;
	legacyStats.reusedCheckedModules = 1;
	assert.equal(validateCandidatePerformanceReport(report, expected), report);
});

test('candidate rejects checker hits without matching input or prior checked work', () => {
	for (const missing of ['source', 'check']) {
		const report = fixture();
		const rows = report.workloads.find(item => item.workload === 'recovery').samples[0].selfhost.revisions;
		const malformed = rows.find(row => row.revision === 'malformed-leaf');
		const repaired = rows.find(row => row.revision === 'repair-leaf');
		// Only the unchanged importer could possibly have a reusable checker packet.
		Object.assign(malformed.stats, { checkedModules: missing === 'source' ? 2 : 0, reusedCheckedModules: 0 });
		const hits = missing === 'source' ? 2 : 1;
		Object.assign(repaired.stats, { checkedModules: 2 - hits, reusedCheckedModules: hits, parsedModules: 1, reusedParsedModules: 1 });
		const reason = missing === 'source' ? /checker hits exceed unchanged sources/u : /checker hits exceed prior checked work/u;
		assert.throws(() => validateCandidatePerformanceReport(report, expected), reason);
	}
});

test('retains incomparable partial and unequal-output rows and forbids relabeling them as speedups', () => {
	const report = fixture();
	const sample = report.workloads[0].samples[0];
	const [cold, unchanged, , rejected] = sample.legacy.revisions;
	cold.emittedSourcePaths = cold.emittedSourcePaths.slice(0, 1);
	unchanged.emittedSourcePaths = [...cold.emittedSourcePaths];
	rejected.emittedSourcePaths = [...cold.emittedSourcePaths];
	rejected.artifactSizeBytes = 73;
	// Legacy can emit just the reachable subset, including on rejection.
	cold.stats.emittedModules = 1;
	unchanged.stats.emittedModules = 0;
	unchanged.stats.reusedEmittedModules = 1;
	rejected.stats.emittedModules = 1;
	sample.comparison = compareCandidateScopes(sample.legacy, sample.selfhost);
	assert.deepEqual(sample.comparison[0], { revision: 'cold', comparable: false, reason: 'different-emitted-scope' });
	assert.deepEqual(sample.comparison[3], { revision: 'signature-break', comparable: false, reason: 'different-emitted-scope' });
	assert.equal(validateCandidatePerformanceReport(report, expected), report);
	sample.comparison[3].comparable = true;
	assert.throws(() => validateCandidatePerformanceReport(report, expected), /incorrect comparison scope/u);
});

test('Legacy emitted work must account for the actual output paths, including partial failures', () => {
	for (const [index, key, delta] of [
		[0, 'emittedModules', -1],
		[1, 'reusedEmittedModules', 1],
		[3, 'emittedModules', 1],
	]) {
		const report = fixture();
		const row = report.workloads[0].samples[0].legacy.revisions[index];
		row.stats[key] += delta;
		assert.throws(() => validateCandidatePerformanceReport(report, expected), /inconsistent Legacy emission coverage/u);
	}
});

test('Linux candidate worker excludes the inherited pre-exec RSS peak', { skip: process.platform !== 'linux' }, () => {
	const script = fileURLToPath(new URL('./run-selfhost-promotion-incremental-candidate.mjs', import.meta.url));
	// Model a large bootstrap parent without allocating that memory in CI.
	const preload = 'process.resourceUsage = () => ({ maxRSS: Number.MAX_SAFE_INTEGER })';
	const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), script, '--worker'], {
		encoding: 'utf8', input: JSON.stringify({ implementation: 'legacy', workload: 'linked', snapshot: null }),
	});
	assert.equal(result.status, 0, result.stderr);
	const { peakRssKb } = JSON.parse(result.stdout);
	assert(Number.isSafeInteger(peakRssKb) && peakRssKb > 0);
	assert.notEqual(peakRssKb, Number.MAX_SAFE_INTEGER);
});

test('worker rejects substituted or malformed runtime before importing it', async () => {
	const temp = await mkdtemp(join(tmpdir(), 'virune-candidate-artifact-'));
	try {
		const path = join(temp, 'stage3.json');
		const fake = { sha256: 'a'.repeat(64), serializedPayload: '{"forged":true}' };
		await writeFile(path, JSON.stringify(fake));
		const script = fileURLToPath(new URL('./run-selfhost-promotion-incremental-candidate.mjs', import.meta.url));
		const run = (sha256, payloadSha256) => spawnSync(process.execPath, [script, '--worker'], {
			encoding: 'utf8', input: JSON.stringify({
				implementation: 'selfhost', workload: 'linked', snapshot: { path, sha256, payloadSha256 },
			}),
		});
		for (const [args, message] of [
			[['0'.repeat(64), fake.sha256], /matched artifact file changed/u],
			[[digest(fake), 'b'.repeat(64)], /wrong matched artifact payload/u],
			[[digest(fake), fake.sha256], /serialized payload does not match/u],
		]) {
			const result = run(...args);
			assert.equal(result.status, 1);
			assert.match(result.stderr, message);
			assert.equal(result.stdout, '');
		}
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});

test('candidate rejects balanced parser counters inconsistent with source edits', () => {
	for (const [revision, hits] of [[1, 1], [2, 2]]) {
		const report = fixture();
		const stats = selfhostRows(report)[revision].stats;
		stats.reusedParsedModules = hits;
		stats.parsedModules = 2 - hits;
		assert.throws(() => validateCandidatePerformanceReport(report, expected), /incorrect parser reuse/u);
	}
});

test('unchanged products cannot change diagnostics, emitted paths or byte counts', () => {
	for (const implementation of ['legacy', 'selfhost']) {
		for (const change of [
			row => row.artifactSizeBytes++,
			row => row.diagnosticCount++,
			row => row.emittedSourcePaths.pop(),
		]) {
			const report = fixture();
			const sample = report.workloads[0].samples[0];
			const [cold, unchanged] = sample[implementation].revisions;
			assert.equal(cold.productSha256, unchanged.productSha256);
			change(unchanged);
			sample.comparison = compareCandidateScopes(sample.legacy, sample.selfhost);
			assert.throws(() => validateCandidatePerformanceReport(report, expected), /unchanged revision modified product|inconsistent Self-host output/u);
		}
	}
});

test('candidate reader reconciles Self-host work and output with each revision', () => {
	for (const [index, mutate, message] of [
		[0, row => row.stats.checkedModules--, /inconsistent checker coverage/u],
		[1, row => row.stats.reusedCheckedModules++, /invalid work counters/u],
		[1, row => row.stats.checkedModules++, /inconsistent checker coverage/u],
		[2, row => row.stats.emittedModules--, /inconsistent emission coverage/u],
		[2, row => row.emittedSourcePaths.pop(), /inconsistent Self-host output/u],
		[3, row => row.stats.emittedModules++, /inconsistent emission coverage/u],
		[3, row => row.emittedSourcePaths.push(selfhostRows(fixture())[0].emittedSourcePaths[0]), /inconsistent Self-host output/u],
	]) {
		const report = fixture();
		mutate(selfhostRows(report)[index]);
		assert.throws(() => validateCandidatePerformanceReport(report, expected), message);
	}
});

test('a repeated accepted candidate cannot hide unnecessary checker work', () => {
	const report = fixture();
	const [, repeat] = selfhostRows(report);
	Object.assign(repeat.stats, { checkedModules: 1, reusedCheckedModules: 1 });
	assert.throws(() => validateCandidatePerformanceReport(report, expected), /missed checker reuse/u);
});

test('candidate rejects missed final emission reuse on an accepted repeat after repair', () => {
	const report = fixture();
	const recovery = report.workloads.find(item => item.workload === 'recovery');
	const repeat = recovery.samples[0].selfhost.revisions.find(row => row.revision === 'unchanged-after-repair');
	Object.assign(repeat.stats, { emittedModules: 2, reusedEmittedModules: 0 });
	assert.throws(() => validateCandidatePerformanceReport(report, expected), /missed final emission reuse/u);
});

test('candidate reader distinguishes full accepted snapshots from partial emission claims', () => {
	const report = fixture();
	const [, unchanged] = selfhostRows(report);
	Object.assign(unchanged.stats, {
		parsedModules: 0, reusedParsedModules: 2, checkedModules: 0, reusedCheckedModules: 2,
		emittedModules: 0, reusedEmittedModules: 2,
	});
	assert.equal(validateCandidatePerformanceReport(report, expected), report);
	unchanged.stats.reusedEmittedModules--;
	unchanged.stats.emittedModules++;
	assert.throws(() => validateCandidatePerformanceReport(report, expected), /unproven final emission reuse/u);
});

test('repeated samples can vary in time and RSS but must perform the same work', () => {
	const report = fixture();
	report.samplesPerImplementation = 2;
	const identity = { ...expected, samples: 2 };
	for (const workload of report.workloads) {
		const repeat = structuredClone(workload.samples[0]);
		repeat.index = 1;
		for (const worker of [repeat.legacy, repeat.selfhost]) {
			worker.peakRssKb += 100;
			for (const row of worker.revisions) row.milliseconds += 0.25;
		}
		workload.samples.push(repeat);
	}
	const chain = report.workloads.find(item => item.workload === 'chain');
	for (const implementation of ['legacy', 'selfhost']) {
		const [first, second] = chain.samples.map(sample =>
			sample[implementation].revisions.find(row => row.revision === 'implementation-edit').stats);
		for (const stats of [first, second]) {
			stats.checkedModules = 1;
			stats.reusedCheckedModules = 2;
			if (implementation === 'selfhost') stats.invalidatedModules = 1;
		}
		assert.equal(validateCandidatePerformanceReport(report, identity), report);
		second.checkedModules++;
		second.reusedCheckedModules--;
		if (implementation === 'selfhost') second.invalidatedModules++;
		assert.throws(() => validateCandidatePerformanceReport(report, identity), /work changed between samples/u);
		Object.assign(second, first);
	}
});

test('candidate rejects checker hits exceeding unchanged sources on repair', () => {
	const report = fixture();
	const repair = selfhostRows(report).find(row => row.revision === 'signature-repair');
	assert.equal(repair.stats.reusedParsedModules, 1);
	Object.assign(repair.stats, { checkedModules: 0, reusedCheckedModules: 2 });
	assert.throws(() => validateCandidatePerformanceReport(report, expected), /checker hits exceed unchanged sources/u);
});

test('candidate counts only overlapping paths as previous checks on module restoration', () => {
	const report = fixture();
	const membership = report.workloads.find(item => item.workload === 'membership');
	const restored = membership.samples[0].selfhost.revisions.find(row => row.revision === 'restore-leaf-edited');
	Object.assign(restored.stats, { checkedModules: 2, reusedCheckedModules: 1, invalidatedModules: 1 });
	assert.equal(validateCandidatePerformanceReport(report, expected), report);
	for (const count of [0, 2]) {
		restored.stats.invalidatedModules = count;
		assert.throws(() => validateCandidatePerformanceReport(report, expected), /inconsistent checker invalidations/u);
	}
});
