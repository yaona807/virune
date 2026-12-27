import { createHash } from 'node:crypto';

const failureKinds = new Set([
	'provider-unknown',
	'invalid-provider-data',
	'incomplete-inventory',
	'attempt-gap',
	'invalid-parent',
	'invalid-evidence',
	'policy-error',
	'internal-error',
]);

/**
 * Canonical evidence that aggregation could not establish a publishable result.
 * Do not include transport error text, local paths, clocks, or unverified IDs.
 * A refusal is not a missing observation and never carries promotion credit.
 */
export function createSelfhostObservationRejectionReport(failureKind) {
	const rejection = typeof failureKind === 'string' && failureKinds.has(failureKind) ? failureKind : 'internal-error';
	const report = {
		schemaVersion: 1,
		claim: 'required-selfhost-observation-aggregation-rejection',
		stage: 'required-selfhost',
		publish: false,
		productionEligible: false,
		rejection,
	};
	const serialized = JSON.stringify(report);
	return {
		report,
		serialized,
		sha256: createHash('sha256').update(serialized, 'utf8').digest('hex'),
	};
}
