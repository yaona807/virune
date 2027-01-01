import assert from 'node:assert/strict';
import test from 'node:test';
import { indexCalls } from './call-query.mjs';
import { checkFixture } from './measure-calls.mjs';
import { coEdits, entryPaths, summarize } from './measure-impact.mjs';

const leaf = 'leaf.virune#leaf';
const root = 'main.virune#root';

test('co-edit predictions use only base callers and charge unseen helpers as misses', async () => {
	const index = indexCalls(await checkFixture());
	const change = { modified: [leaf], removed: [root], added: ['main.virune#new'] };
	const { trials, totals } = coEdits(index, change);
	assert.deepEqual(trials.map(trial => trial.seed), [leaf, root]);
	assert.deepEqual(trials[0].results.transitive.hits, [root]);
	assert.deepEqual(totals.direct, { tp: 0, fp: 3, fn: 4 });
	assert.deepEqual(totals.transitive, { tp: 1, fp: 4, fn: 3 });
	assert.deepEqual(totals.sameModule, { tp: 0, fp: 11, fn: 4 });
	const summary = summarize([{ ...change, coEdits: { trials }, probes: [] }]);
	assert.equal(summary.headOnlyTargets, 2);
	assert.equal(summary.coEdits.transitive.precision, 1 / 5);
	assert.equal(summary.coEdits.transitive.recall, 1 / 4);
	assert.equal(summary.entryPaths.recall, null);
	assert.throws(() => coEdits(index, { modified: [leaf], removed: [leaf] }), /Duplicate edit/u);
});

test('a recursive seed is never its own co-edit, even in a singleton change', async () => {
	const index = indexCalls(await checkFixture());
	const { totals } = coEdits(index, { modified: ['main.virune#loopA'] });
	assert.deepEqual(totals.transitive, { tp: 0, fp: 2, fn: 0 });
});

test('entry path scores preserve absence and distinguish an observed empty set', async () => {
	const index = indexCalls(await checkFixture({ 'main.virune': 'fn x() -> Int => 42\n' }));
	const state = { index, entry: 'main.virune' };
	assert.throws(() => entryPaths({ index, entry: 'src/main.virune' }, leaf, []), /configured entry/u);
	assert.equal(entryPaths(state, leaf, null).status, 'absent');
	assert.equal(entryPaths(state, leaf, []).status, 'missing-target');
	assert.equal(entryPaths(state, 'main.virune#x', null).status, 'unexpected-target');
	const summary = summarize([{ coEdits: { trials: [] }, probes: [
		{ base: entryPaths(state, leaf, null), head: entryPaths(state, leaf, ['unseen']) },
	] }]);
	assert.deepEqual(summary.entryPaths, {
		observed: 0, absent: 1, mismatchedPresence: 1,
		tp: 0, fp: 0, fn: 0, precision: null, recall: null,
	});
	assert.deepEqual(entryPaths(state, 'main.virune#x', []), {
		status: 'observed', expectedNames: [], observed: [], counts: { tp: 0, fp: 0, fn: 0 },
	});
});

test('one-hop lookup cannot recover all statically exposed wrappers', async () => {
	const index = indexCalls(await checkFixture({
		'main.virune': 'import { check } from "./lib.virune"\npub fn run() -> Int => check()\n',
		'lib.virune': 'fn work() -> Int => 1\npub fn check() -> Int => work()\n',
	}));
	const result = entryPaths({ index, entry: 'main.virune' }, 'lib.virune#work', ['run', 'missing']);
	assert.deepEqual(result.observed, [{ name: 'run', distance: 2 }]);
	assert.deepEqual(result.counts, { tp: 1, fp: 0, fn: 1 });
});
