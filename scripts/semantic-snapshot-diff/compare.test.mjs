import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serializeExperimentalSemanticSnapshot } from '../../packages/compiler/dist/src/semantic-evidence/snapshot.js';
import { buildDemoIdentity, snapshotDemoSource } from '../demo-semantic-evidence.mjs';
import { compareExperimentalSnapshots, MAX_SNAPSHOT_BYTES } from './compare.mjs';

const digest = c => c.repeat(64);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const input = (bytes, modelSha256 = digest('a')) => ({ bytes, modelSha256 });
const encode = snapshot => input(Buffer.from(serializeExperimentalSemanticSnapshot(snapshot)));
const compare = (a, b) => compareExperimentalSnapshots(encode(a), encode(b));
const state = (coverage = 'modeled') => ({
	coverage, reasons: coverage === 'modeled' ? [] : ['Missing detail'], assumptions: [],
	sourceEvidence: [{ sourcePath: 'a.virune', startOffset: 0, endOffset: 10 }],
});
function root(name) {
	return {
		root: name, implementationSha256: digest('0'),
		dimensions: {
			publicAbi: state(), directEffects: state(), transitiveEffects: state(), interop: state(),
			reachableFailures: state(), panic: state(), discard: state(),
		},
		publicAbi: [{ symbol: name, declarationKind: 'fn', signature: 'fn() -> Int' }],
		directEffects: [], transitiveEffects: [], interop: [], reachableFailures: [], panic: 'no', discard: 'no',
	};
}

function snapshot(source, names = ['read']) {
	return {
		closure: {
			languageVersion: '1.0', platform: 'neutral', profile: 'test-v1', analyzerSha256: digest('0'),
			sourceManifestSha256: digest(source), projectManifestSha256: digest('2'), stdlibSha256: digest('3'),
			runtimeSha256: digest('4'), dependencyArtifactsSha256: digest('5'),
			interopManifestSha256: null, configurationSha256: null,
		},
		rootScope: { status: 'project-wide', includedRootClasses: ['public'], excludedRootClasses: [] },
		roots: names.map(root),
	};
}

test('union by exact key, side-specific pointer, conservative discovery and no rename inference', () => {
	const a = snapshot('0', ['z', 'n/a~b', '__proto__']);
	const b = snapshot('1', ['n/a~b', 'zz', '0', '__proto__']);
	const result = compare(a, b);
	assert.equal(result.status, 'complete');
	const projection = pair => pair.comparison.roots.map(({ root, membership, base, head }) => [root, membership, base, head]);
	assert.deepEqual(projection(result), [
		['0', 'added', null, '/head/roots/0'],
		['__proto__', 'paired', '/base/roots/0', '/head/roots/1'],
		['n/a~b', 'paired', '/base/roots/1', '/head/roots/2'],
		['z', 'removed', '/base/roots/2', null],
		['zz', 'added', null, '/head/roots/3'],
	]);
	a.roots.reverse();
	b.roots.reverse();
	assert.equal(JSON.stringify(compare(a, b)), JSON.stringify(result));
	a.rootScope = { status: 'partial', includedRootClasses: ['public'], excludedRootClasses: ['tests'] };
	assert.equal(compare(a, b).status, 'partial');
	assert.deepEqual(projection(compare(a, b)).map(r => r[1]), ['head-only', 'paired', 'paired', 'removed', 'head-only']);
	assert.deepEqual(projection(compare(b, a)).map(r => r[1]), ['base-only', 'paired', 'paired', 'added', 'base-only']);
	a.rootScope = { status: 'project-wide', includedRootClasses: ['entry'], excludedRootClasses: [] };
	assert.deepEqual(projection(compare(a, b)).map(r => r[1]), ['head-only', 'paired', 'paired', 'base-only', 'head-only']);
	const empty = compare(snapshot('0', []), b);
	assert.equal(empty.status, 'partial');
	assert.ok(empty.comparison.roots.every(r => r.membership === 'head-only'));
});

