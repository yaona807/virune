// Join the independently generated keys only after observations and responses are sealed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { cases, domain, providers, sha, smoke } from './subjects.mjs';
import { classify, collect, valuesValid } from './facts.mjs';

const bytes = readFileSync(new URL('./expectations.json', import.meta.url));
export const expectationsSha256 = sha(bytes);
const key = JSON.parse(bytes);
assert.equal(key.schemaVersion, 1);
assert.deepEqual(key.expectations.map(row => row.id), cases.map(row => row.id));
export const expectations = new Map(key.expectations.map(row => [row.id, row]));

export function confusion(items, truth, prediction) {
	let tp = 0, fp = 0, tn = 0, fn = 0, unknown = 0, invalid = 0;
	for (const item of items) {
		const y = truth(item);
		const predicted = prediction(item);
		if (y === null) invalid++;
		else if (predicted === null) unknown++;
		else {
			assert(typeof y === 'boolean' && typeof predicted === 'boolean');
			if (predicted) { if (y) tp++; else fp++; }
			else if (y) fn++;
			else tn++;
		}
	}
	const valid = items.length - invalid;
	const covered = valid - unknown;
	const ratio = (a, b) => b ? a / b : null;
	return {
		assigned: items.length, invalid, unknown, tp, fp, tn, fn,
		coverage: ratio(covered, valid), precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn),
		accuracy: ratio(tp + tn, covered), correctOfValid: ratio(tp + tn, valid),
	};
}

export function adjudicate({ id, flags, prices }, expected) {
	assert.equal(id, expected.id);
	const { baseSupplier, headSupplier, priceByQuantity, wrongQuantities } = expected;
	assert(providers.includes(baseSupplier) && providers.includes(headSupplier));
	assert(valuesValid(priceByQuantity));
	assert.deepEqual(wrongQuantities, domain.filter(q => wrongQuantities.includes(q)));
	const changed = prices && domain.filter(q => prices.base[q] !== prices.head[q]);
	const status = !prices ? 'unavailable' : !equal(prices.base, priceByQuantity) ? 'base-disagreement'
		: !equal(changed, wrongQuantities) ? 'head-disagreement' : 'confirmed';
	const price = status === 'confirmed' ? !!wrongQuantities.length : null;
	const supplier = baseSupplier !== headSupplier;
	const either = price === null ? null : price || supplier;
	const small = changed && changed.some(q => smoke.includes(q));
	const full = changed && changed.length > 0;
	const combine = (a, b) => a === null || b === null ? null : a || b;
	return {
		id, status, supplier, price, either, first: price ? wrongQuantities[0] : null,
		flags: {
			...flags, smoke: small, full,
			editorSmoke: combine(flags.editor, small), evidenceSmoke: combine(flags.evidence, small),
			importSmoke: combine(flags.importLine, small), evidenceFull: combine(flags.evidence, full),
		},
	};
}

export function summarize(rows) {
	const measure = (name, flag) => confusion(rows, r => r[name], r => r.flags[flag]);
	const scores = (name, flags) => Object.fromEntries(flags.map(flag => [flag, measure(name, flag)]));
	const base = ['source', 'diagnostic', 'api', 'spelling', 'importLine', 'editor', 'implementation', 'evidence', 'smoke', 'full'];
	return {
		count: rows.length, unresolved: rows.filter(r => r.status !== 'confirmed').map(r => r.id),
		supplier: scores('supplier', base), price: scores('price', base),
		either: scores('either', [...base, 'importSmoke', 'editorSmoke', 'evidenceSmoke', 'evidenceFull']),
	};
}

export function evaluate(data) {
	const { rows, ...meta } = data;
	const decisions = rows.map(row => adjudicate(classify(row), expectations.get(row.subject.id)));
	const group = name => decisions.filter((_, i) => cases[i].group === name);
	return {
		schemaVersion: 1, experimental: true, ...meta, expectationsSha256,
		pilot: summarize(group('pilot')), reserved: summarize(group('reserved')), decisions,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	assert.equal(process.argv.length, 3);
	console.log(JSON.stringify(evaluate(collect(process.argv[2]))));
}
