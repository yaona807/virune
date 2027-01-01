import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmarkRevisions, benchmarkWorkloads, legacyProduct, measureBenchmarkWorkload, measureRevisions, runIncrementalBenchmark } from './benchmark-selfhost-incremental.mjs';

const counts = {
	parsedModules: 2, reusedParsedModules: 0, checkedModules: 2, reusedCheckedModules: 0,
	emittedModules: 2, reusedEmittedModules: 0, invalidatedModules: 0,
};
const base = benchmarkRevisions()[0];

test('rejects a measured product that differs from its independent fresh build', async () => {
	await assert.rejects(measureRevisions({
		mode: 'legacy', revisions: [base],
		incremental: async () => ({ product: { accepted: true, outputs: ['stale'] }, stats: counts }),
		fresh: async () => ({ product: { accepted: true, outputs: ['fresh'] }, stats: counts }),
	}), /incremental product differs from fresh/u);
});

test('a matching product cannot hide reuse or missing statistics in the fresh build', async () => {
	const product = { accepted: true, modules: base.input.sources.map(source => ({ sourcePath: source.path })), diagnostics: [] };
	for (const mode of ['legacy', 'selfhost-checked', 'selfhost-parse-only']) {
		const run = stats => measureRevisions({
			mode, revisions: [base],
			incremental: async () => ({ product, stats: counts }),
			fresh: async () => ({ product, stats }),
		});
		await run(counts);
		await assert.rejects(run(undefined), /fresh: invalid parsedModules/u);
		await assert.rejects(run({ ...counts, parsedModules: 1, reusedParsedModules: 1 }), /fresh: unexpected reusedParsedModules/u);
		await assert.rejects(run({ ...counts, checkedModules: 1, reusedCheckedModules: 1 }), /fresh: unexpected reusedCheckedModules/u);
		await assert.rejects(run({ ...counts, emittedModules: 1, reusedEmittedModules: 1 }), /fresh: unexpected reusedEmittedModules/u);
		await assert.rejects(run({ ...counts, invalidatedModules: 1 }), /fresh: unexpected invalidatedModules/u);
	}
});

test('Self-host measurements reject partial and double counted work even when products agree', async () => {
	const product = { accepted: true };
	for (const mode of ['selfhost-checked', 'selfhost-parse-only']) {
		for (const side of ['fresh', 'incremental']) {
			for (const key of ['checkedModules', 'emittedModules']) {
				const run = count => async () => ({ product, stats: { ...counts, [key]: count } });
				await assert.rejects(measureRevisions({
					mode, revisions: [base], fresh: run(2), incremental: run(2), [side]: run(1),
				}), /inconsistent (checker|emission) coverage/u);
			}
		}
	}
	const rejected = { accepted: false };
	const failed = { ...counts, checkedModules: 1, emittedModules: 0 };
	const measureFailure = stats => measureRevisions({
		mode: 'selfhost-checked', revisions: [{ ...base, accepted: false }],
		fresh: async () => ({ product: rejected, stats: failed }),
		incremental: async () => ({ product: rejected, stats }),
	});
	await measureFailure(failed);
	await assert.rejects(measureFailure({ ...failed, emittedModules: 1 }), /inconsistent emission coverage/u);
	const unchanged = benchmarkRevisions()[1];
	const stats = { ...counts, parsedModules: 0, reusedParsedModules: 2, checkedModules: 0, reusedCheckedModules: 2 };
	for (const extra of [{ checkedModules: 1 }, { reusedEmittedModules: 1 }]) {
		await assert.rejects(measureRevisions({
			mode: 'selfhost-checked', revisions: [unchanged],
			fresh: async () => ({ product, stats: counts }),
			incremental: async () => ({ product, stats: { ...stats, ...extra } }),
		}), /inconsistent (checker|emission) coverage/u);
	}
});

test('legacy parity rejects a stale output path or source map even if the code matches', async () => {
	const builtModule = {
		source: { path: 'src/main.virune' },
		outputPath: 'dist/main.js',
		output: { code: 'export {};', map: 'fresh map' },
	};
	const fresh = legacyProduct({ diagnostics: [], modules: [builtModule] });
	for (const staleModule of [
		{ ...builtModule, outputPath: 'dist/old.js' },
		{ ...builtModule, output: { ...builtModule.output, map: 'stale map' } },
	]) {
		const stale = legacyProduct({ diagnostics: [], modules: [staleModule] });
		await assert.rejects(measureRevisions({
			mode: 'legacy', revisions: [base],
			incremental: async () => ({ product: stale, stats: counts }),
			fresh: async () => ({ product: fresh, stats: counts }),
			artifactEvidence: true,
		}), /incremental product differs from fresh/u);
	}
});

