import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '@virune/compiler/experimental';
import { compare, project } from './evidence.mjs';
import { calibration, historical, reserved } from './subjects.mjs';
import { coverage, endpoints, slots } from './expectations.mjs';

// Small provider doubles exercise the real compiler registration and IR projection.
// Only the separate measurement uses the TypeScript provider.
const one = 'import js "a"\n';
const two = 'import js "b"\n';
function checked(text, facts = {}, platform = 'node') {
	return compileSource({ id: 41, path: '/virtual/single.virune', text }, {
		emit: false, platform,
		jsInteropProvider: {
			resolveImport({ moduleSpecifier }) {
				return {
					runtime: { kind: 'side-effect' },
					witness: {
						platform, moduleSpecifier, conditions: ['import'], providerVersion: 'private-test',
						packageName: moduleSpecifier, runtimeEntry: 'one.mjs', runtimeFormat: 'esm',
						...facts[moduleSpecifier],
					},
				};
			},
		},
	});
}
function side(text, facts = {}, platform = 'node') {
	return { platform, checked: project(checked(text, facts, platform), platform), materials: [], sourceSha256: text };
}

test('binding, runtime declaration and ordinal have distinct meanings', () => {
	const item = side('import js type { T } from "a"\nimport js { x, y } from "b"\n' + one + one).checked;
	assert.equal(item.status, 'observed');
	assert.deepEqual(item.loads.map(load => load.moduleSpecifier), ['b', 'a', 'a']);
	assert.equal(item.declarationInputs.length, 5);
	assert.equal(item.coverage.typeOnlyImports, 1);
	assert.equal(item.coverage.located, 3);
	assert(!JSON.stringify(item).includes('/virtual/'));
	assert(!JSON.stringify(item).includes('private-test'));
	assert(!JSON.stringify(item).includes('nodeId'));
});

test('unchecked, failed and mismatched inputs cannot turn into successful emptiness', () => {
	assert.equal(side('fn bad(').checked.reason, 'check-failed');
	const error = side(one + 'fn f() -> String { return false }\n');
	assert.equal(error.checked.reason, 'check-failed');
	assert.equal(compare(side(''), error).status, 'incomplete');
	const valid = checked(one);
	const missing = { ...valid, semantic: { ...valid.semantic } };
	assert.equal(project(missing, 'node').reason, 'operation-evidence-unavailable');
	assert.equal(project({ ...valid, ast: checked('').ast }, 'node').reason, 'load-count-mismatch');
	assert.equal(project({ ...valid, ast: checked(two).ast }, 'node').reason, 'load-provenance-mismatch');
	assert.equal(project({ ...valid, source: { ...valid.source, id: 42 } }, 'node').reason, 'load-provenance-mismatch');
	assert.equal(project(valid, 'browser').reason, 'load-provenance-mismatch');
	assert.equal(compare(side(''), side('')).locatorMultisetChanged, false);
});

test('do not collapse missing witnesses, pending obligations or incomparable profiles into a deletion', () => {
	const ready = side(one + two);
	const blocked = side(one + two, { a: { runtimeFormat: 'unknown', runtimeEntry: undefined } });
	assert.equal(blocked.checked.readiness.status, 'blocked');
	assert.equal(blocked.checked.coverage.located, 1);
	assert.deepEqual(blocked.checked.loads[1].locator, ['b', 'one.mjs']);
	const delta = compare(ready, blocked);
	assert.equal(delta.locatorCountsOrReasonsChanged, true);
	assert.equal(delta.status, 'unknown');
	assert(!('locatorMultisetChanged' in delta));
	const pending = side(one, { a: { runtimeFormat: 'bundler', runtimeEntry: undefined } }, 'browser');
	assert.equal(pending.checked.loads[0].decision.obligations[0].stage, 'build');
	assert.equal(compare(pending, pending).status, 'unknown');
	assert.equal(compare(ready, pending).status, 'incompatible');
	const unowned = side(one, { a: { packageName: undefined } });
	assert.equal(unowned.checked.readiness.status, 'ready');
	assert.deepEqual(unowned.checked.coverage.reasons, ['locator-unavailable']);
	assert.equal(compare(ready, unowned).status, 'unknown');
});

test('source, order, manifest, format and selection are distinct observations', () => {
	const ready = side(one + two);
	const reversed = compare(ready, side(two + one));
	assert(reversed.sourceChanged && reversed.loadFactsChanged);
	assert.equal(reversed.locatorMultisetChanged, false);
	const shifted = compare(ready, side('\n' + one + two));
	assert.equal(shifted.loadFactsChanged, false);
	assert(compare(ready, side(one + one)).locatorMultisetChanged);
	const changed = compare(ready, side(one + two, { a: { runtimeEntry: 'two.mjs' } }));
	assert.equal(changed.sourceChanged, false);
	assert(changed.locatorMultisetChanged);
	for (const metadata of [{ packageVersion: '2.0.0' }, { packageJsonHash: 'a'.repeat(64) }]) {
		const update = compare(ready, side(one + two, { a: metadata }));
		assert(update.loadFactsChanged);
		assert.equal(update.locatorMultisetChanged, false);
	}
	const old = side(one, { a: { runtimeEntry: 'index.js' } });
	const next = side(one, { a: { runtimeEntry: 'index.js', runtimeFormat: 'commonjs' } });
	assert.equal(compare(old, next).locatorMultisetChanged, false);
	assert(compare(old, next).loadFactsChanged);
	assert(compare(ready, { ...ready, materials: [['extra.mjs', 'b'.repeat(64)]] }).suppliedFilesChanged);
});

test('post-score control: well-formed safe and unsafe externs are both outside the load question', () => {
	// Keep E1/E2 unchanged. Their plain String result is invalid for a safe extern (L4001).
	const direct = 'extern js "example" {\n\tfn load() -> Result<String, JsError> = "load"\n}\n';
	const safe = side(direct);
	const unsafe = side('unsafe module\n\nunsafe ' + direct);
	assert.equal(safe.checked.coverage.excludedExterns[0].unsafe, false);
	assert.equal(unsafe.checked.coverage.excludedExterns[0].unsafe, true);
	for (const after of [unsafe, side(direct.replace('example', 'other'))]) {
		assert.equal(after.checked.loads.length, 0);
		const delta = compare(safe, after);
		assert.equal(delta.reason, 'extern-outside-scope');
		assert(!('locatorMultisetChanged' in delta));
	}
});

test('each declared pair has exactly one separate task', () => {
	const cases = [...calibration, ...historical, ...reserved];
	assert.deepEqual([calibration.length, historical.length, reserved.length], [4, 4, 48]);
	assert.equal(new Set(cases.map(item => item.id)).size, cases.length);
	assert.deepEqual(cases.map(item => item.id).sort(), [...Object.keys(endpoints), ...Object.keys(coverage)].sort());
	for (const pair of Object.values(endpoints)) {
		assert.equal(pair.length, 2);
		for (const code of pair.join('')) assert.ok(slots[code]);
	}
});