test('compare each dimension even under an unchanged aggregate of unknown', () => {
	const a = snapshot('0');
	const b = snapshot('1');
	const [x] = a.roots;
	const [y] = b.roots;
	x.dimensions.reachableFailures = state('unknown');
	y.dimensions.reachableFailures = state('unknown');
	y.dimensions.reachableFailures.reasons = ['Different limitation'];
	y.publicAbi[0].signature = 'fn() -> String';
	x.directEffects = x.transitiveEffects = ['Network'];
	y.transitiveEffects = ['Clock'];
	y.dimensions.directEffects = state('partial');
	y.dimensions.transitiveEffects = state('opaque');
	x.panic = 'yes';
	y.dimensions.panic = state('partial');
	y.discard = 'yes';
	y.implementationSha256 = digest('b');
	const result = compare(a, b);
	assert.equal(result.status, 'partial');
	assert.deepEqual(result.base.coverage, result.head.coverage);
	const [row] = result.comparison.roots;
	assert.equal(row.implementationChanged, true);
	const d = row.dimensions;
	assert.deepEqual(d.publicAbi.added, [0]);
	assert.deepEqual(d.publicAbi.removed, [0]);
	assert.deepEqual(d.directEffects.baseOnly, [0]);
	assert.equal(d.directEffects.removed, null);
	assert.deepEqual(d.transitiveEffects.added, [0]);
	assert.equal(d.transitiveEffects.removed, null);
	assert.deepEqual(d.directEffects.stateChanges, ['coverage', 'reasons']);
	assert.deepEqual(d.reachableFailures.stateChanges, ['reasons']);
	assert.equal(d.panic.transition, 'unresolved');
	assert.equal(d.discard.transition, 'added');
	const reverse = compare(b, a).comparison.roots[0].dimensions;
	assert.deepEqual(reverse.transitiveEffects.removed, [0]);
	assert.equal(reverse.transitiveEffects.added, null);
	assert.equal(reverse.discard.transition, 'removed');
});

test('separate tiers and assumptions from changed specifier membership', () => {
	const a = snapshot('0');
	const b = snapshot('1');
	const boundary = (specifier, tier, assumptions = []) => ({ specifier, tier, assumptions });
	a.roots[0].interop = [boundary('a', 'direct'), boundary('b', 'host'), boundary('c', 'adapter')];
	b.roots[0].interop = [boundary('a', 'unsafe'), boundary('b', 'host', ['local']), boundary('c', 'unknown'), boundary('d', 'direct')];
	b.roots[0].dimensions.interop = state('partial');
	const d = compare(a, b).comparison.roots[0].dimensions.interop;
	assert.deepEqual(d.added, [3]);
	assert.equal(d.removed, null);
	assert.deepEqual(d.details, [
		{ base: 0, head: 0, tier: 'changed', assumptionsChanged: false },
		{ base: 1, head: 1, tier: 'same-observation', assumptionsChanged: true },
		{ base: 2, head: 2, tier: 'unresolved', assumptionsChanged: false },
	]);
});

test('implementation, assumptions and range motion do not become fact gains', () => {
	const a = snapshot('0');
	const b = snapshot('1');
	b.roots[0].implementationSha256 = digest('3');
	b.roots[0].dimensions.directEffects.assumptions = ['by contract'];
	b.roots[0].dimensions.directEffects.sourceEvidence[0].startOffset = 1;
	const [row] = compare(a, b).comparison.roots;
	assert.equal(row.implementationChanged, true);
	assert.deepEqual(row.dimensions.directEffects, {
		stateChanges: ['assumptions', 'sourceEvidence'], baseOnly: [], headOnly: [], added: [], removed: [],
	});
});

