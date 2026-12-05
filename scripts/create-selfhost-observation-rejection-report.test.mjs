import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createSelfhostObservationRejectionReport } from './create-selfhost-observation-rejection-report.mjs';

test('provider outage yields a canonical refusal without inventing a missing observation', () => {
	const serialized = '{"schemaVersion":1,"claim":"required-selfhost-observation-aggregation-rejection","stage":"required-selfhost","publish":false,"productionEligible":false,"rejection":"provider-unknown"}';
	const result = createSelfhostObservationRejectionReport('provider-unknown');
	assert.equal(result.serialized, serialized);
	assert.deepEqual(result.report, JSON.parse(serialized));
	assert.equal(result.sha256, createHash('sha256').update(serialized, 'utf8').digest('hex'));
	assert.deepEqual(result, createSelfhostObservationRejectionReport('provider-unknown'));
	assert.equal(Object.hasOwn(result.report, 'runs'), false);
	assert.equal(Object.hasOwn(result.report, 'ledgerSha256'), false);
});

test('preserves recognized continuity and validation failures without publication', () => {
	for (const rejection of ['invalid-provider-data', 'incomplete-inventory', 'attempt-gap', 'invalid-parent', 'invalid-evidence', 'policy-error']) {
		assert.deepEqual(createSelfhostObservationRejectionReport(rejection).report, {
			schemaVersion: 1,
			claim: 'required-selfhost-observation-aggregation-rejection',
			stage: 'required-selfhost',
			publish: false,
			productionEligible: false,
			rejection,
		});
	}
});

test('unknown inputs never leak error text or force the publish bit', () => {
	const input = { publish: true, rejection: 'provider-unknown', toString: () => assert.fail('must not coerce') };
	for (const invalid of [input, new Error('test-only-private-detail'), 'artifact not found: test-only-private-detail', undefined]) {
		const result = createSelfhostObservationRejectionReport(invalid);
		assert.equal(result.report.rejection, 'internal-error');
		assert.equal(result.report.publish, false);
		assert.doesNotMatch(result.serialized, /test-only-private-detail/u);
	}
});
