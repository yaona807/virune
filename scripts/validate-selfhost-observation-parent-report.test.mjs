import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createSelfhostObservationRejectionReport } from './create-selfhost-observation-rejection-report.mjs';
import { validateSelfhostObservationParentReport } from './validate-selfhost-observation-parent-report.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const source = { runId: '12345', attempt: 2, executionCommit: 'a'.repeat(40) };
const ledger = {
	version: 2, stage: 'required-selfhost', generation: 1, parentLedgerSha256: null,
	migration: { sourceHistoryVersion: 1, strategy: 'fresh-v2-no-backfill', promotionCreditRuns: 0, promotionCreditDays: 0,
		reason: 'v1-missing-promotion-subject-closure-and-current-required-evidence' },
	runs: [],
};
const ledgerBytes = Buffer.from(JSON.stringify(ledger));
const report = {
	schemaVersion: 1, claim: 'required-selfhost-observation-aggregation-result', stage: 'required-selfhost',
	source, publish: true, productionEligible: false, generation: 1, ledgerSha256: sha256(ledgerBytes),
};
const exactReport = Buffer.from(JSON.stringify(report));
const options = reportBytes => ({ reportBytes, ledgerBytes, expectedSource: { ...source, reportSha256: sha256(reportBytes) } });

test('verified report identity binds exactly one canonical ledger digest and generation', async () => {
	const result = await validateSelfhostObservationParentReport(options(exactReport));
	assert.equal(result.reportSha256, sha256(exactReport));
	assert.deepEqual(result.report, report);
	assert.deepEqual(result.retained.ledger, ledger);
	assert.equal(result.retained.sha256, report.ledgerSha256);
});

test('rejects unverified report bytes or source identity changed from provider metadata', async () => {
	for (const field of ['runId', 'attempt', 'executionCommit', 'reportSha256']) {
		const input = options(exactReport);
		input.expectedSource[field] = 'different';
		await assert.rejects(validateSelfhostObservationParentReport(input), /independently verified digest|different aggregation attempt/u);
	}
});

test('refusal, production claims, unknown fields, duplicate keys, and invalid encoding are never a parent', async () => {
	const refused = createSelfhostObservationRejectionReport('provider-unknown');
	for (const bytes of [
		Buffer.from(refused.serialized),
		Buffer.from(JSON.stringify({ ...report, productionEligible: true })),
		Buffer.from(JSON.stringify({ ...report, extra: true })),
		Buffer.from(exactReport.toString().replace('"generation":1', '"generation":1,"generation":1')),
		Buffer.from([0xff]),
	]) {
		await assert.rejects(validateSelfhostObservationParentReport(options(bytes)));
	}
});

test('an otherwise valid report cannot authenticate mismatching ledger bytes or generation', async () => {
	await assert.rejects(validateSelfhostObservationParentReport({
		...options(exactReport), ledgerBytes: Buffer.from('{}'),
	}), /Retained ledger digest differs/u);
	await assert.rejects(validateSelfhostObservationParentReport(options(Buffer.from(JSON.stringify({ ...report, generation: 2 })))),
		/Retained ledger generation differs/u);
});
