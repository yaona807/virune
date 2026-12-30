import assert from 'node:assert/strict';
import { domain, providers } from './subjects.mjs';
import { allocation } from './packets.mjs';
import { confusion, expectations } from './score.mjs';

export function median(values) {
	const ordered = values.toSorted((x, y) => x - y);
	const n = ordered.length;
	return n ? (ordered[Math.floor((n - 1) / 2)] + ordered[Math.floor(n / 2)]) / 2 : null;
}

function pairedTail(a, b) {
	const n = a + b;
	let term = 1, sum = 1;
	for (let i = 1; i <= Math.min(a, b); i++) {
		term *= (n - i + 1) / i;
		sum += term;
	}
	return Math.min(1, 2 * sum / 2 ** n);
}

function validate(answer) {
	const { first, head, earliest, seconds } = answer;
	assert(Number.isFinite(first.seconds) && Number.isFinite(seconds) && first.seconds >= 0 && first.seconds <= seconds);
	assert((first.kind === 'supplier' && providers.includes(first.value)) ||
		(first.kind === 'cost' && domain.includes(first.value)) ||
		(first.kind === 'none' && first.value === null));
	assert(providers.includes(head) && (earliest === null || domain.includes(earliest)));
	assert([answer.costP, answer.supplierP].every(p => Number.isInteger(p) && p >= 0 && p <= 100));
	assert(typeof answer.staticAll === 'boolean' && answer.basis.trim());
}

function record(plan, answer, decision) {
	const { headSupplier, wrongQuantities, family } = expectations.get(plan.id);
	const { supplier, price, either } = decision;
	if (answer) validate(answer);
	const timely = !!answer && answer.seconds <= 90;
	const route = timely ? answer.supplierP >= 50 : null;
	const cost = timely ? answer.costP >= 50 : null;
	const reject = timely ? route || cost : null;
	const first = answer?.first;
	const found = timely && ((first.kind === 'supplier' && supplier && first.value === headSupplier) ||
		(first.kind === 'cost' && wrongQuantities.includes(first.value)));
	return {
		...plan, family, supplier, price, either, answer, timely, route, cost, reject, found,
		exact: timely && route === supplier && cost === price,
		understood: timely && answer.head === headSupplier,
		earliest: timely && cost && answer.earliest === wrongQuantities[0],
	};
}

function summarize(rows) {
	const count = test => rows.filter(test).length;
	const timely = rows.filter(r => r.timely);
	const brier = (truth, key) => timely.length
		? timely.reduce((sum, r) => sum + (r.answer[key] / 100 - Number(r[truth])) ** 2, 0) / timely.length : null;
	const result = (truth, prediction) => confusion(rows, r => r[truth], r => r[prediction]);
	return {
		assigned: rows.length, timely: timely.length, exact: count(r => r.exact),
		supplier: result('supplier', 'route'), price: result('price', 'cost'), either: result('either', 'reject'),
		exactProvider: count(r => r.understood), eligibleFirst: count(r => r.either), correctFirst: count(r => r.found),
		earliestPriceWitness: count(r => r.price && r.earliest),
		scopeUnderstood: count(r => r.timely && r.answer.staticAll === false),
		priceOnly: count(r => r.price && !r.supplier), priceOnlyDetected: count(r => r.price && !r.supplier && r.cost),
		routeOnly: count(r => r.supplier && !r.price), routeOnlyPriceAlerts: count(r => r.supplier && !r.price && r.cost),
		supplierBrier: brier('supplier', 'supplierP'), priceBrier: brier('price', 'costP'),
		firstSeconds: median(rows.filter(r => r.found).map(r => r.answer.first.seconds)),
		finalSeconds: median(timely.map(r => r.answer.seconds)),
		totalSeconds: timely.reduce((n, r) => n + r.answer.seconds, 0),
		packetBytes: rows.reduce((n, r) => n + (r.answer?.bytes ?? 0), 0),
	};
}

export function review(decisions, responses) {
	assert.deepEqual(responses.map(r => r.id), allocation.map(a => a.id));
	const byId = new Map(decisions.map(row => [row.id, row]));
	const rows = allocation.map((a, i) => record(a, responses[i].missing ? null : responses[i], byId.get(a.id)));
	const blocks = [...new Set(rows.map(r => r.block))].map(b => {
		const [C, E] = ['C', 'E'].map(arm => rows.find(r => r.arm === arm && r.block === b));
		assert.equal(C.family, E.family);
		assert.equal(C.supplier, E.supplier);
		if (C.price !== null && E.price !== null) assert.equal(C.price, E.price);
		return { C, E };
	});
	const paired = blocks.filter(({ C, E }) => C.either !== null && E.either !== null);
	const both = paired.filter(({ C, E }) => C.exact && E.exact);
	const wins = paired.filter(({ C, E }) => E.exact && !C.exact).length;
	const losses = paired.filter(({ C, E }) => C.exact && !E.exact).length;
	const byArm = run => Object.fromEntries(['C', 'E'].map(arm => [arm, run(arm)]));
	const assigned = byArm(arm => {
		const all = rows.filter(r => r.arm === arm);
		return { count: all.length, unresolved: all.filter(r => r.either === null).length,
			missing: all.filter(r => !r.answer).length, late: all.filter(r => r.answer && !r.timely).length };
	});
	const { C, E } = byArm(arm => summarize(paired.map(block => block[arm])));
	const seconds = byArm(arm => median(both.map(block => block[arm].answer.seconds)));
	const safeguards = E.price.tp >= C.price.tp && E.priceOnlyDetected >= C.priceOnlyDetected &&
		E.either.fp <= C.either.fp && assigned.E.missing + assigned.E.late <= assigned.C.missing + assigned.C.late;
	const accuracyScreen = safeguards && wins > losses;
	const timeScreen = safeguards && wins === losses && both.length > 0 && seconds.C > 0 && seconds.E <= 0.8 * seconds.C;
	return {
		assigned, paired: paired.length, C, E, bothExact: both.length, wins, losses,
		exactTwoSided: pairedTail(wins, losses), pairedExactSeconds: seconds, safeguards, accuracyScreen, timeScreen,
	};
}
