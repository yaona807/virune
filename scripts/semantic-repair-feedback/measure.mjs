// Offline evaluation. Never import the compiler, emitted programs or the adapter.
import assert from 'node:assert/strict';
import { isDeepStrictEqual as same } from 'node:util';
import { oracle } from './contract.mjs';
import { tasks } from './programs.mjs';
import { domain, smoke } from './trials.mjs';
import { expand } from './results.mjs';

const smokeIds = smoke.map(input => domain.findIndex(other => same(input, other)));
assert(smokeIds.every(i => i >= 0));
const required = {
	publicAbi: 'modeled', directEffects: 'modeled', discard: 'modeled',
	interop: 'opaque', transitiveEffects: 'partial', panic: 'unknown', reachableFailures: 'unknown',
};
const dimensionState = root => Object.fromEntries(Object.entries(root.dimensions)
	.map(([k, { coverage, reasons, assumptions }]) => [k, { coverage, reasons, assumptions }]));

export function assess({ base, head }) {
	const build = head.unavailable ? null : !head.diagnostics.some(d => d.severity === 'error');
	const empty = { build, signature: null, direct: null, discard: null, coverage: null, facts: null };
	if (!base.snapshot || !head.snapshot || !build) return empty;
	const [a, b] = [base, head].map(side => {
		const s = side.snapshot;
		assert(s.experimental && s.version === 1);
		assert.equal(s.closure.sourceManifestSha256, side.sourceSha256);
		assert.equal(s.closure.profile, 'single-file-public-function-demo');
		assert.equal(s.roots.length, 1);
		assert.equal(s.roots[0].root, 'read');
		return s.roots[0];
	});
	assert.deepEqual({ ...base.snapshot.closure, sourceManifestSha256: head.sourceSha256 }, head.snapshot.closure);
	assert.deepEqual(a.directEffects, ['JavaScript', 'Network']);
	assert.equal(a.discard, 'yes');
	assert.equal(a.interop.length, 1);
	assert.equal(a.interop[0].specifier, './adapter.js');
	assert.equal(a.publicAbi[0].signature, 'fn() -> Int uses JavaScript, Network');
	assert.deepEqual(Object.fromEntries(Object.entries(a.dimensions).map(([k, d]) => [k, d.coverage])), required);
	const signature = same(a.publicAbi, b.publicAbi);
	const direct = same(b.directEffects, ['JavaScript']);
	const discard = b.discard === 'unknown' ? null : b.discard === 'no';
	const coverage = same(base.snapshot.rootScope, head.snapshot.rootScope)
		&& same(dimensionState(a), dimensionState(b)) && same(a.interop, b.interop);
	// Explicit disqualifiers survive gaps. A missing call in a partial walk
	// cannot establish that the original requirement was removed.
	let facts = null;
	if (!signature || b.directEffects.includes('Network') || discard === false) facts = false;
	else if (coverage) facts = direct && discard;
	else if (b.dimensions.directEffects.coverage === 'modeled' && !direct) facts = false;
	return { build, signature, direct: b.directEffects, discard, coverage, facts };
}

export function counts(inputs, expected, actual) {
	if (!actual) return null;
	assert.equal(expected.length, inputs.length);
	assert.equal(actual.length, inputs.length);
	const result = { trials: inputs.length, failed: 0, value: 0, events: 0, threw: 0, first: null };
	for (const [i, entry] of actual.entries()) {
		const want = expected[i];
		const value = entry.threw || entry.value !== want.value;
		const events = !same(entry.calls, want.calls);
		if (value || events) {
			result.failed++;
			result.first ??= { input: inputs[i], expected: want, actual: entry };
		}
		if (value) result.value++;
		if (events) result.events++;
		if (entry.threw) result.threw++;
	}
	return result;
}

export function transitions(expected, before, after) {
	if (!before || !after) return null;
	const result = { failToPass: 0, passToPass: 0, passToFail: 0, failToFail: 0 };
	for (const [i, want] of expected.entries()) {
		const prefix = same(want, before[i]) ? 'passTo' : 'failTo';
		result[prefix + (same(want, after[i]) ? 'Pass' : 'Fail')]++;
	}
	return result;
}

function traces(row, side) {
	const short = expand(row.smoke[side], smoke.length);
	const all = expand(row.full[side], domain.length);
	if (short && all) {
		assert.equal(row.smoke[side].emittedSha256, row.full[side].emittedSha256);
		assert.deepEqual(short, smokeIds.map(i => all[i]));
	}
	return { short, all };
}

export function measure(row) {
	const task = tasks.find(t => t.id === row.task);
	const expected = domain.map(input => oracle(task, input));
	const base = traces(row, 'base'), head = traces(row, 'head');
	const staticResult = assess(row.static);
	const full = counts(domain, expected, head.all);
	const short = counts(smoke, smokeIds.map(i => expected[i]), head.short);
	const behavior = full && full.failed === 0;
	const probes = short && short.failed === 0;
	const body = row.head.slice(row.head.indexOf('pub fn read()'));
	const syntax = !/\b(?:notify|discard)\b/u.test(body);
	const { build, facts } = staticResult;
	return {
		id: row.id, task: row.task, ...staticResult, base: counts(domain, expected, base.all),
		smoke: short, full, transitions: transitions(expected, base.all, head.all),
		behavior, joint: behavior === true && facts === true,
		screens: {
			edit: row.base === row.head, build, syntax, syntaxPlusPreview: syntax && !/\bpreview\b/u.test(body),
			smoke: probes, facts, both: probes === false || facts === false ? false : probes && facts,
			allValues: full && full.value === 0,
		},
	};
}

export function screen(rows, key) {
	const table = { correctAccepted: 0, wrongAccepted: 0, correctRejected: 0, wrongRejected: 0,
		correctUnknown: 0, wrongUnknown: 0, unavailableBehavior: 0 };
	for (const row of rows) {
		if (row.behavior === null) { table.unavailableBehavior++; continue; }
		const choice = row.screens[key];
		assert([false, true, null].includes(choice));
		table[(row.behavior ? 'correct' : 'wrong') + (choice === null ? 'Unknown' : choice ? 'Accepted' : 'Rejected')]++;
	}
	return table;
}