test('workload bytes count only requested map output, not Legacy precomputed map data', async () => {
	const code = '/* あ */ export {};';
	const map = '{"sources":["例.virune"]}';
	const product = {
		accepted: true, diagnostics: [],
		modules: [{ sourcePath: 'src/main.virune', code, sourceMap: map }],
	};
	for (const sourceMap of [false, true]) {
		const [row] = await measureRevisions({
			mode: 'legacy', artifactEvidence: true,
			revisions: [{ ...base, input: { ...base.input, emit: { ...base.input.emit, sourceMap } } }],
			incremental: async () => ({ product, stats: counts }),
			fresh: async () => ({ product, stats: counts }),
		});
		assert.equal(row.artifactSizeBytes, Buffer.byteLength(code) + (sourceMap ? Buffer.byteLength(map) : 0));
		assert.equal(row.productSha256, row.freshProductSha256);
	}
});

test('Legacy spans match by source, not by build-local file ID', () => {
	function product(fileId, diagnosticFileId = fileId) {
		const span = { fileId: diagnosticFileId, start: { offset: 1 }, end: { offset: 2 } };
		return legacyProduct({
			modules: [
				{ source: { id: fileId, path: 'src/main.virune' } },
				{ source: { id: 7, path: 'src/other.virune' } },
			],
			diagnostics: [{ code: 'L2040', severity: 'error', span }],
		});
	}
	assert.deepEqual(product(1), product(3));
	assert.notDeepEqual(product(1), product(3, 7));
	assert.throws(() => product(3, 9), /unmapped Legacy file ID/u);
});

test('Legacy invalidations count pruned reachable paths, not supplied sources', async () => {
	const full = ['main', 'adapter', 'helper'];
	const entry = ['main'];
	function step(name, reached, invalidatedModules, { supplied = reached, error } = {}) {
		const accepted = !error;
		const modules = reached.map(sourcePath => ({ sourcePath }));
		const product = { accepted, modules, diagnostics: error ? [{ code: error }] : [] };
		const stats = { ...counts, parsedModules: reached.length, checkedModules: reached.length, emittedModules: reached.length, invalidatedModules };
		return { name, accepted, input: { sources: supplied, product, stats } };
	}
	const run = (...revisions) => measureRevisions({
		mode: 'legacy', revisions,
		incremental: async ({ product, stats }) => ({ product, stats }),
		fresh: async ({ product, stats }) => ({ product, stats: { ...stats, invalidatedModules: 0 } }),
	});
	const cold = step('cold', full, 0);
	const shrink = step('shrink', entry, 2);
	await run(cold, shrink);
	await run(cold, step('disconnect', entry, 2, { supplied: full }), step('drop-unused', entry, 0));
	await run(cold, step('bad-config', [], 0, { error: 'L5002' }), shrink);
	await run(cold, step('missing-entry', [], 3, { error: 'L5001' }), step('restore', entry, 0));
	await assert.rejects(run(cold, step('shrink', entry, 1)), /invalid invalidatedModules/u);
	await assert.rejects(run(cold, step('same', full, 1)), /invalid invalidatedModules/u);
});

test('a parse-only run cannot report checker reuse', async () => {
	const product = { accepted: true };
	await assert.rejects(measureRevisions({
		mode: 'selfhost-parse-only', revisions: [benchmarkRevisions()[1]],
		incremental: async () => ({
			product,
			stats: { ...counts, parsedModules: 0, reusedParsedModules: 2, reusedCheckedModules: 1 },
		}),
		fresh: async () => ({ product, stats: counts }),
	}), /parse-only mode reported checker reuse/u);
});

