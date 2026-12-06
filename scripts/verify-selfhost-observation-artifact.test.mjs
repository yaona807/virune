import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { inventorySelfhostObservationAggregation, rehearseSelfhostObservationAggregation } from './inventory-selfhost-observation-aggregation.mjs';
import { verifySelfhostObservationArtifact } from './verify-selfhost-observation-artifact.mjs';

const workflowPath = '.github/workflows/selfhost-promotion-observation.yml';
const repository = { id: 1306100028, full_name: 'yaona807/virune', fork: false };
const executionCommit = 'a'.repeat(40);
const token = 'fixture-token';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function storedObservationZip(bytes) {
	const name = Buffer.from('observation.json');
	const local = Buffer.alloc(30);
	const central = Buffer.alloc(46);
	const close = Buffer.alloc(22);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt32LE(crc32(bytes), 14);
	local.writeUInt32LE(bytes.length, 18);
	local.writeUInt32LE(bytes.length, 22);
	local.writeUInt16LE(name.length, 26);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	local.copy(central, 6, 4, 28);
	close.writeUInt32LE(0x06054b50, 0);
	close.writeUInt16LE(1, 8);
	close.writeUInt16LE(1, 10);
	close.writeUInt32LE(central.length + name.length, 12);
	close.writeUInt32LE(local.length + name.length + bytes.length, 16);
	return Buffer.concat([local, name, bytes, central, name, close]);
}

function fixture({ reportDate = '2026-12-05T18:51:02.990Z', reportRunId = '301', status = 302, attempt = 2, changedArtifact = false, missingArtifact = false } = {}) {
	const canonicalReport = { version: 2, runId: reportRunId, stage: 'required-selfhost', executionCommit,
		promotionSubjectId: 'c'.repeat(64), completedAt: reportDate, outcome: 'product-failed', countsTowardPromotion: true,
		unexplainedDifferentials: 0, evidence: [{ id: 'unit-tests', status: 'failed', sha256: 'd'.repeat(64) }] };
	const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, claim: 'required-selfhost-promotion-observation',
		productionEligible: false, observationSha256: sha256(JSON.stringify(canonicalReport)), observation: canonicalReport }));
	const zip = storedObservationZip(bytes);
	const run = { runId: '301', executionCommit, sequenceAt: '2026-12-05T18:47:00.000Z', attempts: [...Array.from({ length: attempt - 1 }, () => ({})), {
		attempt: 2, providerConclusion: 'failure', startedAt: '2026-12-05T18:50:00.000Z', artifact: { state: 'available',
			id: '122', name: 'selfhost-promotion-observation-301-' + attempt, sizeInBytes: zip.length, providerDigest: 'sha256:' + sha256(zip) },
	}] };
	const calls = [];
	let inventoryListings = 0;
	const providerRun = { id: 301, run_attempt: attempt, workflow_id: 45, path: workflowPath, event: 'schedule',
		head_branch: 'main', head_sha: executionCommit, repository, head_repository: repository, status: 'completed',
		conclusion: 'failure', created_at: '2026-12-05T18:47:00Z', run_started_at: '2026-12-05T18:50:00Z', updated_at: '2026-12-05T18:53:40Z' };
	const fetchImpl = async (url, options) => {
		calls.push(url.pathname);
		if (url.hostname === 'artifact.blob.core.windows.net') {
			assert.equal(options.headers, undefined);
			return new Response(zip);
		}
		assert.equal(url.hostname, 'api.github.com');
		assert.equal(options.headers.Authorization, 'Bearer ' + token);
		if (url.pathname.endsWith('/workflows/selfhost-promotion-observation.yml')) {
			return Response.json({ id: 45, path: workflowPath });
		}
		if (url.pathname.endsWith('/workflows/45/runs')) {
			return Response.json({ total_count: 1, workflow_runs: [providerRun] });
		}
		if (url.pathname.endsWith('/runs/301/artifacts')) {
			inventoryListings++;
			const artifacts = missingArtifact ? [] : [{
				id: changedArtifact && inventoryListings > 1 ? 123 : 122,
				name: 'selfhost-promotion-observation-301-' + attempt,
				expired: false, size_in_bytes: zip.length, digest: 'sha256:' + sha256(zip),
				workflow_run: { id: 301, head_branch: 'main', head_sha: executionCommit,
					repository_id: repository.id, head_repository_id: repository.id },
			}];
			return Response.json({ total_count: artifacts.length, artifacts });
		}
		if (url.pathname.endsWith('/runs/301/attempts/' + attempt)) {
			return Response.json(providerRun);
		}
		if (url.pathname.endsWith('/runs/301/attempts/' + attempt + '/jobs')) {
			return Response.json({ total_count: 1, jobs: [{ id: 8901, run_id: 301, run_attempt: attempt, head_sha: executionCommit,
				name: 'Assemble canonical observation', status: 'completed', conclusion: 'success',
				started_at: '2026-12-05T18:51:00Z', completed_at: '2026-12-05T18:51:02Z' }] });
		}
		assert.ok(url.pathname.endsWith('/artifacts/122/zip'));
		return new Response(null, { status, headers: { location: 'https://artifact.blob.core.windows.net/archive.zip' } });
	};
	return { options: { run, attempt, token, fetchImpl }, calls, canonicalReport, archiveSha256: sha256(zip), bytesSha256: sha256(bytes) };
}

