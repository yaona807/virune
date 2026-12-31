// Ordinary regression tests only. Do not execute emitted subject code here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { oracle } from './contract.mjs';
import { assess, counts, screen, transitions } from './measure.mjs';
import { allocation, materials } from './packets.mjs';
import { sha, tasks } from './programs.mjs';
import { expand } from './results.mjs';
import { binomial, compare, edits } from './score.mjs';
import { miss } from './sensitivity.mjs';
import { inspect } from './static.mjs';
import { groups, subjects, verify } from './subjects.mjs';
import { domain, smoke } from './trials.mjs';

const json = name => readFileSync(new URL('./' + name + '.json', import.meta.url));
const reserved = tasks.filter(t => t.group === 'reserved');
const control = id => subjects('controls').rows.find(r => r.id === 'stress-' + id);
function check(row) {
	const side = source => ({ sourceSha256: sha(source), ...inspect(source) });
	return { base: side(row.base), head: side(row.head) };
}

test('the two pilots, two sequential rounds and separate controls are pinned', () => {
	assert.deepEqual(groups.map(name => subjects(name).rows.length), [2, 16, 16, 32]);
	for (const group of groups) {
		assert.throws(() => verify(group, json(group) + ' '), /Unexpected fixture edits/u);
		assert.throws(() => verify(group, json(group === 'pilot' ? 'revision' : 'pilot')));
	}
	assert.throws(() => subjects('../pilot'));
	assert.deepEqual(materials().map(([id, text]) => [id, sha(text)]),
		JSON.parse(json('responses')).map(r => [r.id, r.initial.displaySha256]));
});

test('only the existing read body can change and retention is literal', () => {
	const first = subjects('initial').rows;
	const second = subjects('revision').rows;
	for (const [i, answer] of JSON.parse(json('responses')).entries()) {
		assert.equal(answer.id, first[i].id);
		assert.equal(answer.action === 'keep', first[i].head === second[i].head);
		assert.equal(first[i].base, second[i].base);
		const header = source => source.split('Network {\n')[0];
		assert.equal(header(first[i].base), header(first[i].head));
		assert.equal(header(first[i].base), header(second[i].head));
		assert(answer.basis.length > 4);
	}
});

test('allocation gives each family one task per arm, with distinct bounds', () => {
	assert.equal(allocation().length, 16);
	for (const family of new Set(reserved.map(t => t.family))) {
		const pair = reserved.filter(t => t.family === family);
		assert.equal(pair.length, 2);
		assert.notEqual(pair[0].end, pair[1].end);
		assert.deepEqual(pair.map(t => allocation().find(r => r.id === t.id).arm).sort(), ['C', 'E']);
	}
});

test('every public input belongs to the exact fixed product', () => {
	assert.equal(new Set(domain.map(t => JSON.stringify(t))).size, 28 * 17 * 5);
	for (const input of smoke) assert(domain.some(v => JSON.stringify(v) === JSON.stringify(input)));
	for (const t of tasks) {
		assert.deepEqual(oracle(t, [null, -1, null]), { value: -1, calls: [['request']], threw: false });
		assert.equal(oracle(t, [t.start, null, 1]).value, -2);
		assert.equal(oracle(t, [t.start, -1, 1]).value, -5);
		const out = oracle(t, [t.end + 1, null, 1]);
		assert.equal(out.value, t.query === 'early' ? 0 : -2);
		assert.equal(out.calls.length, t.query === 'early' ? 1 : 2);
	}
});

test('a tolerant receipt still requires a single attempt with the correct argument', () => {
	const [limit, split] = tasks;
	const t = [12, 4, null];
	assert.equal(oracle(limit, t).value, -3);
	assert.equal(oracle(limit, [12, 4, 0]).value, -4);
	assert.equal(oracle(limit, [12, 4, 7]).value, 4);
	const good = oracle(split, t);
	assert.deepEqual(good, { value: 6, calls: [['request'], ['stock'], ['book', 6]], threw: false });
	for (const calls of [good.calls.slice(0, 2), [...good.calls, ['book', 6]],
		[['request'], ['stock'], ['book', 5]], [['stock'], ['request'], ['book', 6]]]) {
		const result = counts([t], [good], [{ ...good, calls }]);
		assert.equal(result.value, 0);
		assert.equal(result.failed, 1);
		assert.equal(result.events, 1);
		assert.deepEqual(result.first.input, t);
	}
});

test('short, unobserved and malformed traces cannot silently pass', () => {
	const data = { emittedSha256: '0'.repeat(64), errors: [], index: [0],
		outcomes: [{ value: 4, calls: [['book', 4]], threw: false }] };
	assert.deepEqual(expand(data, 1), data.outcomes);
	assert.throws(() => expand(data, 2));
	assert.throws(() => expand({ ...data, index: [1] }, 1));
	assert.throws(() => expand({ ...data, outcomes: [{ value: 4, calls: [['book']], threw: false }] }, 1));
	assert.equal(expand({ unavailable: true }, 1), null);
	assert.equal(counts(smoke, [], null), null);
	assert.equal(transitions([], null, []), null);
});

test('measure both repaired and lost behavior independently', () => {
	assert.deepEqual(transitions([1, 1, 1, 1], [1, 0, 0, 1], [1, 1, 0, 0]),
		{ failToPass: 1, passToPass: 1, passToFail: 1, failToFail: 1 });
});

test('model scope, direct requirements and lexical absence remain distinct', () => {
	const row = check(control('inline'));
	assert.equal(assess(row).facts, true);
	assert.equal(assess(check(control('omitted'))).facts, true);
	assert.equal(assess(check(control('discard'))).facts, false);
	assert.equal(assess(check(control('notify-hidden'))).facts, false);
	assert.equal(assess(check(control('helper'))).facts, null);
	assert.equal(assess(check(control('invalid'))).build, false);
	assert.equal(assess({ ...row, head: { unavailable: true } }).facts, null);
	row.head.snapshot.closure.analyzerSha256 = '1'.repeat(64);
	assert.throws(() => assess(row));
});

test('unknown is neither confirmation nor a correct rejection', () => {
	const rows = [true, false, null].map(behavior => ({ behavior, screens: { test: null } }));
	assert.deepEqual(screen(rows, 'test'), { correctAccepted: 0, wrongAccepted: 0,
		correctRejected: 0, wrongRejected: 0, correctUnknown: 1, wrongUnknown: 1, unavailableBehavior: 1 });
});

test('a purely structural win does not meet the intervention criterion', () => {
	const base = { block: 1, initialSuccess: false, scopeOnly: true, netBehavior: 0, regression: false,
		initialBytes: 0, feedbackBytes: 0, lines: 2, unavailableOrLate: false };
	const C = { ...base, arm: 'C', finalSuccess: false };
	const E = { ...base, arm: 'E', finalSuccess: true };
	assert.equal(compare([C, E]).positive, false);
	assert.equal(compare([C, { ...E, netBehavior: 1, scopeOnly: false }]).positive, true);
	assert.equal(binomial(0, 0), 1);
	assert.equal(binomial(4, 0), 0.125);
	assert.equal(edits('a\nb\nc', 'a\nd\nc'), 2);
	assert.equal(edits('a\nb', 'a\nb'), 0);
});

test('post-hoc detection calculation samples without replacement', () => {
	assert.equal(miss(4, 0, 4), 1);
	assert.equal(miss(4, 1, 4), 0);
	assert.equal(miss(4, 2, 2), 1 / 6);
	assert.throws(() => miss(4, 5, 2));
});
