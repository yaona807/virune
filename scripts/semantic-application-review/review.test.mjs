import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { body, caller, cases, domain, manifest, paths, readSubjects, sha, smoke, supplier } from './subjects.mjs';
import { checkedTarget, classify, importLine, spelling } from './facts.mjs';
import { allocation, packet } from './packets.mjs';
import { adjudicate, confusion, expectations } from './score.mjs';
import { review } from './review.mjs';
import { reference, replay } from './replay.mjs';

const subject = cases[0];
const key = expectations.get(subject.id);

test('reject even one modified byte before processing any subject', () => {
	const bytes = readFileSync(new URL('./subjects.json', import.meta.url));
	assert.equal(readSubjects(bytes).cases.length, 72);
	assert.throws(() => readSubjects(Buffer.concat([bytes, Buffer.of(10)])), /Unexpected application fixtures/u);
});

// Audit the recorded contracts independently of the Virune compiler and candidate outputs.
const formulas = {
	threshold: ([h, a, b, k], q) => h + q * (q >= k ? b : a),
	packages: ([h, a, group], q) => h + a * Math.max(0, Math.ceil(q / group) - 1),
	ceiling: ([h, a, k], q) => h + Math.min(q, k) * a,
	overtime: ([h, a, b, k], q) => h + q * a + Math.max(q - k, 0) * b,
	volume: ([h, a, b, group], q) => h + q * a - Math.floor(q / group) * b,
	allowance: ([h, a, k], q) => h + a * Math.max(0, q - k),
	promotion: ([h, a, b, k, end], q) => h + a * q - (q >= k && q < end ? b : 0),
	steps: ([h, a, weight, step], q) => h + a * Math.ceil(q * weight / step),
};

test('all reference prices and module bindings can be checked without a compiler', () => {
	const { schemaVersion, contracts } = JSON.parse(readFileSync(new URL('./contracts.json', import.meta.url)));
	assert.equal(schemaVersion, 1);
	assert.deepEqual(contracts.map(c => c.id), cases.map(c => c.id));
	for (const [i, { id, family, parameters }] of contracts.entries()) {
		const { root, before, head } = cases[i];
		const expected = expectations.get(id);
		assert.equal(expected.family, family);
		assert.deepEqual(domain.map(q => 2 + formulas[family](parameters, q)), expected.priceByQuantity);
		assert.equal(importLine(before, root), expected.baseSupplier);
		assert.equal(importLine(head, root), expected.headSupplier);
	}
});

test('one case per family and quadrant in each arm, matched smoke opportunities, balanced alias changes', () => {
	assert.equal(cases.filter(c => c.group === 'pilot').length, 8);
	assert.equal(allocation.length, 64);
	const buckets = new Set();
	const shortcuts = new Map();
	const opportunities = new Map();
	for (const { id, arm, block } of allocation) {
		const { family, headSupplier, baseSupplier, wrongQuantities } = expectations.get(id);
		const { before, head, root } = cases.find(c => c.id === id);
		const quadrant = [arm, headSupplier !== baseSupplier, wrongQuantities.length > 0].join('/');
		buckets.add(quadrant + '/' + family);
		const shortcut = quadrant + '/' + (spelling(before, root) === spelling(head, root));
		shortcuts.set(shortcut, (shortcuts.get(shortcut) ?? 0) + 1);
		const visible = smoke.filter(q => wrongQuantities.includes(q));
		if (opportunities.has(block)) assert.deepEqual(visible, opportunities.get(block));
		opportunities.set(block, visible);
	}
	assert.equal(buckets.size, 64);
	assert.equal(opportunities.size, 32);
	assert.equal(shortcuts.size, 16);
	assert([...shortcuts.values()].every(n => n === 4));
});

function example() {
	const closure = text => paths.map(path => [path, sha(path === 'src/main.virune' ? text : body)]);
	const view = fn => ({ base: fn(subject.before), head: fn(subject.head) });
	return {
		prototype: 'checked-project-review-probe-v1',
		sourceSha256: view(text => sha(JSON.stringify(closure(text)))),
		experimentalCheckedSourceClosure: view(closure),
		experimentalProjectConfiguration: view(() => ({ manifestSha256: sha(manifest) })),
		coverage: view(() => ({ functions: 8, knownDistinctEdges: 4, unresolvedCallSites: {} })),
		added: [], removed: [], observedDirectTargetChanges: [], implementationTextChanged: [caller(subject)],
	};
}

