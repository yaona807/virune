import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceFor } from './cases.mjs';
import { probe } from './local-probe.mjs';
import { classify, measure } from './measure.mjs';

test('an unknown target, a missed positive and a missing method answer stay distinct', () => {
	assert.equal(classify('yes', 'no'), 'FN');
	assert.equal(classify('yes', 'unknown'), 'abstain');
	assert.equal(classify('unknown', 'unknown'), 'expectedUnknown');
	assert.equal(classify('unknown', 'no'), 'overclaim');
	assert.equal(classify('unknown', 'yes'), 'overclaim');
	assert.equal(classify('no', 'no-answer'), 'no-answer');
	assert.throws(() => classify('yes', ''));
});

test('default replay scores static route questions separately from behavior and scope', async () => {
	const result = await measure();
	assert.equal(result.runLocal, false);
	assert.equal(result.calibration.size, 3);
	assert.equal(result.evaluation.size, 19);
	assert.equal(result.rows.length, 24);
	assert.ok(result.rows.every(row => !('probes' in row) && !('full' in row)));
	assert.equal('shortcuts' in result.evaluation, false);
	assert.deepEqual(result.scope, [{ id: 'extra-root', status: 'outside' }, { id: 'rejected', status: 'rejected' }]);
	for (const matrix of Object.values(result.evaluation.static)) {
		assert.equal(Object.values(matrix).reduce((a, b) => a + b), 19);
	}
	assert.deepEqual(result.evaluation.static.routes, { TP: 7, TN: 9, expectedUnknown: 3 });
	const row = id => result.rows.find(r => r.id === id);
	assert.equal(row('binding-alias').answers.text, 'no');
	assert.equal(row('binding-alias').answers.routes, 'yes');
	assert.equal(row('unreachable-helper').answers.routes, 'no');
	assert.equal(row('double-quote').answers.count, 'yes');
	assert.equal(row('double-quote').answers.routes, 'no');
	assert.equal(row('dead-branch').answers.routes, 'yes');
	assert.equal(row('dead-branch').expected.sends, 0);
	assert.equal(row('signature-change').signatureChanged, true);
	assert.equal(row('extra-root').answers.routes, 'no');
	assert.ok(row('rejected').errors[1].length);
	assert.equal(row('rejected').answers, undefined);
});

test('paired representation control preserves the route question on both sides', async () => {
	const [original, control] = [await measure(), await measure({ binary: true })];
	assert.notEqual(original.rows[0].hashes[0], control.rows[0].hashes[0]);
	for (const [i, row] of original.rows.entries()) {
		const other = control.rows[i];
		assert.equal(other.id, row.id);
		assert.equal(other.answers?.routes, row.answers?.routes);
		assert.equal(sourceFor(row.id, true), sourceFor(row.id, false).replaceAll('=> -1', '=> 0 - 1'));
	}
});

test('no file argument, scope control or inherited name can become a probe', async () => {
	for (const id of ['../src/main.virune', 'extra-root', 'rejected', 'constructor', '__proto__', {}]) {
		await assert.rejects(probe(id, false), /Outside/);
	}
	await assert.rejects(measure({ runLocal: 'false' }), /boolean/);
});
