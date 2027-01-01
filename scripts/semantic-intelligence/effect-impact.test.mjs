import assert from 'node:assert/strict';
import test from 'node:test';
import { queryCalls } from './call-query.mjs';
import { changes } from './effect-impact-cases.mjs';
import { effectImpact, indexEffectImpact } from './effect-impact.mjs';
import { diagnosticRounds, inputs, recheck } from './effect-rounds.mjs';
import { checkFixture } from './measure-calls.mjs';
import { measureEffectImpact } from './measure-effect-impact.mjs';

const id = name => 'main.virune#' + name;
const effect = 'Network';

test('independent compiler rounds agree with the hand-read direct cases', async () => {
	for (const { files, seed, rounds } of changes.slice(0, 3)) {
		const project = await checkFixture(files);
		const observed = await diagnosticRounds(inputs(project).files, seed, effect);
		assert.deepEqual(observed, { status: 'checked', rounds: rounds.map(row => row.map(id)) });
		const { changes: edits, unknown } = effectImpact(indexEffectImpact(project), seed, effect);
		assert.deepEqual(unknown, []);
		assert.equal(edits.length, rounds.flat().length);
		for (const [i, row] of observed.rounds.entries()) {
			assert.deepEqual(edits.filter(e => e.distance === i + 1).map(e => e.id).sort(), row);
		}
	}
});

test('a stop cuts only that route, retaining other paths, multiplicity and the original query', async () => {
	const source = `fn base(n: Int) -> Int => n
fn gate(n: Int) -> Int uses Network => base(n)
fn bypass(n: Int) -> Int => base(n) + base(n)
fn paths(n: Int) -> Int uses Network => gate(n) + bypass(n)
pub fn api(n: Int) -> Int uses Network => paths(n)
`;
	const index = indexEffectImpact(await checkFixture({ 'main.virune': source }));
	const before = queryCalls(index.calls, id('base'), 'incoming');
	const result = effectImpact(index, id('base'), effect);
	assert.deepEqual(result.stops.map(r => [r.id, r.via]), [[id('gate'), id('base')], [id('paths'), id('bypass')]]);
	assert.deepEqual(result.changes.map(r => r.id), [id('bypass')]);
	assert.deepEqual(result.changes[0].sites.map(s => source.slice(s.start, s.end)), ['base', 'base']);
	assert.deepEqual(queryCalls(index.calls, id('base'), 'incoming'), before);
	assert.equal(effectImpact(index, id('base'), 'Console').changes.length, 4);
});

test('open permissions in an enclosing function are a stop for this compiler', async () => {
	const project = await checkFixture({ 'main.virune': `fn compute() -> Int => 0
fn adapter(cb: fn (Int) -> Int uses *) -> Int uses * => cb(compute())
` });
	const result = effectImpact(indexEffectImpact(project), id('compute'), effect);
	assert.deepEqual(result.changes, []);
	assert.deepEqual(result.stops.map(r => r.id), [id('adapter')]);
	assert.equal(result.unknown.length, 1);
	assert.deepEqual(await recheck(inputs(project).files, new Set([id('compute')]), effect), []);
});

test('function-valued uses remain misses, including one call through a local alias', async () => {
	const { files, seed, rounds } = changes[3];
	const data = await measureEffectImpact(await checkFixture(files), [{ seed, effect }]);
	const { observed, methods, residual } = data.reports[0];
	assert.equal(observed.status, 'checked');
	// Do not freeze the bare-pipeline diagnostic discrepancy. It can
	// legitimately become an additional L2076 if the checker changes.
	assert.deepEqual(observed.rounds.map(row => row.filter(f => f !== id('bare'))), rounds.map(row => row.map(id)));
	assert.equal(methods.stopped.tp, 0);
	assert.equal(methods.stopped.fn, observed.rounds.flat().length);
	assert.ok(residual.some(d => d.id === id('used') && d.code === 'L2076'));
	assert.ok(methods.references.extra.includes(id('unused')));
	assert.ok(data.unlinkedSites > 0);
});

test('stalled lambda and incompatible callback trials are reported separately, never as empty edits', async () => {
	for (const { files, seed } of changes.filter(c => c.incomplete)) {
		const report = await measureEffectImpact(await checkFixture(files), [{ seed, effect }]);
		assert.equal(report.unknownTrials, 1);
		assert.deepEqual(report.totals, {});
		assert.equal(report.reports[0].observed.status, 'unknown');
		assert.ok(report.reports[0].observed.errors.length > 0);
	}
});

test('bounded diagnostics can delay a direct caller without removing it from the edit set', async () => {
	// One more than the current per-bag limit. Do not require the checker
	// to retain that limit or make the graph simulate diagnostic order.
	const names = Array.from({ length: 101 }, (_, i) => 'caller' + i);
	const text = 'fn leaf() -> Int => 1\n' + names.map(n => 'fn ' + n + '() -> Int => leaf()\n').join('');
	const project = await checkFixture({ 'main.virune': text });
	const result = effectImpact(indexEffectImpact(project), id('leaf'), effect);
	const observed = await diagnosticRounds(inputs(project).files, id('leaf'), effect);
	assert.equal(observed.status, 'checked');
	assert.deepEqual(observed.rounds.flat().sort(), names.map(id).sort());
	assert.deepEqual(result.changes.map(m => m.id), names.map(id).sort());
	assert.ok(result.changes.every(m => m.distance === 1));
});

test('invalid projects, missing seeds, wildcards and repeated additions cannot become negative findings', async () => {
	const index = indexEffectImpact(await checkFixture(changes[0].files));
	assert.throws(() => effectImpact(index, id('gone'), effect), /scope/);
	assert.throws(() => effectImpact(index, id('leaf'), '*'), /concrete/);
	assert.throws(() => effectImpact(index, id('leaf'), 'UnknownEffect'), /concrete/);
	assert.throws(() => effectImpact(index, id('leaf'), 'Network, Console'), /concrete/);
	assert.throws(() => effectImpact(index, id('ready'), effect), /already/);
	const invalid = await checkFixture({ 'main.virune': 'fn x() -> Int => missing()\n' });
	assert.throws(() => indexEffectImpact(invalid), /invalid/);
	assert.throws(() => inputs(invalid));
});
