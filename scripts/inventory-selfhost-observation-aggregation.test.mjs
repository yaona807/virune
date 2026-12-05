import assert from 'node:assert/strict';
import test from 'node:test';
import { inventorySelfhostObservationAggregation } from './inventory-selfhost-observation-aggregation.mjs';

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
