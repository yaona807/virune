import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { validateRetainedSelfhostPromotionLedger } from './validate-retained-selfhost-promotion-ledger.mjs';

const policyUrl = new URL('../.github/self-hosting/promotion-policy-v1.json', import.meta.url);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * Re-evaluate canonical history against the policy in this checkout. The
 * caller establishes ledger and checkout provenance independently. This
 * report cannot authorize publication or promotion.
 */
export async function replaySelfhostObservationLedger({ ledgerBytes, expectedLedgerSha256, expectedGeneration } = {}) {
	const ledger = await validateRetainedSelfhostPromotionLedger({
		bytes: ledgerBytes, expectedSha256: expectedLedgerSha256, expectedGeneration,
	});
	const [policyBytes, projection, evaluator] = await Promise.all([
		readFile(policyUrl),
		import('../packages/compiler/dist/src/selfhost/promotion-history-ledger-projection-v2.js'),
		import('../packages/compiler/dist/src/selfhost/promotion-policy-replay-v2.js'),
	]);
	const policy = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(policyBytes));
	const { historyInput, currentProductKnown, latestRunId, latestSequenceAt } =
		projection.projectPromotionHistoryLedgerV2(ledger.ledger);
	const stage = ledger.ledger.stage;
	const replay = evaluator.replayPromotionHistoryAgainstPolicyV2(policy, stage, historyInput);
	const report = {
		schemaVersion: 1,
		claim: 'required-selfhost-observation-ledger-replay',
		stage,
		publish: false,
		productionEligible: false,
		ledger: { sha256: ledger.sha256, generation: ledger.ledger.generation },
		policySha256: sha256(policyBytes),
		latestRun: { runId: latestRunId, sequenceAt: latestSequenceAt },
		currentProductKnown,
		replay: currentProductKnown ? replay : null,
	};
	const serialized = JSON.stringify(report);
	return { report, serialized, sha256: sha256(serialized) };
}
