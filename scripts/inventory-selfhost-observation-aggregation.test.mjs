import assert from 'node:assert/strict';
import test from 'node:test';
import { inventorySelfhostObservationAggregation, rehearseSelfhostObservationAggregation } from './inventory-selfhost-observation-aggregation.mjs';

const workflow = '.github/workflows/selfhost-promotion-observation.yml';

test('an outage produces a repeatable report, not a normal missing observation', async () => {
	const options = { fetchImpl: () => new Response('test-only-server-secret', { status: 503 }) };
	const rejected = await inventorySelfhostObservationAggregation(options);
	assert.equal(rejected.kind, 'rejected');
	assert.equal(rejected.report.rejection, 'provider-unknown');
	assert.equal(rejected.report.publish, false);
	assert.equal(Object.hasOwn(rejected, 'inventory'), false);
	assert.doesNotMatch(rejected.serialized, /test-only-server-secret/u);
	assert.deepEqual(await inventorySelfhostObservationAggregation(options), rejected);
});

test('a contradictory parent yields a distinct refusal without accessing a provider', async () => {
	let contacted = false;
	const rejected = await inventorySelfhostObservationAggregation({
		retainedParent: { bytes: Buffer.from('{}'), expectedGeneration: 1, expectedSha256: '0'.repeat(64) },
		fetchImpl: () => { contacted = true; return new Response(null, { status: 500 }); },
	});
	assert.equal(contacted, false);
	assert.equal(rejected.kind, 'rejected');
	assert.equal(rejected.report.rejection, 'invalid-parent');
	assert.equal(rejected.report.publish, false);
});

test('an empty but valid inventory is not a failed check or a publishable generation', async () => {
	let count = 0;
	const result = await inventorySelfhostObservationAggregation({
		fetchImpl(url) {
			count++;
			return url.pathname.endsWith('.yml')
				? Response.json({ id: 10, path: workflow })
				: Response.json({ total_count: 0, workflow_runs: [] });
		},
	});
	assert.equal(count, 3);
	assert.equal(result.kind, 'inventory-only');
	assert.deepEqual(result.inventory.runs, []);
	assert.equal(result.inventory.stoppedAt, null);
	assert.equal(Object.hasOwn(result, 'publish'), false);
	assert.equal(Object.hasOwn(result, 'report'), false);
});

test('a bad or conflicting parent report refuses inventory before provider access', async () => {
	const parentReport = { reportBytes: Buffer.from('{}'), expectedSource: { reportSha256: '0'.repeat(64) } };
	for (const extra of [{ parentReport }, { parentReport, retainedParent: {} }]) {
		let contacted = false;
		const result = await inventorySelfhostObservationAggregation({
			...extra, fetchImpl: () => { contacted = true; return new Response(null, { status: 500 }); },
		});
		assert.equal(contacted, false);
		assert.equal(result.kind, 'rejected');
		assert.equal(result.report.rejection, 'invalid-parent');
	}
});

function rehearsalFixture() {
	const repository = { id: 1306100028, full_name: 'yaona807/virune', fork: false };
	const run = {
		id: 200, workflow_id: 10, run_attempt: 1, path: workflow,
		event: 'schedule', head_branch: 'main', repository, head_repository: repository, head_sha: 'a'.repeat(40),
		status: 'completed', conclusion: 'failure', created_at: '2026-12-05T18:47:00Z',
		run_started_at: '2026-12-05T18:48:00Z', updated_at: '2026-12-05T19:05:00Z',
	};
	const completedAt = '2026-12-05T19:00:00.000Z';
	return {
		fetchImpl(url) {
			if (url.pathname.endsWith('.yml')) return Response.json({ id: run.workflow_id, path: workflow });
			if (url.pathname.endsWith('/workflows/10/runs')) return Response.json({ total_count: 1, workflow_runs: [run] });
			if (url.pathname.endsWith('/runs/200/attempts/1')) return Response.json(run);
			assert.ok(url.pathname.endsWith('/runs/200/artifacts'));
			return Response.json({ total_count: 0, artifacts: [] });
		},
		completionReceipts: [{
			runId: '200', attempt: 1, executionCommit: run.head_sha, startedAt: '2026-12-05T18:48:00.000Z',
			providerConclusion: run.conclusion, earliestCompletedAt: completedAt, latestCompletedAt: completedAt,
		}],
	};
}

test('rehearsal replays a verified missing artifact as unknown without a publishable result', async () => {
	const options = rehearsalFixture();
	const result = await rehearseSelfhostObservationAggregation(options);
	assert.equal(result.kind, 'offline-replay-only');
	assert.equal(result.report.latestRun.runId, '200');
	assert.equal(result.report.currentProductKnown, false);
	assert.equal(result.report.replay, null);
	assert.equal(result.report.publish, false);
	assert.equal(result.report.productionEligible, false);
	assert.equal(Object.hasOwn(result, 'ledgerBytes'), false);
	assert.deepEqual(result, await rehearseSelfhostObservationAggregation(options));
});

test('rehearsal refuses absent and bounded receipts rather than using provider update time', async () => {
	const options = rehearsalFixture();
	const receipt = options.completionReceipts[0];
	for (const completionReceipts of [[], [{ ...receipt, latestCompletedAt: '2026-12-05T19:05:00.000Z' }]]) {
		const result = await rehearseSelfhostObservationAggregation({ ...options, completionReceipts });
		assert.equal(result.kind, 'rejected');
		assert.equal(result.report.rejection, 'attempt-gap');
		assert.equal(result.report.publish, false);
		assert.equal(Object.hasOwn(result.report, 'ledger'), false);
	}
});

test('rehearsal preserves provider refusal without constructing a gap', async () => {
	const fetchImpl = () => new Response('test-only-error', { status: 503 });
	const result = await rehearseSelfhostObservationAggregation({ fetchImpl });
	assert.deepEqual(result, await inventorySelfhostObservationAggregation({ fetchImpl, verifyNewEvidence: true }));
	assert.equal(result.report.rejection, 'provider-unknown');
	assert.doesNotMatch(result.serialized, /test-only-error/u);
});