test('real Legacy and Self-host builds use the same five revisions and verify fresh parity', async () => {
	const result = await runIncrementalBenchmark({ samples: 2, parseOnly: true });
	assert.equal(result.productionEligible, false);
	assert.equal(result.mode, 'selfhost-parse-only');
	assert.match(result.artifactSha256, /^[0-9a-f]{64}$/u);
	assert.match(result.stableEvidenceSha256, /^[0-9a-f]{64}$/u);
	assert.deepEqual(result.summary.map(row => row.revision), benchmarkRevisions().map(row => row.name));
	for (const record of result.records) {
		assert.deepEqual(record.legacy.map(row => row.sourceSha256), record.selfhost.map(row => row.sourceSha256));
		const edited = record.selfhost.find(row => row.revision === 'implementation-edit');
		assert.equal(edited.stats.reusedParsedModules, 1);
		assert.equal(edited.stats.reusedCheckedModules, 0);
	}
});

test('checked benchmark measures real checker reuse and stops reusing the changed interface', async () => {
	const result = await runIncrementalBenchmark({ samples: 1 });
	assert.equal(result.mode, 'selfhost-checked');
	assert.equal(result.productionEligible, false);
	const rows = result.records[0].selfhost;
	assert.deepEqual(rows.map(row => row.stats.reusedCheckedModules), [0, 2, 1, 0, 1]);
	assert.deepEqual(rows.map(row => row.accepted), [true, true, true, false, true]);
	assert.deepEqual(rows.map(row => row.stats.reusedEmittedModules), [0, 2, 0, 0, 0]);
	assert.equal(rows[1].stats.emittedModules, 0);
});

test('transitive chain rechecks consumers at each changed public boundary', async () => {
	const report = await runIncrementalBenchmark({ samples: 1, workload: 'chain' });
	const { legacy, selfhost } = report.records[0];
	assert.equal(report.workloadVersion, 'transitive-module-edits-v1');
	assert.deepEqual(selfhost.map(row => row.sourceSha256), legacy.map(row => row.sourceSha256));
	assert.deepEqual(selfhost.map(row => row.stats.reusedCheckedModules), [0, 3, 2, 1, 2, 1, 2]);
	assert.deepEqual(selfhost.map(row => row.accepted), [true, true, true, false, true, false, true]);
	for (const row of selfhost.filter(row => !row.accepted)) {
		assert.ok(row.diagnosticCount > 0);
	}
	assert.deepEqual(selfhost.map(row => row.stats.reusedEmittedModules), [0, 3, 0, 0, 0, 0, 0]);
	assert.equal(selfhost[1].stats.emittedModules, 0);
});

test('removing a module with or without a remaining import agrees with fresh builds', async () => {
	const revisions = benchmarkRevisions('membership');
	assert.deepEqual(revisions.map(({ input }) => input.sources.map(({ path }) => path)), [
		['src/adapter.virune', 'src/helper.virune', 'src/main.virune'],
		['src/adapter.virune', 'src/helper.virune', 'src/main.virune'],
		['src/adapter.virune', 'src/main.virune'],
		['src/adapter.virune', 'src/helper.virune', 'src/main.virune'],
		['src/adapter.virune', 'src/main.virune'],
		['src/adapter.virune', 'src/helper.virune', 'src/main.virune'],
	]);
	const report = await runIncrementalBenchmark({ samples: 1, workload: 'membership' });
	const { legacy, selfhost } = report.records[0];
	assert.equal(report.workloadVersion, 'module-removal-and-restoration-v2');
	assert.equal(report.productionEligible, false);
	assert.deepEqual(selfhost.map(row => row.sourceSha256), legacy.map(row => row.sourceSha256));
	assert.deepEqual(selfhost.slice(0, 4).map(row => row.stats.reusedCheckedModules), [0, 3, 1, 1]);
	assert.deepEqual(selfhost.map(row => row.stats.emittedModules), [3, 0, 2, 3, 0, 3]);
	assert.deepEqual(selfhost.map(row => row.stats.reusedEmittedModules), [0, 3, 0, 0, 0, 0]);
	for (const rows of [legacy, selfhost]) {
		assert.deepEqual(rows.map(row => row.accepted), [true, true, true, true, false, true]);
		const [, , , edited, missing, restored] = rows;
		assert.ok(missing.diagnosticCount > 0);
		assert.equal(restored.diagnosticCount, 0);
		assert.equal(restored.productSha256, edited.productSha256);
		assert.equal(rows[0].productSha256, rows[1].productSha256);
		assert.equal(new Set([rows[0], rows[2], rows[3]].map(row => row.productSha256)).size, 3);
	}
});

