import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compileSource } from '@virune/compiler/experimental';
import { returnCases } from './return-cases.mjs';
import { returnDependencies, sliceAt, sliceReturns } from './return-slice.mjs';

function check(source) {
	return compileSource({ id: 1, path: 'returns.virune', text: source + '\n' }, { emit: false });
}

for (const expected of returnCases) {
	test('normal returns of ' + expected.name, () => {
		const module = check(expected.source);
		const [result] = returnDependencies(module);
		assert.equal(result.status, 'normal-returns', result.reason);
		assert.deepEqual(result.facts.map(site => site.line), expected.all);
		const slice = sliceReturns(result);
		assert.deepEqual(slice.parameters, expected.inputs);
		assert.deepEqual(slice.sites.map(site => site.line), expected.required);
		for (const site of slice.sites) {
			assert.equal(expected.source.slice(0, site.offset).split('\n').length, site.line);
			for (const id of [...site.definitions, ...site.predicates]) {
				assert.ok(slice.sites.some(other => other.id === id));
			}
		}
		assert.deepEqual(sliceReturns(returnDependencies(check(expected.source))[0]), slice);
	});
}

test('the loop body receives both the initial and loop-carried values', () => {
	const [result] = returnDependencies(check(returnCases.find(c => c.name === 'carry').source));
	const lines = ids => ids.map(id => result.facts.find(site => site.id === id).line).sort();
	const add = result.facts.find(site => site.line === 5);
	assert.deepEqual(lines(add.definitions), [2, 3, 5, 6]);
	assert.deepEqual(lines(add.predicates), [4]);
});

test('slicing a loop update includes the earlier predicate on the next iteration', () => {
	const [result] = returnDependencies(check(returnCases.find(c => c.name === 'carry').source));
	const update = result.facts.find(site => site.line === 6);
	const forward = sliceAt(result, update, 'forward');
	assert.deepEqual(forward.sites.map(s => s.line), [4, 5, 6, 8, 9]);
	assert.equal('parameters' in forward, false);
	const backward = sliceAt(result, update, 'backward');
	assert.deepEqual(backward.sites.map(s => s.line), [2, 4, 6]);
	assert.deepEqual(backward.parameters, ['limit']);
});

test('do not propagate a killed value or include unrelated prior assignments', () => {
	const [result] = returnDependencies(check(returnCases.find(c => c.name === 'overwrite').source));
	const [killed, , replacement, returned] = result.facts;
	assert.deepEqual(sliceAt(result, killed, 'forward').sites, [killed]);
	const value = sliceAt(result, returned, 'backward');
	assert.deepEqual(value.sites, [replacement, returned]);
	assert.deepEqual(value.parameters, ['x']);
});

test('forward and backward selection agree on all pairs, with or without control', () => {
	for (const { source } of returnCases) {
		const [result] = returnDependencies(check(source));
		for (const includeControl of [true, false]) {
			for (const a of result.facts) {
				const forward = sliceAt(result, a, 'forward', { includeControl });
				for (const b of result.facts) {
					const backward = sliceAt(result, b, 'backward', { includeControl });
					assert.equal(forward.sites.includes(b), backward.sites.includes(a));
				}
			}
		}
	}
});

test('reject criteria from another check even if the compiler reused the ID', () => {
	const [one] = returnDependencies(check(returnCases[0].source));
	const [two] = returnDependencies(check(returnCases[0].source));
	assert.equal(one.facts[0].id, two.facts[0].id);
	assert.throws(() => sliceAt(one, two.facts[0], 'backward'), /site from this function/);
	assert.throws(() => sliceAt(one, undefined, 'forward'), /site from this function/);
	assert.throws(() => sliceAt(one, one.facts[0], 'sideways'), /direction/);
});

