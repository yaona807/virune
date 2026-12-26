import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { benchmarkRevisions, benchmarkWorkloads } from './benchmark-selfhost-incremental.mjs';
import { compareCandidateScopes, validateCandidatePerformanceReport } from './run-selfhost-promotion-incremental-candidate.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const expected = {
	stage3: {
		seedArtifactSha256: '1'.repeat(64), seedManifestSha256: '2'.repeat(64), inputSha256: '3'.repeat(64),
		normalizedSha256: '4'.repeat(64), payloadSha256: '5'.repeat(64),
	},
	benchmarkSha256: '6'.repeat(64), nodeVersion: process.version,
	platform: 'linux-x64', samples: 1,
};
function fixture() {
	return {
		schemaVersion: 1, claim: 'required-selfhost-incremental-performance-candidate', productionEligible: false,
		stage3: { ...expected.stage3 }, benchmarkSha256: expected.benchmarkSha256,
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
	assert.throws(() => validateCandidatePerformanceReport({ ...report, schemaVersion: 2 }, expected), /unknown incremental candidate schema/u);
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