test('record provider edits preserve fresh products, paths and unaffected checks', async () => {
	assert.equal(benchmarkWorkloads.includes('record'), false, 'keep the candidate workload list unchanged');
	const report = await runIncrementalBenchmark({ samples: 1, workload: 'record' });
	assert.equal(report.productionEligible, false);
	assert.equal(report.workloadVersion, 'record-provider-edits-v1');
	const { legacy, selfhost } = report.records[0];
	assert.deepEqual(selfhost.map(row => row.sourceSha256), legacy.map(row => row.sourceSha256));
	const revisions = benchmarkRevisions('record');
	for (const rows of [legacy, selfhost]) {
		assert.deepEqual(rows.map(row => row.revision), [
			'cold', 'rename-provider', 'undo-rename', 'field-type-break', 'repair-constructor',
			'undo-both', 'unchanged-after-undo', 'rename-field', 'restore-field',
		]);
		assert.deepEqual(rows.map(row => row.diagnosticCount), [0, 0, 0, 1, 0, 0, 0, 2, 0]);
		for (const [index, row] of rows.entries()) {
			assert.equal(row.productSha256, row.freshProductSha256, row.revision);
			const { input, accepted } = revisions[index];
			if (accepted) assert.deepEqual(row.emittedSourcePaths, input.sources.map(source => source.path));
			else assert.ok(!row.emittedSourcePaths.includes(input.entryPath), row.revision);
		}
		assert.notEqual(rows[0].productSha256, rows[1].productSha256);
		for (const index of [2, 5, 6, 8]) assert.equal(rows[index].productSha256, rows[0].productSha256);
	}
	// Only base is independent of the changed field. The constructor must
	// be rechecked even when its source is byte-identical.
	assert.deepEqual(selfhost.map(row => row.stats.reusedParsedModules), [0, 1, 1, 2, 2, 1, 3, 2, 2]);
	assert.deepEqual(selfhost.map(row => row.stats.reusedCheckedModules), [0, 1, 1, 1, 2, 1, 3, 1, 1]);
	assert.deepEqual(selfhost.map(row => row.stats.invalidatedModules), [0, 1, 1, 2, 1, 2, 0, 2, 2]);
	assert.deepEqual(selfhost.map(row => row.stats.reusedEmittedModules), [0, 0, 0, 0, 0, 0, 3, 0, 0]);
});

test('a malformed dependency does not leave stale diagnostics or output after repair', async () => {
	const report = await runIncrementalBenchmark({ samples: 1, workload: 'recovery' });
	assert.equal(report.workloadVersion, 'malformed-module-recovery-v1');
	assert.equal(report.productionEligible, false);
	const { legacy, selfhost } = report.records[0];
	assert.deepEqual(selfhost.map(row => row.sourceSha256), legacy.map(row => row.sourceSha256));
	for (const rows of [legacy, selfhost]) {
		const [cold, unchanged, malformed, repaired, unchangedAfterRepair] = rows;
		assert.deepEqual(rows.map(row => row.accepted), [true, true, false, true, true]);
		assert.equal(cold.productSha256, unchanged.productSha256);
		assert.ok(malformed.diagnosticCount > 0);
		assert.equal(malformed.stats.emittedModules, 0);
		assert.equal(malformed.stats.reusedEmittedModules, 0);
		assert.equal(repaired.diagnosticCount, 0);
		assert.equal(repaired.stats.emittedModules, 2);
		assert.notEqual(repaired.productSha256, cold.productSha256);
		assert.equal(repaired.productSha256, unchangedAfterRepair.productSha256);
	}
	assert.deepEqual(selfhost.map(row => row.stats.reusedParsedModules), [0, 2, 1, 1, 2]);
	assert.deepEqual(selfhost.map(row => row.stats.reusedCheckedModules), [0, 2, 0, 0, 2]);
	assert.deepEqual(selfhost.map(row => row.stats.reusedEmittedModules), [0, 2, 0, 0, 2]);
});

