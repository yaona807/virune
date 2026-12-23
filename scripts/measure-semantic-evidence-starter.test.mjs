import assert from 'node:assert/strict';
import test from 'node:test';
import { measureSemanticStarterCorpus, scoreObservation } from './measure-semantic-evidence-starter.mjs';

test('unknown is never classified as a true negative or hidden as a false result', () => {
	assert.equal(scoreObservation('unknown', 'no'), 'overclaim');
	assert.equal(scoreObservation('unknown', 'unknown'), 'expectedUnknown');
	assert.equal(scoreObservation('no', 'unknown'), 'unexpectedUnknown');
	assert.equal(scoreObservation('yes', 'no'), 'falseNegative');
	assert.equal(scoreObservation('no', 'yes'), 'falsePositive');
	assert.throws(() => scoreObservation('no', null), /unknown observation label/u);
});

test('real starter corpus emits deterministic, scoped fact measurements', () => {
	const report = measureSemanticStarterCorpus();
	assert.deepEqual(report, measureSemanticStarterCorpus());
	assert.equal(report.cases.length, 12);
	assert.equal(report.rejected.length, 1);
	assert.ok(report.rejected.every(row => row.matched));
	assert.ok(report.cases.every(row => row.sourceChangeMatches));
	for (const counts of Object.values(report.counts)) {
		assert.equal(counts.falsePositive + counts.falseNegative + counts.overclaim + counts.unexpectedUnknown, 0);
	}
	assert.equal(report.counts.networkAdded.expectedUnknown, 2);
	assert.equal(report.counts.networkAdded.truePositive, 2);
	assert.equal(report.counts.networkRemoved.truePositive, 2);
	assert.equal(report.counts.networkRemoved.expectedUnknown, 1);
	assert.equal(report.cases.find(row => row.id === 'removed-external-call').observed.networkRemoved, 'yes');
	const mixed = report.cases.find(row => row.id === 'known-effect-and-unmodeled-callee');
	assert.equal(mixed.observed.networkAdded, 'unknown');
	const literal = report.cases.find(row => row.id === 'literal-change-outside-tracked-facts');
	assert.equal(literal.sourceChanged, true);
	assert.equal(literal.observed.publicSignatureChanged, 'no');
});

test('network removal requires the head to have modeled absence, not just an absent fact', () => {
	const report = measureSemanticStarterCorpus();
	const obscured = report.cases.find(row => row.id === 'network-removal-obscured-by-callee');
	assert.equal(obscured.observed.networkRemoved, 'unknown');
	assert.ok(obscured.lostModeledCoverage.includes('direct'));

	const confirmed = report.cases.find(row => row.id === 'confirmed-network-removal-from-partial-base');
	assert.equal(confirmed.observed.networkRemoved, 'yes');
	assert.equal(confirmed.lostModeledCoverage.includes('direct'), false);
});

test('branch content changes are measured separately from public ABI and network facts', () => {
	const { cases } = measureSemanticStarterCorpus();
	const threshold = cases.find(row => row.id === 'fee-threshold-regression-outside-tracked-facts');
	assert.equal(threshold.sourceChanged, true);
	assert.deepEqual(threshold.observed, { publicSignatureChanged: 'no', networkAdded: 'no', networkRemoved: 'no' });
	const remote = cases.find(row => row.id === 'network-call-in-alternate-branch');
	assert.equal(remote.observed.networkAdded, 'yes');
	assert.ok(remote.lostModeledCoverage.includes('transitive'));
});
