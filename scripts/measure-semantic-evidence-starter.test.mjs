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
	assert.equal(report.cases.length, 8);
	assert.equal(report.rejected.length, 1);
	assert.ok(report.rejected.every(row => row.matched));
	assert.ok(report.cases.every(row => row.sourceChangeMatches));
	for (const counts of Object.values(report.counts)) {
		assert.equal(counts.falsePositive + counts.falseNegative + counts.overclaim + counts.unexpectedUnknown, 0);
	}
	assert.equal(report.counts.networkAdded.expectedUnknown, 2);
	assert.equal(report.counts.networkAdded.truePositive, 1);
	assert.equal(report.counts.networkRemoved.truePositive, 1);
	assert.equal(report.cases.find(row => row.id === 'removed-external-call').observed.networkRemoved, 'yes');
	const mixed = report.cases.find(row => row.id === 'known-effect-and-unmodeled-callee');
	assert.equal(mixed.observed.networkAdded, 'unknown');
	const literal = report.cases.find(row => row.id === 'literal-change-outside-tracked-facts');
	assert.equal(literal.sourceChanged, true);
	assert.equal(literal.observed.publicSignatureChanged, 'no');
});