test('changing only the configured entry restarts Self-host reuse and agrees with fresh builds', async () => {
	const revisions = benchmarkRevisions('configuration');
	assert.ok(revisions.every(({ input }) => input.sources === revisions[0].input.sources));
	const report = await runIncrementalBenchmark({ samples: 1, workload: 'configuration' });
	assert.equal(report.workloadVersion, 'entry-configuration-changes-v1');
	assert.equal(report.productionEligible, false);
	const { legacy, selfhost } = report.records[0];
	assert.deepEqual(legacy.map(row => row.sourceSha256), selfhost.map(row => row.sourceSha256));
	assert.deepEqual(selfhost.map(row => row.stats.reusedParsedModules), [0, 3, 0, 3, 0]);
	assert.deepEqual(selfhost.map(row => row.stats.reusedCheckedModules), [0, 3, 0, 3, 0]);
	assert.deepEqual(selfhost.map(row => row.stats.reusedEmittedModules), [0, 3, 0, 3, 0]);
	const [cold, unchanged, alternate, unchangedAlternate, restored] = selfhost;
	assert.equal(cold.productSha256, unchanged.productSha256);
	assert.notEqual(cold.productSha256, alternate.productSha256);
	assert.equal(alternate.productSha256, unchangedAlternate.productSha256);
	assert.equal(restored.productSha256, cold.productSha256);
});

test('entry configuration changes cannot claim reuse across the restart', async () => {
	const product = { accepted: true };
	const revision = benchmarkRevisions('configuration')[2];
	await assert.rejects(measureRevisions({
		mode: 'selfhost-checked', revisions: [revision],
		incremental: async () => ({
			product,
			stats: { ...counts, parsedModules: 2, reusedParsedModules: 1 },
		}),
		fresh: async () => ({ product, stats: { ...counts, parsedModules: 3, checkedModules: 3, emittedModules: 3 } }),
	}), /switch-entry: false parse reuse claim/u);
});

test('Self-host cold and entry restart validate emission reuse and invalidation', async () => {
	const revisions = benchmarkRevisions('configuration');
	const product = { accepted: true };
	const freshStats = { ...counts, parsedModules: 3, checkedModules: 3, emittedModules: 3 };
	const warmStats = { ...freshStats, parsedModules: 0, reusedParsedModules: 3,
		checkedModules: 0, reusedCheckedModules: 3, emittedModules: 0, reusedEmittedModules: 3 };
	const run = (target, change) => {
		let index = 0;
		return measureRevisions({
			mode: 'selfhost-checked', revisions,
			incremental: async () => {
				const { name } = revisions[index++];
				const stats = name.startsWith('unchanged') ? warmStats : freshStats;
				return { product, stats: name === target ? { ...stats, ...change } : stats };
			},
			fresh: async () => ({ product, stats: freshStats }),
		});
	};
	const rows = await run();
	assert.deepEqual(rows.map(row => row.stats.reusedEmittedModules), [0, 3, 0, 3, 0]);
	for (const name of ['switch-entry', 'restore-entry', 'cold']) {
		await assert.rejects(run(name, { emittedModules: 2, reusedEmittedModules: 1 }), /false emission reuse claim/u);
		await assert.rejects(run(name, { invalidatedModules: 1 }), /false invalidation claim/u);
	}
});

test('Self-host restart accounting follows the configured entry, not the revision name', async () => {
	const [initial,, alternate] = benchmarkRevisions('configuration');
	const freshStats = { ...counts, parsedModules: 3, checkedModules: 3, emittedModules: 3 };
	const emitHit = { ...freshStats, emittedModules: 2, reusedEmittedModules: 1 };
	const run = (mode, name, input, next) => {
		let calls = 0;
		const result = stats => ({ product: { accepted: true }, stats });
		return measureRevisions({
			mode, revisions: [initial, { name, input, accepted: true }],
			incremental: async () => result(calls++ === 0 ? freshStats : next),
			fresh: async () => result(freshStats),
		});
	};
	for (const mode of ['selfhost-checked', 'selfhost-parse-only']) {
		await assert.rejects(run(mode, 'change-configured-entry', alternate.input, emitHit), /false emission reuse claim/u);
		const reuse = { ...freshStats, parsedModules: 0, reusedParsedModules: 3 };
		if (mode === 'selfhost-checked') Object.assign(reuse, {
			checkedModules: 0, reusedCheckedModules: 3, emittedModules: 0, reusedEmittedModules: 3,
		});
		const rows = await run(mode, 'switch-entry', initial.input, reuse);
		assert.equal(rows[1].stats.reusedParsedModules, 3);
		assert.equal(rows[1].stats.reusedEmittedModules, mode === 'selfhost-checked' ? 3 : 0);
	}
});

