import { collectSelfhostPromotionObservations, ObservationCollectionError } from './collect-selfhost-promotion-observations.mjs';
import { createSelfhostObservationRejectionReport } from './create-selfhost-observation-rejection-report.mjs';
import { RetainedPromotionLedgerError } from './validate-retained-selfhost-promotion-ledger.mjs';

/**
 * Prepare read-only inputs for a later generation. This is not an aggregation
 * or publisher; a verified inventory alone cannot publish a ledger. Failures
 * expose a canonical refusal, never raw transport diagnostics or a fake gap.
 */
export async function inventorySelfhostObservationAggregation({ fetchImpl = fetch, token, retainedParent } = {}) {
	try {
		const inventory = await collectSelfhostPromotionObservations({ fetchImpl, token, retainedParent, completedPrefix: true });
		return { kind: 'inventory-only', inventory };
	} catch (error) {
		let kind = 'internal-error';
		if (error instanceof ObservationCollectionError) kind = error.kind;
		else if (error instanceof RetainedPromotionLedgerError) kind = 'invalid-parent';
		return { kind: 'rejected', ...createSelfhostObservationRejectionReport(kind) };
	}
}