test('migrations are incomparable and input artifacts have unknown impact', () => {
	const a = snapshot('0');
	const b = snapshot('1');
	for (const [field, value] of Object.entries({
		languageVersion: '2.0', platform: 'node', profile: 'other',
		analyzerSha256: digest('a'), configurationSha256: digest('b'), runtimeSha256: digest('c'), stdlibSha256: digest('d'),
	})) {
		const result = compare(a, { ...b, closure: { ...b.closure, [field]: value } });
		assert.equal(result.status, 'incompatible');
		assert.deepEqual(result.reasons, [field]);
		assert.equal(result.comparison, null);
	}
	const mismatch = compareExperimentalSnapshots(encode(a), input(encode(b).bytes, digest('c')));
	assert.equal(mismatch.status, 'incompatible');
	assert.deepEqual(mismatch.reasons, ['modelSha256']);
	assert.equal(mismatch.comparison, null);
	for (const key of ['projectManifestSha256', 'dependencyArtifactsSha256', 'interopManifestSha256']) {
		const result = compare(a, { ...a, closure: { ...a.closure, [key]: digest('f') } });
		assert.equal(result.status, 'partial');
		assert.deepEqual(result.comparison.programInputs, [key]);
		assert.deepEqual(result.comparison.unknownImpact, [key]);
	}
	assert.equal(compare(a, a).status, 'complete');
	b.closure = a.closure;
	b.roots[0].discard = 'yes';
	const divergent = compare(a, b);
	assert.equal(divergent.status, 'incomplete');
	assert.deepEqual(divergent.reasons, ['same-input-divergence']);
	assert.equal(divergent.comparison, null);
	assert.equal(divergent.head.roots[0].discard, 'yes');
});

test('reject invalid encodings, stale schema, non-canonical or forged coverage, and excessive work', () => {
	const a = encode(snapshot('0'));
	const text = a.bytes.toString();
	const malformed = [
		'', 'null', '{', text + '\n', '\uFEFF' + text,
		text.replace('"version":1', '"version":2'),
		text.replace('"experimental":true', '"experimental":false'),
		text.replace('"version":1', '"version":0,"version":1'),
		text.replace('"version":1', '"version":1,"extra":true'),
		text.replace('"modeled":1', '"modeled":5'),
		text.replace('"root":"read"', '"root":"\\ud800"'),
		text.replace('"a.virune"', '"..\\/a.virune"'),
	];
	const costly = snapshot('1');
	costly.roots[0].directEffects = costly.roots[0].transitiveEffects = Array.from({ length: 2001 }, (_, i) => String(i));
	for (const b of [
		undefined, {}, input(a.bytes, ''), input(a.bytes, digest('Z')),
		input(Buffer.from([0x80])), input(Buffer.alloc(MAX_SNAPSHOT_BYTES + 1)),
		...malformed.map(s => input(Buffer.from(s))), encode(costly),
	]) {
		const result = compareExperimentalSnapshots(a, b);
		assert.equal(result.status, 'incomplete');
		assert.equal(result.comparison, null);
		assert.ok(result.reasons[0].startsWith('head-'));
		assert.equal(result.baseSnapshotSha256, hash(a.bytes));
	}
	assert.deepEqual(compareExperimentalSnapshots(encode(costly), a).reasons, ['base-validation-budget']);
});

test('consume actual single-file snapshots without discarding observations under partial coverage', () => {
	const { sources } = JSON.parse(readFileSync(new URL('../fixtures/semantic-evidence/starter-v1.json', import.meta.url)));
	const id = buildDemoIdentity();
	const read = key => snapshotDemoSource(sources[key], id);
	const observed = compare(read('local'), read('external-call'));
	assert.equal(observed.status, 'partial');
	const d = observed.comparison.roots[0].dimensions;
	assert.deepEqual(d.directEffects.added, [0]);
	assert.deepEqual(d.transitiveEffects.added, [0]);
	assert.equal(d.transitiveEffects.removed, null);
	assert.deepEqual(d.interop.added, [0]);
	assert.equal(observed.head.roots[0].interop[0].tier, 'unknown');
	assert.equal(d.discard.transition, 'added');
	const obscured = compare(read('external-call'), read('unknown-callee')).comparison.roots[0].dimensions;
	assert.deepEqual(obscured.directEffects.baseOnly, [0]);
	assert.equal(obscured.directEffects.removed, null);
	const confirmed = compare(read('mixed-boundaries'), read('local')).comparison.roots[0].dimensions;
	assert.deepEqual(confirmed.directEffects.removed, [0]);
});

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
function run(bytes, args = [digest('a'), digest('a')], status = 0) {
	const child = spawnSync(process.execPath, [cli, ...args], { input: bytes, encoding: 'utf8', timeout: 10000 });
	assert.equal(child.stderr, '');
	assert.equal(child.status, status);
	return child.stdout;
}