test('Self-host parser counts reject missed hits and reuse of edited text', async () => {
	for (const mode of ['selfhost-checked', 'selfhost-parse-only']) {
		for (const [revision, hits] of [[1, 1], [2, 2]]) {
			let cold = true;
			const product = { accepted: true };
			const stats = { ...counts, parsedModules: 2 - hits, reusedParsedModules: hits,
				checkedModules: 1, reusedCheckedModules: mode === 'selfhost-checked' ? 1 : 0 };
			await assert.rejects(measureRevisions({
				mode, revisions: [base, benchmarkRevisions()[revision]],
				incremental: async () => {
					const result = { product, stats: cold ? counts : stats };
					cold = false;
					return result;
				},
				fresh: async () => ({ product, stats: counts }),
			}), /incorrect parser reuse/u);
		}
	}
});

test('identical accepted inputs require every available checker hit even after repair', async () => {
	const product = { accepted: true };
	for (const name of ['unchanged', 'unchanged-after-repair', 'repeat']) {
		let cold = true;
		const partial = { ...counts, parsedModules: 0, reusedParsedModules: 2,
			checkedModules: 1, reusedCheckedModules: 1 };
		await assert.rejects(measureRevisions({
			mode: 'selfhost-checked', revisions: [base, { ...base, name }],
			incremental: async () => {
				const stats = cold ? counts : partial;
				cold = false;
				return { product, stats };
			},
			fresh: async () => ({ product, stats: counts }),
		}), /missed checker reuse/u);
	}
});

test('a checked repeat cannot silently regenerate the previous accepted output', async () => {
	const product = { accepted: true };
	const repeat = { ...counts, parsedModules: 0, reusedParsedModules: 2,
		checkedModules: 0, reusedCheckedModules: 2 };
	let cold = true;
	await assert.rejects(measureRevisions({
		mode: 'selfhost-checked', revisions: [base, { ...base, name: 'repeat' }],
		incremental: async () => {
			const stats = cold ? counts : repeat;
			cold = false;
			return { product, stats };
		},
		fresh: async () => ({ product, stats: counts }),
	}), /missed final emission reuse/u);
});

test('Self-host final emission hits require the exact prior accepted snapshot', async () => {
	const [cold, unchanged, edit] = benchmarkRevisions();
	const hit = { ...counts, parsedModules: 0, reusedParsedModules: 2, checkedModules: 0,
		reusedCheckedModules: 2, emittedModules: 0, reusedEmittedModules: 2 };
	const run = (input, overrides = {}, mode = 'selfhost-checked', changedOutput = false) => {
		const revisions = [cold, { ...unchanged, name: 'next', input }];
		let index = 0;
		const product = () => ({ accepted: true, output: changedOutput && index > 1 ? 'changed' : 'same' });
		return measureRevisions({
			mode, revisions,
			incremental: async () => {
				const stats = index++ === 0 ? counts : { ...hit, ...overrides };
				return { product: product(), stats };
			},
			fresh: async () => ({ product: product(), stats: counts }),
		});
	};
	await run(unchanged.input);
	await assert.rejects(run(edit.input, { parsedModules: 1, reusedParsedModules: 1 }), /unproven final emission reuse/u);
	await assert.rejects(run(unchanged.input, { emittedModules: 1, reusedEmittedModules: 1 }), /unproven final emission reuse/u);
	await assert.rejects(run(unchanged.input, { checkedModules: 2, reusedCheckedModules: 0 }, 'selfhost-parse-only'), /unproven final emission reuse/u);
	await assert.rejects(run(unchanged.input, {}, 'selfhost-checked', true), /unproven final emission reuse/u);
});

test('an edited source cannot claim a checker hit even with matching fresh output', async () => {
	const edit = benchmarkRevisions()[2];
	const product = { accepted: true };
	const falseHits = { ...counts, parsedModules: 1, reusedParsedModules: 1,
		checkedModules: 0, reusedCheckedModules: 2 };
	await assert.rejects(measureRevisions({
		mode: 'selfhost-checked', revisions: [base, edit],
		incremental: async input => ({ product, stats: input === base.input ? counts : falseHits }),
		fresh: async () => ({ product, stats: counts }),
	}), /checker hits exceed unchanged sources/u);
});

