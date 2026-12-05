import { collectSelfhostPromotionObservations, ObservationCollectionError } from './collect-selfhost-promotion-observations.mjs';
import { createSelfhostObservationRejectionReport } from './create-selfhost-observation-rejection-report.mjs';
import { validateSelfhostObservationParentReport } from './validate-selfhost-observation-parent-report.mjs';
import { RetainedPromotionLedgerError } from './validate-retained-selfhost-promotion-ledger.mjs';

/**
 * Prepare read-only inputs for a later generation. This is not an aggregation
 * or publisher; a verified inventory alone cannot publish a ledger. Failures
 * expose a canonical refusal, never raw transport diagnostics or a fake gap.
 */
export async function inventorySelfhostObservationAggregation({ fetchImpl = fetch, token, retainedParent, parentReport } = {}) {
	try {
		if (retainedParent !== undefined) {
			throw new RetainedPromotionLedgerError('Inventory resume requires an independently verified parent report');
		}
		const parent = parentReport === undefined ? null : await validateSelfhostObservationParentReport(parentReport);
		const binding = parent === null ? undefined : {
			bytes: Buffer.from(parent.retained.serialized, 'utf8'),
			expectedSha256: parent.retained.sha256,
			expectedGeneration: parent.retained.ledger.generation,
		};
		const inventory = await collectSelfhostPromotionObservations({ fetchImpl, token, retainedParent: binding, completedPrefix: true });
		return { kind: 'inventory-only', inventory };
	} catch (error) {
		let kind = 'internal-error';
		if (error instanceof ObservationCollectionError) kind = error.kind;
		else if (error instanceof RetainedPromotionLedgerError) kind = 'invalid-parent';
		return { kind: 'rejected', ...createSelfhostObservationRejectionReport(kind) };
	}
}