test('a caller delta is separate from missing coverage, bindings and ambiguous calls', () => {
	const probe = example();
	assert.equal(checkedTarget(subject, probe), false);
	const change = { caller: caller(subject), removed: [supplier('cedar')], added: [supplier('beech')] };
	probe.observedDirectTargetChanges.push(change);
	assert.equal(checkedTarget(subject, probe), true);
	for (const mutate of [
		x => x.observedDirectTargetChanges.push(change),
		x => x.observedDirectTargetChanges[0].added.pop(),
		x => x.coverage.base.knownDistinctEdges--,
		x => x.coverage.head.unresolvedCallSites.foreign = 1,
		x => x.experimentalCheckedSourceClosure.base.pop(),
		x => x.sourceSha256.head = x.sourceSha256.base,
		x => x.experimentalProjectConfiguration.base.manifestSha256 = null,
	]) {
		const copy = structuredClone(probe);
		mutate(copy);
		assert.equal(checkedTarget(subject, copy), null);
	}
});

test('failed comparisons and mismatched behavior get no detection credit', () => {
	const missing = classify({ subject, editor: null, api: null, check: null, local: null, evidence: null });
	assert.equal(missing.flags.evidence, null);
	assert.equal(missing.flags.editor, null);
	const absent = adjudicate(missing, key);
	assert.equal(absent.price, null);
	assert.equal(absent.flags.evidenceFull, null);
	const prices = { base: key.priceByQuantity.slice(), head: key.priceByQuantity.slice() };
	prices.base[0]++;
	assert.equal(adjudicate({ ...missing, prices }, key).status, 'base-disagreement');
	prices.base[0]--;
	assert.equal(adjudicate({ ...missing, prices }, { ...key, wrongQuantities: [10] }).status, 'head-disagreement');
	const score = confusion([[true, null], [false, false], [null, true]], r => r[0], r => r[1]);
	assert.deepEqual([score.invalid, score.unknown, score.coverage, score.accuracy, score.correctOfValid], [1, 1, 0.5, 1, 0.5]);
});

test('the only presentation difference on identical material is the appended partial summary', () => {
	const row = { subject, check: null, api: null, editor: null, evidence: example(), local: null };
	const control = packet(row, 'C');
	assert(control.includes(subject.before) && control.includes(subject.head));
	assert(!control.includes('Observed target'));
	assert(packet(row, 'E').startsWith(control + 'Partial project evidence.'));
	assert(packet(row, 'E').includes('Insufficient evidence'));
});

test('replay the original score digest, separating supplier and price findings', () => {
	const { reserved, reviewer } = replay(reference);
	assert.deepEqual(reserved.unresolved, []);
	assert.equal(reserved.supplier.evidence.tp, 32);
	assert.equal(reserved.price.evidence.fn, 16);
	assert.equal(reserved.price.smoke.fn, 24);
	assert.equal(reserved.either.evidenceSmoke.fn, 12);
	assert.equal(reserved.either.evidenceFull.tp, 48);
	assert.equal(reviewer.bothExact, 32);
	assert.equal(reviewer.accuracyScreen || reviewer.timeScreen, false);
	const bad = structuredClone(reference);
	bad.rows[0][2] = 0;
	assert.throws(() => replay(bad));
});

test('late answers, missing reports, wrong first findings and lost labels remain separate', () => {
	const { decisions } = replay(reference);
	const rows = structuredClone(reference.responses);
	const chosen = arm => rows.find((r, i) => allocation[i].arm === arm && r.costP === 100);
	const late = chosen('E');
	late.seconds = 91;
	const missing = chosen('C');
	missing.missing = true;
	const different = rows.find(r => r !== late && r !== missing && r.first.kind === 'supplier');
	different.first.value = different.head === 'alder' ? 'cedar' : 'alder';
	const score = review(decisions, rows);
	assert.equal(score.assigned.E.late, 1);
	assert.equal(score.assigned.C.missing, 1);
	assert.equal(score.C.exact + score.E.exact, 62);
	assert.equal(score.E.correctFirst + score.C.correctFirst, 45);
	assert.equal(score.E.price.unknown, 1);
	decisions.find(r => r.id === late.id).either = null;
	assert.equal(review(decisions, rows).paired, 31);
	assert.throws(() => review(decisions, rows.toReversed()));
});