test('a repaired source cannot reuse checker work absent from the prior revision', async () => {
	const [broken, repaired] = benchmarkRevisions('recovery').slice(2, 4);
	const failed = { product: { accepted: false }, stats: { ...counts, checkedModules: 0, emittedModules: 0 } };
	const product = { accepted: true };
	const falseHit = { ...counts, parsedModules: 1, reusedParsedModules: 1,
		checkedModules: 1, reusedCheckedModules: 1 };
	await assert.rejects(measureRevisions({
		mode: 'selfhost-checked', revisions: [broken, repaired],
		incremental: async input => input === broken.input ? failed : { product, stats: falseHit },
		fresh: async input => input === broken.input ? failed : { product, stats: counts },
	}), /checker hits exceed prior checked work/u);
});

test('a checked edit must account for the changed path as invalidated', async () => {
	const edit = benchmarkRevisions()[2];
	const product = { accepted: true };
	const run = invalidatedModules => measureRevisions({
		mode: 'selfhost-checked', revisions: [base, edit],
		incremental: async input => ({ product, stats: input === base.input ? counts : {
			...counts, parsedModules: 1, reusedParsedModules: 1, checkedModules: 1, reusedCheckedModules: 1, invalidatedModules,
		} }),
		fresh: async () => ({ product, stats: counts }),
	});
	await run(1);
	for (const count of [0, 2]) await assert.rejects(run(count), /inconsistent checker invalidations/u);
});

test('checked Host replay uses canonical identity without rewriting raw evidence', async () => {
	const { mkdir, rm } = await import('node:fs/promises');
	const { fileURLToPath } = await import('node:url');
	const { buildProject } = await import('../packages/compiler/dist/src/project/project.js');
	const { snapshotProjectBuild } = await import('../packages/compiler/dist/src/selfhost/bootstrap-artifact-snapshot.js');
	const { loadBootstrapCompilerCandidate, materializeBootstrapCompilerCandidate } =
		await import('../packages/compiler/dist/src/selfhost/bootstrap-execution-probe.js');
	const { createFrontendParseSession } = await import('../packages/compiler/dist/src/selfhost/frontend-parse-session.js');
	const { compileWithProjectCompilerBoundary, createCheckedProjectSession } =
		await import('../packages/compiler/dist/src/selfhost/project-compiler-adapter.js');
	const build = await buildProject(fileURLToPath(new URL('../selfhost/mvp/', import.meta.url)), { write: false });
	const artifact = snapshotProjectBuild(build, {
		stage: 'stage0', compilerVersion: '1.0.0', runtimeAbi: '1', interopAbi: '1', seedSha256: 'e'.repeat(64),
	});
	const scratch = fileURLToPath(new URL('../.test-tmp/', import.meta.url));
	await mkdir(scratch, { recursive: true });
	const generated = await materializeBootstrapCompilerCandidate(artifact, scratch);
	try {
		const module = await loadBootstrapCompilerCandidate(generated, 'dist/main.js');
		const open = () => createCheckedProjectSession(
			createFrontendParseSession('a'.repeat(64), module.parseFrontendContract, () => undefined),
			module.compileProjectCheckedV2, { reuseUnchangedResult: true, reuseLoweringParses: true },
		);
		const entry = { path: 'src/main.virune', text: 'pub fn main() -> Int => 1\n' };
		const optional = { path: 'src/optional.virune', text: 'pub fn optional() -> Int => 2\n' };
		const raw = { ...base.input, entryPath: entry.path, sources: [entry, optional] };
		const spelling = 'src/./main.virune';
		const alias = Object.fromEntries(Object.entries({
			...raw, entryPath: spelling, sources: [optional, { ...entry, path: spelling }],
		}).reverse());
		const edited = { ...raw, sources: [{ ...entry, text: entry.text.replace('=> 1', '=> 3') }, optional] };
		const run = input => compileWithProjectCompilerBoundary(module, input);
		const rows = await measureBenchmarkWorkload({
			mode: 'selfhost-checked', open, compileFresh: run,
			revisions: [raw, alias, edited].map((input, i) => ({ name: ['cold', 'presentation-only', 'edit'][i], accepted: true, input })),
		});
		assert.notEqual(rows[0].sourceSha256, rows[1].sourceSha256);
		assert.equal(rows[0].productSha256, rows[1].productSha256);
		assert.deepEqual(rows.map(row => row.stats.reusedEmittedModules), [0, 2, 0]);
		assert.deepEqual(rows.map(row => row.stats.reusedParsedModules), [0, 2, 1]);
		assert.deepEqual(rows.map(row => row.stats.reusedCheckedModules), [0, 2, 1]);
		assert.equal(rows[2].stats.invalidatedModules, 1);
		assert.notEqual(rows[1].productSha256, rows[2].productSha256);
	} finally {
		await rm(generated, { recursive: true, force: true });
	}
});

