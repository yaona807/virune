import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { assembleSelfhostObservationLedgerDraft as assemble } from './assemble-selfhost-observation-ledger-draft.mjs';

const executionCommit = 'a'.repeat(40);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const sequenceAt = '2026-12-05T18:47:00.000Z';
const startedAt = '2026-12-05T18:48:00.000Z';
const completedAt = '2026-12-05T19:00:00.000Z';

function input({ artifactState = 'available', runId = '100', conclusion = 'failure' } = {}) {
	const observation = {
		version: 2, runId, stage: 'required-selfhost', executionCommit, promotionSubjectId: 'c'.repeat(64),
		completedAt: '2026-12-05T18:59:00.000Z', outcome: 'product-failed', countsTowardPromotion: true,
		unexplainedDifferentials: 0, evidence: [{ id: 'unit-tests', status: 'failed', sha256: 'd'.repeat(64) }],
	};
	const archiveSha256 = '1'.repeat(64);
	const report = { schemaVersion: 1, claim: 'required-selfhost-promotion-observation', productionEligible: false,
		observationSha256: sha256(JSON.stringify(observation)), observation };
	const artifact = { state: artifactState, id: '44', providerDigest: 'sha256:' + archiveSha256 };
	const inventory = {
		version: 1, repository: 'yaona807/virune', workflow: '.github/workflows/selfhost-promotion-observation.yml',
		stoppedAt: null, runs: [{ runId, sequenceAt, executionCommit, attempts: [{
			attempt: 1, startedAt, providerConclusion: conclusion, artifact,
		}] }],
	};
	const evidence = artifactState === 'available' ? [{ runId, attempt: 1, executionCommit, artifactId: artifact.id,
		archiveSha256, bytesSha256: sha256(JSON.stringify(report)), observation }] : [];
	const completionReceipts = [{ runId, attempt: 1, executionCommit, startedAt, providerConclusion: conclusion,
		earliestCompletedAt: completedAt, latestCompletedAt: completedAt }];
	return { verified: { kind: 'verified-inputs-only', inventory, evidence }, completionReceipts };
}

function trustedParent(draft) {
	const source = { runId: '12345', attempt: 2, executionCommit };
	const report = {
		schemaVersion: 1, claim: 'required-selfhost-observation-aggregation-result', stage: 'required-selfhost',
		source, publish: true, productionEligible: false, generation: draft.ledger.generation, ledgerSha256: draft.sha256,
	};
	const reportBytes = Buffer.from(JSON.stringify(report));
	return { reportBytes, ledgerBytes: Buffer.from(draft.serialized),
		expectedSource: { ...source, reportSha256: sha256(reportBytes) } };
}

test('offline generation binds a verified archive and never reports publication or policy', async () => {
	const options = input();
	const draft = await assemble(options);
	assert.equal(draft.kind, 'canonical-draft-only');
	assert.equal(draft.ledger.generation, 1);
	assert.equal(draft.sha256, sha256(draft.serialized));
	assert.equal(draft.ledger.runs[0].attempts[0].artifact.observation.outcome, 'product-failed');
	assert.equal(draft.ledger.runs[0].promotionEffectiveAttemptCount, 1);
	assert.equal(Object.hasOwn(draft, 'publish'), false);
	assert.deepEqual(draft, await assemble(options));
});

test('only a proven missing current artifact becomes a tombstone', async () => {
	const draft = await assemble(input({ artifactState: 'missing' }));
	assert.equal(draft.ledger.runs[0].attempts[0].artifactState, 'missing');
	assert.equal(draft.ledger.runs[0].attempts[0].artifact, null);
	await assert.rejects(assemble(input({ artifactState: 'expired' })), { kind: 'invalid-evidence' });
	const unverifiable = input();
	unverifiable.verified.evidence = [];
	await assert.rejects(assemble(unverifiable), { kind: 'invalid-evidence' });
});

test('refuses stale receipts, imprecise timing, or duplicate and unmatched evidence', async () => {
	const stale = input();
	stale.completionReceipts[0].startedAt = sequenceAt;
	await assert.rejects(assemble(stale), { kind: 'attempt-gap' });
	const bounded = input();
	bounded.completionReceipts[0].earliestCompletedAt = startedAt;
	await assert.rejects(assemble(bounded), /Exact attempt completion is not established/u);
	const duplicate = input();
	duplicate.verified.evidence.push(duplicate.verified.evidence[0]);
	await assert.rejects(assemble(duplicate), /Duplicate attempt evidence/u);
	const unmatched = input();
	unmatched.completionReceipts.push({ ...unmatched.completionReceipts[0], attempt: 2 });
	await assert.rejects(assemble(unmatched), /Unmatched attempt evidence/u);
	const wrongArchive = input();
	wrongArchive.verified.evidence[0].archiveSha256 = '0'.repeat(64);
	await assert.rejects(assemble(wrongArchive), { kind: 'invalid-evidence' });
});

test('a pending successor freezes the cutoff without becoming a formal observation', async () => {
	const options = input({ artifactState: 'missing' });
	options.verified.inventory.stoppedAt = { runId: '101', sequenceAt: completedAt, executionCommit };
	const draft = await assemble(options);
	assert.equal(draft.ledger.runs.length, 1);
	assert.deepEqual(draft.ledger.runs[0].freezeBoundary, options.verified.inventory.stoppedAt);
	assert.equal(draft.ledger.runs[0].promotionEffectiveAttemptCount, 0);
	const failure = input();
	failure.verified.inventory.stoppedAt = options.verified.inventory.stoppedAt;
	await assert.rejects(assemble(failure), /overlapping initial product failure/u);
});

test('keeps prior evidence byte-for-byte after expiry and refuses unverified replacements', async () => {
	const parent = await assemble(input());
	const options = input({ artifactState: 'expired' });
	options.parentReport = trustedParent(parent);
	options.verified.inventory.retainedLedgerSha256 = parent.sha256;
	options.completionReceipts = [];
	const draft = await assemble(options);
	assert.equal(draft.ledger.parentLedgerSha256, parent.sha256);
	assert.equal(draft.ledger.generation, 2);
	assert.deepEqual(draft.ledger.runs[0].attempts[0], parent.ledger.runs[0].attempts[0]);
	options.completionReceipts = input().completionReceipts;
	await assert.rejects(assemble(options), /Retained attempt must not be replaced/u);
});
