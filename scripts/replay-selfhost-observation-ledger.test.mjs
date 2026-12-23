import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
	createPromotionHistoryLedgerV2, promotionHistoryMigrationV2,
} from '../packages/compiler/dist/src/selfhost/promotion-history-ledger-v2.js';
import { replaySelfhostObservationLedger as replay } from './replay-selfhost-observation-ledger.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const policyBytes = await readFile(new URL('../.github/self-hosting/promotion-policy-v1.json', import.meta.url));
const policyStage = JSON.parse(policyBytes).stages.find(stage => stage.id === 'required-selfhost');
const subjectId = 'c'.repeat(64);
const executionCommit = 'a'.repeat(40);
const run = {
	runId: '100', executionCommit, sequenceAt: '2026-12-05T18:47:00.000Z',
	freezeBoundary: null, promotionEffectiveAttemptCount: 1,
};
const attempt = {
	attempt: 1, startedAt: '2026-12-05T18:48:00.000Z', completedAt: '2026-12-05T19:00:00.000Z',
	providerConclusion: 'success',
};

function fixture({ missingEvidence, failed = false, gap = false } = {}) {
	const evidence = policyStage.requiredEvidence.filter(id => id !== missingEvidence).toSorted().map(id => ({
		id, status: failed && id === 'unit-tests' ? 'failed' : 'passed', sha256: 'd'.repeat(64),
	}));
	const observation = {
		version: 2, runId: run.runId, stage: 'required-selfhost', executionCommit, promotionSubjectId: subjectId,
		completedAt: '2026-12-05T18:59:00.000Z', outcome: failed ? 'product-failed' : 'passed',
		countsTowardPromotion: true, unexplainedDifferentials: 0, evidence,
	};
	const report = {
		schemaVersion: 1, claim: 'required-selfhost-promotion-observation', productionEligible: false,
		observationSha256: sha256(JSON.stringify(observation)), observation,
	};
	const artifact = { archiveSha256: '2'.repeat(64), bytesSha256: sha256(JSON.stringify(report)), observation };
	const canonical = createPromotionHistoryLedgerV2({
		version: 2, stage: 'required-selfhost', generation: 1, parentLedgerSha256: null, migration: promotionHistoryMigrationV2(),
		runs: [{ ...run, attempts: [{
			...attempt, providerConclusion: failed ? 'failure' : 'success',
			artifactState: gap ? 'missing' : 'valid', artifact: gap ? null : artifact,
		}] }],
	});
	return { ledgerBytes: Buffer.from(canonical.serialized), expectedLedgerSha256: canonical.sha256, expectedGeneration: 1 };
}

test('replays the exact ledger against the checked-in policy and binds the two inputs by digest', async () => {
	const options = fixture();
	const result = await replay(options);
	assert.deepEqual(result, await replay(options));
	assert.equal(result.sha256, sha256(result.serialized));
	assert.equal(result.report.policySha256, sha256(policyBytes));
	assert.deepEqual(result.report.ledger, { sha256: options.expectedLedgerSha256, generation: 1 });
	assert.deepEqual(result.report.latestRun, { runId: run.runId, sequenceAt: run.sequenceAt });
	assert.equal(result.report.currentProductKnown, true);
	assert.equal(result.report.replay.promotionSubjectId, subjectId);
	assert.equal(result.report.replay.successfulRuns, 1);
	assert.equal(result.report.replay.observationDays, 1);
	assert.equal(result.report.replay.historyThresholdsSatisfied, false);
	assert.equal(result.report.publish, false);
	assert.equal(result.report.productionEligible, false);
});

test('excludes old evidence under the current policy and preserves recorded product failures', async () => {
	const excluded = await replay(fixture({ missingEvidence: 'unit-tests' }));
	assert.equal(excluded.report.replay.successfulRuns, 0);
	assert.equal(excluded.report.replay.productInvalidated, false);
	assert.deepEqual(excluded.report.replay.excludedRuns[0].missingEvidence, ['unit-tests']);
	const failed = await replay(fixture({ failed: true }));
	assert.equal(failed.report.replay.productInvalidated, true);
	assert.equal(failed.report.replay.successfulRuns, 0);
});

test('reports an unresolved latest observation as unknown, never as a synthetic product identity', async () => {
	const { report } = await replay(fixture({ gap: true }));
	assert.equal(report.currentProductKnown, false);
	assert.equal(report.replay, null);
	assert.equal(report.latestRun.runId, run.runId);
	assert.equal(report.productionEligible, false);
	assert.equal(report.publish, false);
});

test('refuses a mismatching digest, generation, or noncanonical ledger bytes', async () => {
	const options = fixture();
	await assert.rejects(replay({ ...options, expectedLedgerSha256: '0'.repeat(64) }), /digest differs/u);
	await assert.rejects(replay({ ...options, expectedGeneration: 2 }), /generation differs/u);
	const bytes = Buffer.concat([options.ledgerBytes, Buffer.from('\n')]);
	await assert.rejects(replay({ ...options, ledgerBytes: bytes, expectedLedgerSha256: sha256(bytes) }), /not canonical/u);
});
