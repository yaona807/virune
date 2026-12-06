import { classifySelfhostAttemptCutoff } from './classify-selfhost-attempt-cutoff.mjs';
import { ObservationCollectionError } from './collect-selfhost-promotion-observations.mjs';
import { validateSelfhostObservationParentReport } from './validate-selfhost-observation-parent-report.mjs';

function refuse(kind, reason) {
	throw new ObservationCollectionError(kind, reason);
}

function attemptKey(runId, attempt) {
	if (typeof runId !== 'string' || !/^[1-9][0-9]*$/u.test(runId)
		|| !Number.isSafeInteger(attempt) || attempt < 1) {
		refuse('attempt-gap', 'Invalid attempt key');
	}
	return runId + '/' + attempt;
}

function indexAttempts(rows) {
	if (!Array.isArray(rows)) refuse('attempt-gap', 'Attempt evidence must be a list');
	const indexed = new Map();
	for (const row of rows) {
		const key = attemptKey(row?.runId, row?.attempt);
		if (indexed.has(key)) refuse('attempt-gap', 'Duplicate attempt evidence: ' + key);
		indexed.set(key, row);
	}
	return indexed;
}

function requireMatchingAttempt(run, listed, value) {
	if (value?.executionCommit !== run.executionCommit || value?.startedAt !== listed.startedAt
		|| value?.providerConclusion !== listed.providerConclusion) {
		refuse('attempt-gap', 'Attempt provenance does not match the verified inventory');
	}
}

function draftAttempt(run, listed, retained, completion, evidence, last) {
	if (retained !== undefined) {
		if (completion !== undefined || evidence !== undefined || retained.attempt !== listed.attempt) {
			refuse('attempt-gap', 'Retained attempt must not be replaced');
		}
		requireMatchingAttempt(run, listed, { ...retained, executionCommit: run.executionCommit });
		return retained;
	}

	requireMatchingAttempt(run, listed, completion);
	const { earliestCompletedAt, latestCompletedAt } = completion;
	// The current ledger records an exact timestamp, not an inferred point
	// inside a range. Ambiguous or merely bounded timestamps remain a refusal.
	if (earliestCompletedAt !== latestCompletedAt) {
		refuse('attempt-gap', 'Exact attempt completion is not established');
	}
	const identity = {
		attempt: listed.attempt, startedAt: listed.startedAt, completedAt: latestCompletedAt,
		providerConclusion: listed.providerConclusion,
	};
	if (listed.artifact.state === 'missing' && last && evidence === undefined) {
		return { ...identity, artifactState: 'missing', artifact: null };
	}
	if (listed.artifact.state !== 'available' || evidence?.executionCommit !== run.executionCommit
		|| evidence?.artifactId !== listed.artifact.id
		|| (listed.artifact.providerDigest !== null && listed.artifact.providerDigest !== 'sha256:' + evidence.archiveSha256)) {
		refuse('invalid-evidence', 'Missing or contradictory verified archive for the exact attempt');
	}
	const { archiveSha256, bytesSha256, observation } = evidence;
	return { ...identity, artifactState: 'valid', artifact: { archiveSha256, bytesSha256, observation } };
}

function runIdentity(run) {
	return { runId: run.runId, sequenceAt: run.sequenceAt, executionCommit: run.executionCommit };
}

/**
 * Assemble only an offline, canonical ledger draft. The input inventory must
 * come from the verified collector, and completion receipts must be
 * independently authenticated by the caller. No provider clock is inferred.
 * This does not replay policy, publish a generation, or change eligibility.
 */
export async function assembleSelfhostObservationLedgerDraft({ verified, completionReceipts, parentReport } = {}) {
	const inventory = verified?.inventory;
	if (verified?.kind !== 'verified-inputs-only' || inventory?.version !== 1
		|| inventory.repository !== 'yaona807/virune'
		|| inventory.workflow !== '.github/workflows/selfhost-promotion-observation.yml'
		|| !Array.isArray(inventory.runs) || !Object.hasOwn(inventory, 'stoppedAt')) {
		refuse('incomplete-inventory', 'Expected the verified completed-prefix inventory');
	}
	if (inventory.runs.length === 0) refuse('incomplete-inventory', 'There are no completed observations');
	const prior = parentReport === undefined ? null : (await validateSelfhostObservationParentReport(parentReport)).retained;
	if ((inventory.retainedLedgerSha256 ?? null) !== (prior?.sha256 ?? null)) {
		refuse('invalid-parent', 'Verified inventory is not bound to this retained ledger');
	}
	const completions = indexAttempts(completionReceipts);
	const evidence = indexAttempts(verified.evidence);
	const runs = inventory.runs.map((run, index) => {
		const retainedRun = prior?.ledger.runs[index];
		if (retainedRun !== undefined && (
			retainedRun.runId !== run.runId || retainedRun.sequenceAt !== run.sequenceAt || retainedRun.executionCommit !== run.executionCommit
		)) refuse('invalid-parent', 'Retained run differs from the verified inventory');
		const next = inventory.runs[index + 1] ?? inventory.stoppedAt;
		const freezeBoundary = next === null ? null : runIdentity(next);
		const attempts = run.attempts.map((listed, attemptIndex) => {
			const key = attemptKey(run.runId, listed.attempt);
			const result = draftAttempt(run, listed, retainedRun?.attempts[attemptIndex],
				completions.get(key), evidence.get(key), attemptIndex === run.attempts.length - 1);
			completions.delete(key);
			evidence.delete(key);
			return result;
		});
		const promotionEffectiveAttemptCount = freezeBoundary === null ? attempts.length : attempts.filter(attempt =>
			classifySelfhostAttemptCutoff({
				earliestCompletedAt: attempt.completedAt, latestCompletedAt: attempt.completedAt,
				nextRunSequenceAt: freezeBoundary.sequenceAt,
			}) === 'before-cutoff').length;
		return { ...runIdentity(run), freezeBoundary, promotionEffectiveAttemptCount, attempts };
	});
	if (completions.size > 0 || evidence.size > 0) refuse('attempt-gap', 'Unmatched attempt evidence');
	const {
		createPromotionHistoryLedgerV2, promotionHistoryMigrationV2,
	} = await import('../packages/compiler/dist/src/selfhost/promotion-history-ledger-v2.js');
	const draft = createPromotionHistoryLedgerV2({
		version: 2, stage: 'required-selfhost', generation: (prior?.ledger.generation ?? 0) + 1,
		parentLedgerSha256: prior?.sha256 ?? null, migration: promotionHistoryMigrationV2(), runs,
	}, prior?.ledger);
	return { kind: 'canonical-draft-only', ...draft };
}
