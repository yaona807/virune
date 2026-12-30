// Offline scoring of the three trusted local outputs, never a merge decision.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { coverage, endpoints, slots } from './expectations.mjs';
import { calibration, historical, reserved } from './subjects.mjs';

const subjects = [...calibration, ...historical, ...reserved];
const sides = ['base', 'head'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sha = text => createHash('sha256').update(text).digest('hex');

function read(path, conditions) {
	const records = new Map();
	for (const line of readFileSync(path, 'utf8').trimEnd().split('\n')) {
		const item = JSON.parse(line);
		assert.equal(item.conditions, conditions);
		assert(!records.has(item.id), 'Duplicate ' + item.id);
		records.set(item.id, item);
	}
	assert.deepEqual([...records.keys()].sort(), subjects.map(s => s.id).sort());
	return records;
}

function state({ checked: item }) {
	if (item.status !== 'observed') return item.reason === 'check-failed' && item.errors.length ? 'invalid' : 'missing';
	if (item.coverage.excludedExterns.length) return item.coverage.excludedExterns.some(entry => entry.unsafe) ? 'unsafe' : 'extern';
	if (item.readiness.status === 'ready') return 'ready';
	if (item.readiness.blockers.some(blocker => blocker.reason === 'runtime-resolution-pending')) return 'pending';
	return item.readiness.blockers.some(blocker => blocker.reason === 'runtime-resolution-unresolved') ? 'unresolved' : 'missing';
}

const expectedRequests = codes => [...codes].map(code => slots[code]);
const files = requests => requests.map(([, file]) => file).sort();
const manifests = side => side.materials.filter(([path]) => path.endsWith('/package.json') || path === 'package.json');
const specs = checked => checked.loads.map(item => item.moduleSpecifier).sort();
function observedRequests({ checked }) {
	if (!checked.loads) return null;
	return checked.loads.map(({ moduleSpecifier, locator }) =>
		[moduleSpecifier, locator === null ? null : locator.filter(part => part !== null).join('/')]);
}

function flags(row, reference) {
	const { base, head, delta } = row;
	const a = base.checked;
	const b = head.checked;
	const observed = a.status === 'observed' && b.status === 'observed';
	const located = sides.every(side => reference[side]?.every(([, target]) => target !== null));
	return {
		source: delta.sourceChanged,
		supplied: delta.suppliedFilesChanged,
		manifest: !same(manifests(base), manifests(head)),
		errors: a.errors && b.errors ? !same(a.errors, b.errors) : null,
		effects: observed ? !same(a.declaredEffects, b.declaredEffects) : null,
		count: observed ? a.loads.length !== b.loads.length : null,
		specifiers: observed ? !same(specs(a), specs(b)) : null,
		readiness: observed ? !same(a.readiness, b.readiness) : null,
		loadFacts: delta.loadFactsChanged ?? null,
		locators: delta.locatorMultisetChanged ?? null,
		node: located ? !same(files(reference.base), files(reference.head)) : null,
	};
}

function tally(rows, key) {
	const counts = { tp: 0, tn: 0, fp: 0, fn: 0, unknownPositive: 0, unknownNegative: 0 };
	for (const { positive, signals } of rows) {
		const signal = signals[key];
		if (signal === null) counts[positive ? 'unknownPositive' : 'unknownNegative']++;
		else if (signal) counts[positive ? 'tp' : 'fp']++;
		else counts[positive ? 'fn' : 'tn']++;
	}
	const { tp, fp, fn, unknownPositive, unknownNegative } = counts;
	return {
		...counts,
		precision: tp + fp ? tp / (tp + fp) : null,
		recall: tp / (tp + fn + unknownPositive),
		unknownRate: (unknownPositive + unknownNegative) / rows.length,
	};
}

const [compilerPath, nodePath, restrictedPath, ...extra] = process.argv.slice(2);
if (extra.length || !restrictedPath) throw new Error('Expected observer, node-addons and no-addons JSONL outputs');
const compiler = read(compilerPath);
const normal = read(nodePath, 'with-node-addons');
const restricted = read(restrictedPath, 'without-node-addons');
const model = compiler.get('P1').model;
const results = subjects.map(subject => {
	const { id } = subject;
	const row = compiler.get(id);
	const reference = normal.get(id);
	assert.deepEqual(row.model, model);
	assert.equal(row.scope, 'partial');
	for (const side of sides) {
		const { tree, platform, location } = subject[side];
		assert.equal(row[side].location, location);
		assert.equal(row[side].platform, platform);
		assert.equal(row[side].sourceSha256, sha(tree[location]));
		assert.deepEqual(row[side].materials, Object.keys(tree).sort().map(key => [key, sha(tree[key])]));
	}
	const conditional = sides.filter(side => !same(reference[side], restricted.get(id)[side]));
	const status = row.delta.status;
	const states = sides.map(side => state(row[side])).join('/');
	if (coverage[id]) {
		const expectedStatus = id.startsWith('X') || id === 'H567' ? 'incompatible' : id.startsWith('D') ? 'incomplete' : 'unknown';
		const matches = coverage[id] === states && status === expectedStatus && !('locatorMultisetChanged' in row.delta);
		return { id, conditional, status, states, expected: coverage[id], expectedStatus, matches };
	}
	const expected = endpoints[id].map(expectedRequests);
	const conflict = !same(expected, sides.map(side => reference[side]));
	const positive = !same(files(expected[0]), files(expected[1]));
	const slotMatch = same(expected, sides.map(side => observedRequests(row[side])));
	const signals = flags(row, reference);
	return { id, conditional, status, states, conflict, slotMatch, positive, signals };
});
const binary = results.filter(item => item.id.startsWith('R') && !item.conflict);
const metrics = binary.length ? Object.fromEntries(Object.keys(binary[0].signals).map(key => [key, tally(binary, key)])) : {};
console.log(JSON.stringify({
	assigned: subjects.length, scoredBinary: binary.length, metrics,
	conflicts: results.filter(item => item.conflict).map(item => item.id),
	wrongSlots: results.filter(item => item.slotMatch === false).map(item => item.id),
	coverageMismatches: results.filter(item => item.matches === false).map(item => item.id),
	conditionSensitive: results.filter(item => item.conditional.length).map(item => item.id),
	additionalToWeakSignals: binary.filter(({ positive, signals: s }) => positive && s.locators &&
		s.specifiers === false && s.effects === false && s.readiness === false).map(item => item.id),
	results,
}));