test('joins authenticated attempt identity and ZIP integrity with an independently bound product failure', async () => {
	const { options, canonicalReport, archiveSha256, bytesSha256 } = fixture();
	assert.deepEqual(await verifySelfhostObservationArtifact(options), {
		runId: '301', attempt: 2, executionCommit, archiveSha256, bytesSha256,
		artifactId: '122', assemblyJobId: '8901', observation: canonicalReport,
	});
});

test('does not download an expired, missing, or wrong-attempt observation', async () => {
	for (const patch of [{ state: 'expired' }, { state: 'missing' }, { name: 'selfhost-promotion-observation-301-1' }]) {
		const { options, calls } = fixture();
		Object.assign(options.run.attempts[1].artifact, patch);
		await assert.rejects(verifySelfhostObservationArtifact(options), { kind: 'attempt-gap' });
		assert.deepEqual(calls, []);
	}
});

test('rejects mismatched run reports and report times after assembly even before the later provider update', async () => {
	await assert.rejects(verifySelfhostObservationArtifact(fixture({ reportRunId: '302' }).options), /expected 301/u);
	await assert.rejects(verifySelfhostObservationArtifact(fixture({ reportDate: '2026-12-05T18:51:03.000Z' }).options), /execution interval/u);
});

test('provider disappearance after a successful listing is never an absence result', async () => {
	await assert.rejects(verifySelfhostObservationArtifact(fixture({ status: 404 }).options), { name: 'ObservationDownloadError' });
});

test('does not download if the exact attempt source has changed since the inventory', async () => {
	for (const [target, key, value] of [
		['attempt', 'startedAt', undefined],
		['attempt', 'startedAt', '2026-12-05T18:51:01.000Z'],
		['attempt', 'providerConclusion', 'success'],
		['run', 'sequenceAt', '2026-12-05T18:46:00.000Z'],
	]) {
		const { options, calls } = fixture();
		const row = target === 'attempt' ? options.run.attempts[1] : options.run;
		row[key] = value;
		await assert.rejects(verifySelfhostObservationArtifact(options), /changed since the formal inventory/u);
		assert.ok(calls.every(call => !call.endsWith('/zip')));
	}
});

test('read-only inventory verification retains exact product failures without making a promotion or publication decision', async () => {
	const { options: { fetchImpl, token }, canonicalReport, calls } = fixture({ attempt: 1 });
	const result = await inventorySelfhostObservationAggregation({ fetchImpl, token, verifyNewEvidence: true });
	assert.equal(result.kind, 'verified-inputs-only');
	assert.equal(result.evidence.length, 1);
	assert.deepEqual(result.evidence[0].observation, canonicalReport);
	assert.equal(result.evidence[0].observation.outcome, 'product-failed');
	assert.equal(Object.hasOwn(result, 'publish'), false);
	assert.equal(calls.filter(call => call.endsWith('/runs/301/artifacts')).length, 2);
});