test('two explicit returns share a predicate despite the unreachable merge', () => {
	const [result] = returnDependencies(check(`fn choose(flag: Bool, x: Int) -> Int {
	if flag {
		return x
	} else {
		return 0
	}
}`));
	const [branch, left, right] = result.facts;
	assert.deepEqual(left.predicates, [branch.id]);
	assert.deepEqual(right.predicates, [branch.id]);
	assert.deepEqual(sliceReturns(result, { includeControl: false }).parameters, ['x']);
	assert.deepEqual(sliceReturns(result).parameters, ['flag', 'x']);
});

test('unsupported functions stay unknown without suppressing their neighbors', () => {
	const results = returnDependencies(check(`fn expr(x: Int) -> Int => x
fn thing(x: Int) -> Int {
	return expr(x)
}
fn plain() -> Unit {
	return
}
fn log() -> Unit uses Console {
	return
}
fn build(a: Int) -> String {
	return "x {a}"
}
fn each(xs: List<Int>) -> Int {
	for i in xs {
		return i
	}
	return 0
}
fn value(x: Int) -> Int {
	return x + 1
}`));
	assert.deepEqual(results.map(row => row.reason), [
		'no-mir', 'CallExpression', 'no-explicit-value', 'async-or-effects',
		'possible-interpolation', 'ForStatement', undefined,
	]);
	for (const row of results.slice(0, -1)) {
		assert.equal(row.status, 'unknown');
		assert.deepEqual(sliceReturns(row), row);
		assert.deepEqual(sliceAt(row, undefined, 'forward'), row);
		assert.equal('sites' in row, false);
	}
	assert.equal(results.at(-1).status, 'normal-returns');
});

test('decline an oversized CFG before constructing postdominator sets', () => {
	const branch = '\tif flag {\n\t\treturn 1\n\t}\n';
	const [row] = returnDependencies(check('fn f(flag: Bool) -> Int {\n' + branch.repeat(171) + '\treturn 0\n}'));
	assert.equal(row.reason, 'block-budget');
});

test('reject invalid or unchecked input', () => {
	assert.throws(() => returnDependencies(check('fn f() -> Int => missing')), /checked module/);
	assert.throws(() => returnDependencies({}), /checked module/);
});

test('check 125 three-guard programs against explicit path enumeration', () => {
	const bodies = ['v = y', 'v = v + 1', 'return v', 'return y', 'let unused = y'];
	for (const a of bodies) for (const b of bodies) for (const c of bodies) {
		const sequence = [a, b, c];
		const source = [
			'fn f(x: Int, y: Int, a: Bool, b: Bool, c: Bool) -> Int {', '\tlet mut v = x',
			...sequence.flatMap((body, i) => ['\tif ' + 'abc'[i] + ' {', '\t\t' + body, '\t}']),
			'\treturn v', '}',
		].join('\n');

		// Track source lines on each of eight flag choices. A rejected
		// early return controls all later outcomes on that path.
		const expected = new Set();
		for (let path = 0; path < 8; path++) {
			let value = [2];
			let outcome;
			for (const [i, body] of sequence.entries()) {
				const guard = 3 + 3 * i;
				if (body.startsWith('return')) expected.add(guard);
				if ((path & (1 << i)) === 0) continue;
				if (body.startsWith('return')) {
					outcome = body === 'return v' ? [...value, guard + 1] : [guard + 1];
					break;
				}
				if (body === 'v = y') value = [guard, guard + 1];
				if (body === 'v = v + 1') value.push(guard, guard + 1);
			}
			for (const line of outcome ?? [...value, 12]) expected.add(line);
		}
		const [result] = returnDependencies(check(source));
		const selected = sliceReturns(result).sites.map(site => site.line);
		assert.deepEqual(selected, [...expected].sort((x, y) => x - y), source);
	}
});

test('site measurement requires exactly one explicit pinned source directory', () => {
	const script = fileURLToPath(new URL('./measure-sites.mjs', import.meta.url));
	for (const args of [[], ['one', 'two']]) {
		const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /Expected the pinned selfhost\/mvp directory from 666d3ac/u);
		assert.equal(result.stdout, '');
	}
});
