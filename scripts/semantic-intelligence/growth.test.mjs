import assert from 'node:assert/strict';
import test from 'node:test';
import { sample, sampleTargets } from './growth-cases.mjs';
import { checkAddition, historicalProject } from './growth-check.mjs';
import { checkFixture } from './measure-calls.mjs';
import { measure, predictions, totals } from './measure-growth.mjs';

const main = text => checkFixture({ 'main.virune': text });
const cell = 'main.virune#Cell';

test('re-export and colliding names, including two sites in one function', async () => {
	const project = await checkFixture(sample);
	const rows = await measure(project, sampleTargets.map(([owner]) => ({ owner, field: 'fresh' })));
	for (const [i, [owner, expected]] of sampleTargets.entries()) {
		const trial = rows.trials[i];
		assert.equal(trial.owner, owner);
		assert.deepEqual(trial.check.functions, expected.toSorted());
		assert.deepEqual(trial.checked, expected.toSorted());
	}
	const [left, right, empty] = rows.trials;
	assert.equal(left.check.sites.length, 5);
	assert.deepEqual(left.diagnostics.init.missed, ['main.virune#later']);
	assert.deepEqual(left.diagnostics.everyField.extra, ['main.virune#same']);
	assert.deepEqual(left.diagnostics.syntax.extra, ['main.virune#other']);
	assert.ok(right.diagnostics.text.extra.includes('main.virune#unrelated'));
	assert.equal(empty.fieldStatus, 'unknown-empty-record');
	assert.deepEqual(empty.diagnostics.init.missed, ['main.virune#empty']);
	assert.deepEqual(totals([rows]).diagnostics.init, { tp: 4, fp: 0, fn: 2 });
	assert.deepEqual(totals([rows]).diagnostics.checked, { tp: 6, fp: 0, fn: 0 });
	assert.deepEqual(project.modules.map(m => m.source.text).sort(), Object.values(sample).sort());
});

test('existing field and unknown owner cannot trigger an addition', async () => {
	const project = await checkFixture(sample);
	const { forAddition } = await predictions(project);
	assert.deepEqual(forAddition('left.virune#Row', 'count'), { status: 'already-present' });
	assert.throws(() => forAddition('missing.virune#Row', 'count'), /Unknown record/);
	await assert.rejects(checkAddition(project, 'left.virune#Row', 'count'), /already present/);
	await assert.rejects(checkAddition(project, 'left.virune#Row', 'q: Int'), /field identifier/);
	await assert.rejects(checkAddition(project, 'missing.virune#Row', 'count'), /Unknown record/);
});

test('generic record with CRLF, comments and misleading punctuation', async () => {
	const text = `// 🌿 } record Cell { x: Int }
record Cell<T> {
	value: T
}
fn keep(x: Cell<Int>) -> Cell<Int> => x with { value: x.value }
fn build(n: Int) -> Cell<Int> => Cell<Int> { value: n }
`;
	const project = await main(text.replaceAll('\n', '\r\n'));
	const row = (await measure(project, [{ owner: cell, field: 'fresh' }])).trials[0];
	assert.deepEqual(row.check.functions, ['main.virune#build']);
	assert.deepEqual(row.checked, row.check.functions);
	assert.deepEqual(row.init, row.check.functions);
	assert.ok(!row.checked.includes('main.virune#keep'));
});

test('a successful check can have zero diagnostics for the new field', async () => {
	const project = await main('record Cell { n: Int }\nfn read(x: Cell) -> Int => x.n\n');
	const row = (await measure(project, [{ owner: cell, field: 'added' }])).trials[0];
	assert.deepEqual(row.check, { status: 'checked', sites: [], functions: [] });
	assert.deepEqual(row.diagnostics.anyField.extra, ['main.virune#read']);
	assert.deepEqual(row.checked, []);
});

test('a top-level initializer does not belong to the preceding named function', async () => {
	const project = await main('record Cell { n: Int }\nfn prior() -> Int => 0\nlet saved = Cell { n: 1 }\n');
	const results = await measure(project, [{ owner: cell, field: 'fresh' }, { owner: cell, field: 'n', existing: true }]);
	const { check } = results.trials[0];
	assert.equal(check.code, 'L2027');
	assert.equal(check.status, 'unknown');
	assert.deepEqual(totals([results]), { invalidParents: 0, existing: 1, unknown: 1, checked: 0, sites: 0 });
});

test('do not score a possibly truncated list of diagnostics', async () => {
	const functions = Array.from({ length: 101 }, (_, i) => 'fn make' + i + '() -> Cell => Cell { n: 1 }\n');
	const run = async count => checkAddition(await main('record Cell { n: Int }\n' + functions.slice(0, count).join('')), cell, 'fresh');
	assert.equal((await run(99)).functions.length, 99);
	for (const n of [100, 101]) assert.deepEqual(await run(n), { status: 'unknown', reason: 'possible-diagnostic-limit' });
});

test('refuse a broken baseline and mismatched pinned files', async () => {
	const project = await main('record Cell { n: Int }\nfn bad() -> Int => missing()\n');
	await assert.rejects(predictions(project), /invalid project/);
	await assert.rejects(checkAddition(project, cell, 'fresh'), /checked baseline/);
	await assert.rejects(historicalProject('examples/user-directory', 'wrong'), /pinned parent/);
});