test('missing evidence in a successful listing stays metadata and never triggers a download', async () => {
	const { options: { fetchImpl, token }, calls } = fixture({ attempt: 1, missingArtifact: true });
	const result = await inventorySelfhostObservationAggregation({ fetchImpl, token, verifyNewEvidence: true });
	assert.equal(result.kind, 'verified-inputs-only');
	assert.deepEqual(result.evidence, []);
	assert.equal(result.inventory.runs[0].attempts[0].artifact.state, 'missing');
	assert.equal(calls.some(call => call.endsWith('/zip')), false);
});

test('failed verification or changed inventory exposes refusal only, never partial success', async () => {
	for (const [overrides, rejection] of [
		[{ status: 404 }, 'provider-unknown'],
		[{ reportRunId: '302' }, 'invalid-evidence'],
		[{ changedArtifact: true }, 'incomplete-inventory'],
	]) {
		const { options: { fetchImpl, token } } = fixture({ attempt: 1, ...overrides });
		const result = await inventorySelfhostObservationAggregation({ fetchImpl, token, verifyNewEvidence: true });
		assert.equal(result.kind, 'rejected');
		assert.equal(result.report.rejection, rejection);
		assert.equal(result.report.publish, false);
		assert.equal(Object.hasOwn(result, 'inventory'), false);
		assert.equal(Object.hasOwn(result, 'evidence'), false);
	}
});

test('verified retained history does not download or recategorize a retained attempt', async () => {
	const { options: { fetchImpl, token }, canonicalReport, archiveSha256, bytesSha256, calls } = fixture({ attempt: 1 });
	const ledgerBytes = Buffer.from(JSON.stringify({
		version: 2, stage: 'required-selfhost', generation: 1, parentLedgerSha256: null,
		migration: { sourceHistoryVersion: 1, strategy: 'fresh-v2-no-backfill', promotionCreditRuns: 0, promotionCreditDays: 0,
			reason: 'v1-missing-promotion-subject-closure-and-current-required-evidence' },
		runs: [{ runId: '301', sequenceAt: '2026-12-05T18:47:00.000Z', executionCommit, freezeBoundary: null,
			promotionEffectiveAttemptCount: 1, attempts: [{ attempt: 1, startedAt: '2026-12-05T18:50:00.000Z',
				completedAt: '2026-12-05T18:53:00.000Z', providerConclusion: 'failure', artifactState: 'valid',
				artifact: { archiveSha256, bytesSha256, observation: canonicalReport },
			}],
		}],
	}));
	const source = { runId: '500', attempt: 1, executionCommit };
	const reportBytes = Buffer.from(JSON.stringify({
		schemaVersion: 1, claim: 'required-selfhost-observation-aggregation-result', stage: 'required-selfhost',
		source, publish: true, productionEligible: false, generation: 1, ledgerSha256: sha256(ledgerBytes),
	}));
	const result = await inventorySelfhostObservationAggregation({
		fetchImpl, token, verifyNewEvidence: true,
		parentReport: { reportBytes, ledgerBytes, expectedSource: { ...source, reportSha256: sha256(reportBytes) } },
	});
	assert.equal(result.kind, 'verified-inputs-only');
	assert.deepEqual(result.evidence, []);
	assert.deepEqual(result.inventory.runs[0].retainedAttemptNumbers, [1]);
	assert.equal(calls.some(call => call.endsWith('/jobs') || call.endsWith('/zip')), false);
});

test('rehearsal carries verified archive failures through the current policy', async () => {
	const { options: { fetchImpl, token }, calls } = fixture({ attempt: 1 });
	const completedAt = '2026-12-05T18:53:00.000Z';
	const result = await rehearseSelfhostObservationAggregation({
		fetchImpl, token, completionReceipts: [{
			runId: '301', attempt: 1, executionCommit, startedAt: '2026-12-05T18:50:00.000Z',
			providerConclusion: 'failure', earliestCompletedAt: completedAt, latestCompletedAt: completedAt,
		}],
	});
	assert.equal(result.kind, 'offline-replay-only');
	assert.equal(result.report.currentProductKnown, true);
	assert.equal(result.report.replay.productInvalidated, true);
	assert.equal(result.report.replay.successfulRuns, 0);
	assert.equal(result.report.publish, false);
	assert.equal(result.report.productionEligible, false);
	assert.equal(result.sha256, sha256(result.serialized));
	assert.equal(calls.filter(call => call.endsWith('/zip')).length, 1);
});
