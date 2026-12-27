import { assembleSelfhostObservationLedgerDraft } from './assemble-selfhost-observation-ledger-draft.mjs';
import { replaySelfhostObservationLedger } from './replay-selfhost-observation-ledger.mjs';
import { collectSelfhostPromotionObservations, ObservationCollectionError } from './collect-selfhost-promotion-observations.mjs';
import { createSelfhostObservationRejectionReport } from './create-selfhost-observation-rejection-report.mjs';
import { ObservationDownloadError } from './read-selfhost-observation-download.mjs';
import { verifySelfhostObservationArtifact } from './verify-selfhost-observation-artifact.mjs';
import { validateSelfhostObservationParentReport } from './validate-selfhost-observation-parent-report.mjs';
import { RetainedPromotionLedgerError } from './validate-retained-selfhost-promotion-ledger.mjs';

/**
 * Prepare read-only inputs for a later generation. This is not an aggregation
 * or publisher. Optional evidence verification checks only new available
 * artifacts; it does not classify missing or expired attempts as ledger gaps. Failures
 * expose a canonical refusal, never raw transport diagnostics or a fake gap.
 */
export async function inventorySelfhostObservationAggregation({ fetchImpl = fetch, token, retainedParent, parentReport, verifyNewEvidence = false } = {}) {
	try {
		if (typeof verifyNewEvidence !== 'boolean') {
			throw new ObservationCollectionError('invalid-provider-data', 'Evidence verification mode must be boolean');
		}
		if (retainedParent !== undefined) {
			throw new RetainedPromotionLedgerError('Inventory resume requires an independently verified parent report');
		}
		const parent = parentReport === undefined ? null : await validateSelfhostObservationParentReport(parentReport);
		const binding = parent === null ? undefined : {
			bytes: Buffer.from(parent.retained.serialized, 'utf8'),
			expectedSha256: parent.retained.sha256,
			expectedGeneration: parent.retained.ledger.generation,
		};
		const options = { fetchImpl, token, retainedParent: binding, completedPrefix: true };
		const inventory = await collectSelfhostPromotionObservations(options);
		if (!verifyNewEvidence) return { kind: 'inventory-only', inventory };

		const evidence = [];
		for (const run of inventory.runs) {
			const retained = new Set(run.retainedAttemptNumbers ?? []);
			for (const { attempt, artifact } of run.attempts) {
				if (retained.has(attempt) || artifact.state !== 'available') continue;
				evidence.push(await verifySelfhostObservationArtifact({ run, attempt, token, fetchImpl }));
			}
		}
		if (evidence.length > 0) {
			const checkedAgain = await collectSelfhostPromotionObservations(options);
			if (JSON.stringify(inventory) !== JSON.stringify(checkedAgain)) {
				throw new ObservationCollectionError('incomplete-inventory', 'Formal inventory changed during evidence verification');
			}
		}
		return { kind: 'verified-inputs-only', inventory, evidence };
	} catch (error) {
		let kind = 'internal-error';
		if (error instanceof ObservationCollectionError) kind = error.kind;
		else if (error instanceof ObservationDownloadError) kind = 'provider-unknown';
		else if (error instanceof RetainedPromotionLedgerError) kind = 'invalid-parent';
		return { kind: 'rejected', ...createSelfhostObservationRejectionReport(kind) };
	}
}

/**
 * Rehearse aggregation without a write or a publishable artifact. The caller
 * must independently authenticate exact attempt completion receipts and any
 * retained parent. Provider update times are never substituted for receipts.
 */
export async function rehearseSelfhostObservationAggregation({
	fetchImpl = fetch, token, parentReport, completionReceipts = [],
} = {}) {
	const verified = await inventorySelfhostObservationAggregation({
		fetchImpl, token, parentReport, verifyNewEvidence: true,
	});
	if (verified.kind === 'rejected') return verified;

	let draft;
	try {
		draft = await assembleSelfhostObservationLedgerDraft({ verified, completionReceipts, parentReport });
	} catch (error) {
		const kind = error instanceof ObservationCollectionError ? error.kind
			: error instanceof RetainedPromotionLedgerError ? 'invalid-parent' : 'internal-error';
		return { kind: 'rejected', ...createSelfhostObservationRejectionReport(kind) };
	}

	try {
		const replay = await replaySelfhostObservationLedger({
			ledgerBytes: Buffer.from(draft.serialized, 'utf8'),
			expectedLedgerSha256: draft.sha256,
			expectedGeneration: draft.ledger.generation,
		});
		return { kind: 'offline-replay-only', ...replay };
	} catch {
		return { kind: 'rejected', ...createSelfhostObservationRejectionReport('policy-error') };
	}
}