test('presentation alone cannot excuse missing output or checker reuse', async () => {
	const reordered = { ...base, name: 'presentation-only', input: { ...base.input, sources: base.input.sources.toReversed() } };
	const product = { accepted: true };
	for (const [checkerHits, error] of [[2, /missed final emission reuse/u], [1, /missed checker reuse/u]]) {
		const missing = { ...counts, parsedModules: 0, reusedParsedModules: 2, checkedModules: 2 - checkerHits,
			reusedCheckedModules: checkerHits, invalidatedModules: 2 - checkerHits };
		await assert.rejects(measureRevisions({
			mode: 'selfhost-checked', revisions: [base, reordered],
			incremental: async input => ({ product, stats: input === base.input ? counts : missing }),
			fresh: async () => ({ product, stats: counts }),
		}), error);
	}
});
test('Legacy measured work reconciles with actual Fresh work even when product hashes agree', async () => {
	const [{ buildProject }, { IncrementalProjectBuilder }] = await Promise.all([
		import('../packages/compiler/dist/src/project/project.js'),
		import('../packages/compiler/dist/src/project/incremental.js'),
	]);
	const revision = benchmarkRevisions('recovery').find(({ name }) => name === 'malformed-leaf');
	const cold = structuredClone(revision.input);
	cold.sources.find(source => source.path === cold.entryPath).text = 'import { value } from "./helper.virune"\npub fn main() -> Int => value() + 1\n';
	const edit = structuredClone(cold);
	edit.sources.find(source => source.path === edit.entryPath).text = edit.sources.find(source => source.path === edit.entryPath).text.replace('+ 1', '+ 2');
	const revisions = [{ name: 'cold', input: cold, accepted: false }, { name: 'entry-edit', input: edit, accepted: false }];
	const actual = await measureBenchmarkWorkload({ mode: 'legacy', revisions, artifactEvidence: true });
	assert.equal(actual[1].stats.checkedModules, 1);
	assert.equal(actual[1].stats.reusedCheckedModules, 0);
	assert.equal(actual[1].productSha256, actual[1].freshProductSha256);

	const miscounted = (revisions, overrides) => {
		class MiscountedBuilder extends IncrementalProjectBuilder {
			calls = 0;
			async build(...args) {
				const result = await super.build(...args);
				if (++this.calls === 1) return result;
				return { ...result, stats: { ...result.stats, ...overrides } };
			}
		}
		return measureBenchmarkWorkload({
			mode: 'legacy', revisions, artifactEvidence: true,
			compiler: { IncrementalProjectBuilder: MiscountedBuilder, buildProject },
		});
	};
	for (const [key, value] of [['parsedModules', 0], ['reusedParsedModules', 2], ['checkedModules', 0],
		['reusedCheckedModules', 1], ['emittedModules', 1], ['reusedEmittedModules', 1]]) {
		await assert.rejects(miscounted(revisions, { [key]: value }), /inconsistent Legacy (parsedModules|checkedModules|emittedModules) work/u, key);
	}
	const acceptedRevisions = benchmarkRevisions('linked').filter(({ name }) => name === 'cold' || name === 'implementation-edit');
	for (const overrides of [{ checkedModules: 0, reusedCheckedModules: 2 }, { emittedModules: 0, reusedEmittedModules: 2 }]) {
		await assert.rejects(miscounted(acceptedRevisions, overrides), /inconsistent Legacy reuse hierarchy/u);
	}
});

