import { createHash } from 'node:crypto';
import { RetainedPromotionLedgerError, validateRetainedSelfhostPromotionLedger } from './validate-retained-selfhost-promotion-ledger.mjs';

const maximumParentReportBytes = 8 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function canonicalReport(value) {
	if (value?.schemaVersion !== 1 || value.claim !== 'required-selfhost-observation-aggregation-result'
		|| value.stage !== 'required-selfhost' || value.publish !== true || value.productionEligible !== false
		|| !Number.isSafeInteger(value.generation) || value.generation < 1
		|| typeof value.ledgerSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(value.ledgerSha256)
		|| typeof value.source?.runId !== 'string' || !/^[1-9][0-9]*$/u.test(value.source.runId)
		|| !Number.isSafeInteger(Number(value.source.runId))
		|| !Number.isSafeInteger(value.source.attempt) || value.source.attempt < 1
		|| typeof value.source.executionCommit !== 'string' || !/^[0-9a-f]{40}$/u.test(value.source.executionCommit)) {
		throw new RetainedPromotionLedgerError('Parent report is not a canonical published ledger result');
	}
	return {
		schemaVersion: 1, claim: 'required-selfhost-observation-aggregation-result', stage: 'required-selfhost',
		source: { runId: value.source.runId, attempt: value.source.attempt, executionCommit: value.source.executionCommit },
		publish: true, productionEligible: false, generation: value.generation, ledgerSha256: value.ledgerSha256,
	};
}

/**
 * Consume a prior generation only after the caller has independently bound
 * its report digest and source to trusted provider provenance. This checks
 * the two artifact contents, not provider authentication or lineage.
 */
export async function validateSelfhostObservationParentReport({ reportBytes, ledgerBytes, expectedSource } = {}) {
	if (!(reportBytes instanceof Uint8Array) || reportBytes.byteLength === 0
		|| reportBytes.byteLength > maximumParentReportBytes) {
		throw new RetainedPromotionLedgerError('Parent report size is outside the supported bound');
	}
	const reportSnapshot = Buffer.from(reportBytes);
	const reportSha256 = sha256(reportSnapshot);
	if (reportSha256 !== expectedSource?.reportSha256) {
		throw new RetainedPromotionLedgerError('Parent report bytes do not match the independently verified digest');
	}
	let parsed;
	try {
		parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(reportSnapshot));
	} catch {
		throw new RetainedPromotionLedgerError('Parent report is not valid UTF-8 JSON');
	}
	const report = canonicalReport(parsed);
	if (!reportSnapshot.equals(Buffer.from(JSON.stringify(report), 'utf8'))) {
		throw new RetainedPromotionLedgerError('Parent report bytes are not canonical');
	}
	if (report.source.runId !== expectedSource.runId || report.source.attempt !== expectedSource.attempt
		|| report.source.executionCommit !== expectedSource.executionCommit) {
		throw new RetainedPromotionLedgerError('Parent report belongs to a different aggregation attempt');
	}
	const retained = await validateRetainedSelfhostPromotionLedger({
		bytes: ledgerBytes, expectedSha256: report.ledgerSha256, expectedGeneration: report.generation,
	});
	return { report, reportSha256, retained };
}