test('summary references the complete, deterministic JSON and does not echo source text', () => {
	const name = '読/み~\n:::warning::::ANNOTATION###[error]\u2028\u202e\u0085\u2066';
	const a = snapshot('0', [name]);
	const b = snapshot('1', [name, '❄']);
	b.roots[0].transitiveEffects = ['Network'];
	b.roots[0].panic = 'yes';
	b.roots[0].implementationSha256 = digest('a');
	b.roots[0].dimensions.panic.assumptions = [name];
	const bytes = encode(a).bytes + '\n' + encode(b).bytes;
	const json = run(bytes);
	assert.equal(json, run(bytes + '\n'));
	assert.doesNotMatch(json, /::|##\[|[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u);
	const result = JSON.parse(json);
	assert.deepEqual(result, compare(a, b));
	assert.equal(result.baseSnapshotSha256, hash(Buffer.from(JSON.stringify(result.base))));
	assert.equal(result.headSnapshotSha256, hash(Buffer.from(JSON.stringify(result.head))));
	const human = run(bytes, [digest('a'), digest('a'), '--summary']);
	assert.doesNotMatch(human, /ANNOTATION|::|##\[|読/u);
	assert.ok(human.includes(hash(json.slice(0, -1))));
	assert.match(human, /comparison complete/u);
	assert.match(human, /paired=1 added=1/u);
	assert.match(human, /implementation digest changes=1/u);
	assert.match(human, /transitiveEffects observed additions=1 removals=0/u);
	assert.match(human, /panic observed additions=1 .+ assumption changes=1/u);
});

test('CLI refuses invalid or extra records and incompatible models without a zero-count summary', () => {
	const bytes = encode(snapshot('0')).bytes;
	const pair = bytes + '\n' + bytes;
	for (const data of [bytes, pair + '\n\n', pair + '\n{}', '{\n{}']) {
		const result = JSON.parse(run(data, undefined, 1));
		assert.equal(result.comparison, null);
		assert.equal(result.status, 'incomplete');
	}
	const over = JSON.parse(run(Buffer.alloc(2 * MAX_SNAPSHOT_BYTES + 3), undefined, 1));
	assert.equal(over.status, 'incomplete');
	assert.deepEqual(over.reasons, ['pair-size-limit']);
	assert.equal(JSON.parse(run(pair, [], 1)).status, 'incomplete');
	const text = run(pair, [digest('0'), digest('1'), '--summary'], 1);
	assert.match(text, /comparison incompatible/u);
	assert.match(text, /No comparison available/u);
	assert.doesNotMatch(text, /added=0|observed additions=0/u);
});

test('unconfirmed observations and lost coverage stay visible in the bounded summary', () => {
	const a = snapshot('0');
	const b = snapshot('1');
	a.roots[0].transitiveEffects = ['Network'];
	b.roots[0].dimensions.transitiveEffects = state('opaque');
	b.roots[0].dimensions.discard = state('unknown');
	b.roots[0].discard = 'unknown';
	const text = run(encode(a).bytes + '\n' + encode(b).bytes, [digest('f'), digest('f'), '--summary']);
	assert.match(text, /comparison partial/u);
	assert.match(text, /transitiveEffects .+unconfirmed base-only=1 coverage changes=1/u);
	assert.match(text, /discard .+unresolved transitions=1 coverage changes=1/u);
});

// Deliberately hide some true occurrences, never insert a false one.
// This tests the comparison contract independently of compiler extraction.
function occurrence(key, side, truth, coverage, retain) {
	const value = snapshot(side, ['0', '後~判定/🔗', '終']);
	const r = value.roots[1];
	r.dimensions[key] = state(coverage);
	const seen = truth && (coverage === 'modeled' || retain);
	if (key === 'discard') r.discard = seen ? 'yes' : coverage === 'modeled' ? 'no' : 'unknown';
	else if (key === 'publicAbi') {
		if (seen) r.publicAbi.push({ symbol: 'new/~価', declarationKind: 'fn', signature: 'fn() -> Int' });
	} else if (key === 'interop') {
		if (seen) r.interop.push({ specifier: 'mod/#/🌿', tier: 'unsafe', assumptions: [] });
	} else {
		if (seen) r[key] = [key === 'reachableFailures' ? 'Offline' : 'Network'];
		if (key === 'directEffects') {
			r.transitiveEffects = r.directEffects;
			r.dimensions.transitiveEffects = state(coverage);
		}
	}
	return { value, seen, modeled: coverage === 'modeled', truth };
}

function possible(side) {
	return side.seen || side.modeled ? [side.seen] : [true, false];
}

function evaluate(keys, retention) {
	const levels = ['modeled', 'partial', 'opaque', 'unknown'];
	const methods = { subtraction: {}, bothModeled: {}, directional: {} };
	function score(method, expected, observed) {
		const bucket = observed === null ? (expected ? 'missingPositive' : 'missingNegative')
			: expected === observed ? (expected ? 'tp' : 'tn') : (expected ? 'fn' : 'fp');
		method[bucket] = (method[bucket] ?? 0) + 1;
	}
	for (const key of keys) for (const [x, y] of retention) {
		const sides = (id, keep) => levels.flatMap(level =>
			[false, true].map(truth => occurrence(key, id, truth, level, keep)));
		for (const before of sides('0', x)) for (const after of sides('1', y)) {
			const comparison = compare(before.value, after.value);
			const row = comparison.comparison.roots.find(item => item.root === '後~判定/🔗');
			const d = row.dimensions[key];
			for (const [direction, to, from] of [['added', after, before], ['removed', before, after]]) {
				const changed = to.truth && !from.truth;
				const naive = to.seen && !from.seen;
				const yes = key === 'discard' ? d.transition === direction : d[direction]?.length > 0;
				const observed = yes ? true : from.seen || (to.modeled && !to.seen) ? false : null;
				const answers = new Set(possible(to).flatMap(a => possible(from).map(b => a && !b)));
				assert.equal(observed, answers.size === 1 ? [...answers][0] : null);
				score(methods.subtraction, changed, naive);
				score(methods.bothModeled, changed, to.modeled && from.modeled ? naive : null);
				score(methods.directional, changed, observed);
			}
		}
	}
	return methods;
}

test('directional claims agree with all completions under omission, including unanswerable positives', () => {
	const first = ['directEffects', 'transitiveEffects', 'reachableFailures', 'discard'];
	assert.deepEqual(evaluate(first, [[false, false], [true, true]]), {
		subtraction: { tp: 160, tn: 744, fp: 24, fn: 96 },
		bothModeled: { tp: 16, tn: 48, missingPositive: 240, missingNegative: 720 },
		directional: { tp: 40, tn: 408, missingPositive: 216, missingNegative: 360 },
	});
	assert.deepEqual(evaluate(['publicAbi', 'interop'], [[false, true], [true, false]]), {
		subtraction: { tp: 80, tn: 336, fp: 48, fn: 48 },
		bothModeled: { tp: 8, tn: 24, missingPositive: 120, missingNegative: 360 },
		directional: { tp: 20, tn: 204, missingPositive: 108, missingNegative: 180 },
	});
});
