import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { benchmarkSemanticStarterCorpus } from './benchmark-semantic-evidence-starter.mjs';

test('rejects invalid or excessive sample counts before launching children', () => {
	for (const samples of [0, 1, 2.5, 21, '2', NaN]) {
		assert.throws(() => benchmarkSemanticStarterCorpus(samples), /samples must be an integer/u);
	}
});

test('benchmark CLI measures independent, byte-identical corpus reports', () => {
	const benchmark = fileURLToPath(new URL('./benchmark-semantic-evidence-starter.mjs', import.meta.url));
	const meter = fileURLToPath(new URL('./measure-semantic-evidence-starter.mjs', import.meta.url));
	const run = (script, ...args) => execFileSync(process.execPath, [script, ...args]);
	const result = JSON.parse(run(benchmark, '2'));
	const artifact = run(meter);
	assert.deepEqual(result.artifact, {
		kind: 'starter-corpus-measurement-report',
		bytes: artifact.length,
		sha256: createHash('sha256').update(artifact).digest('hex'),
		byteIdenticalAcrossProcesses: true,
	});
	assert.equal(result.samples, 2);
	assert.equal(result.elapsedMs.samples.length, 2);
	assert.ok(result.elapsedMs.samples.every(value => Number.isFinite(value) && value >= 0));
	assert.ok(result.elapsedMs.min <= result.elapsedMs.median);
	assert.ok(result.elapsedMs.median <= result.elapsedMs.max);
	assert.equal(result.peakRssKiB.samples.length, 2);
	assert.ok(result.peakRssKiB.samples.every(value => Number.isSafeInteger(value) && value > 0));
	assert.equal(result.peakRssKiB.max, Math.max(...result.peakRssKiB.samples));
});
