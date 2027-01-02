import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../src/compiler.js';
import { evaluatePureFunction } from '../src/reference/evaluator.js';

function match(type: string, arms: string, declarations = '') {
	const text = declarations + '\nfn read(x: ' + type + ') -> Int => match x { ' + arms + ' }\n';
	return compileSource({ id: 1, path: 'test.virune', text });
}

const flag = 'enum Flag<T> { Empty, Pair(T, T) }';
const box = 'record Box { first: Bool, second: Bool }';
const some = (value: unknown) => ({ $tag: 'Some', $values: [value] });

test('mentioning a constructor does not cover every value in its payload', () => {
	for (const [type, arms, missing] of [
		['Bool?', 'Some(true) => 1, None => 2', 'Some'],
		['Result<Bool, String>', 'Ok(true) => 1, Err(_) => 2', 'Ok'],
		['Result<Int, Bool>', 'Ok(_) => 1, Err(false) => 2', 'Err'],
		['String?', 'Some("yes") => 1, None => 2', 'Some'],
		['Int?', 'Some(0..=5) => 1, None => 2', 'Some'],
		['Bool?', 'Some(true) => 1, Some(false) if false => 2, None => 3', 'Some'],
	] as const) {
		const result = match(type, arms);
		assert.deepEqual(result.diagnostics.map(item => item.code), ['L3004'], arms);
		assert.ok(result.diagnostics[0]!.message.includes(missing));
		assert.equal(result.output, undefined);
	}
});

test('generic enum coverage keeps the correlations between payload positions', () => {
	const incomplete = 'Pair(true, _) => 1, Pair(_, true) => 2, Empty => 3';
	const result = match('Flag<Bool>', incomplete, flag);
	assert.deepEqual(result.diagnostics.map(item => item.code), ['L3004']);
	assert.match(result.diagnostics[0]!.message, /Pair/u);
	assert.match(result.diagnostics[0]!.help!, /Pair\(_, _\)/u);
	const complete = match('Flag<Bool>', incomplete + ', Pair(false, false) => 4', flag);
	assert.deepEqual(complete.diagnostics, []);
	assert.equal(evaluatePureFunction(complete.ast!, 'read', [{ $tag: 'Pair', $values: [false, false] }]), 4);
});

test('product and list patterns test their components and lengths', () => {
	for (const [type, pattern, declarations] of [
		['(Bool, Int)', '(true, _)', ''],
		['Box', 'Box { first: true }', box],
		['List<Bool>', '[]', ''],
		['List<Int>', '[_, ..._]', ''],
		['List<Bool>?', 'Some([true, ..._])', ''],
	] as const) {
		const arms = pattern + ' => 1' + (type.endsWith('?') ? ', None => 0' : '');
		const result = match(type, arms, declarations);
		assert.deepEqual(result.diagnostics.map(item => item.code), ['L3004'], arms);
		assert.equal(result.output, undefined);
		assert.deepEqual(match(type, arms + ', _ => 2', declarations).diagnostics, [], arms);
	}
});

test('distinct nested alternatives can jointly cover a payload', () => {
	for (const [type, arms, value, declarations] of [
		['(Bool, Int)?', 'Some((true, _)) => 1, Some((false, _)) => 2, None => 0', [false, 0], ''],
		['Box?', 'Some(Box { first: true }) => 1, Some(Box { first: false }) => 2, None => 0', { first: false, second: true }, box],
		['List<Bool>?', 'Some([]) => 1, Some([false, ..._]) => 2, Some([true, ..._]) => 3, None => 0', [false, true], ''],
	] as const) {
		const complete = match(type, arms, declarations);
		assert.deepEqual(complete.diagnostics, [], arms);
		assert.equal(evaluatePureFunction(complete.ast!, 'read', [some(value)]), 2, arms);
	}
});

test('OR patterns cover their alternatives, including inside constructors', () => {
	for (const [type, arms, value] of [
		['Bool', 'true | false => 1', false],
		['Bool?', 'Some(_) | None => 1', some(false)],
		['Bool?', 'Some(true | false) => 1, None => 0', some(false)],
	] as const) {
		const complete = match(type, arms);
		assert.deepEqual(complete.diagnostics, [], arms);
		assert.equal(evaluatePureFunction(complete.ast!, 'read', [value]), 1);
	}
});

test('record field intersections distribute over alternatives, ranges and nested constructors', () => {
	const decl = 'record Value { n: Int, b: Bool? }';
	const ranges = match('Value', 'Value { n: 1..=5, n: 3..=7 } => 1, Value { n: 2 } => 2, _ => 3', decl);
	assert.deepEqual(ranges.diagnostics, []);
	assert.equal(evaluatePureFunction(ranges.ast!, 'read', [{ n: 2, b: some(true) }]), 2);
	const patterns = 'Value { b: Some(true) | None, b: Some(_) } => 1, Value { b: Some(false) } => 2, Value { b: None } => 3';
	const choice = match('Value', patterns, decl);
	assert.deepEqual(choice.diagnostics, []);
	assert.equal(evaluatePureFunction(choice.ast!, 'read', [{ n: 2, b: some(false) }]), 2);
});

test('complete OR alternatives remain independent across a large product', () => {
	const type = '(' + Array(32).fill('Bool?').join(', ') + ')';
	const arm = '(' + Array(32).fill('Some(true) | Some(false) | None').join(', ') + ') => 1';
	assert.deepEqual(match(type, arm).diagnostics, []);
});

test('long list alternatives are distinguished without recursing once per element', () => {
	const prefix = Array(3_000).fill('1').join(', ');
	const arms = `[${prefix}, 0] => 1, [${prefix}, 1] => 2, _ => 3`;
	const result = match('List<Int>', arms);
	assert.deepEqual(result.diagnostics, []);
	const values: number[] = Array(3_001).fill(1);
	assert.equal(evaluatePureFunction(result.ast!, 'read', [values]), 2);
	values[3_000] = 0;
	assert.equal(evaluatePureFunction(result.ast!, 'read', [values]), 1);
});

test('recursive enum coverage stops at unrestricted subtrees', () => {
	const tree = 'enum Tree { Leaf(Bool), Node(Tree, Tree) }';
	const partial = 'Leaf(_) => 1, Node(Leaf(_), _) => 2';
	const complete = partial + ', Node(Node(_, _), _) => 3';
	assert.deepEqual(match('Tree', partial, tree).diagnostics.map(item => item.code), ['L3004']);
	assert.deepEqual(match('Tree', complete, tree).diagnostics, []);
});

test('literal keys cannot consume a wildcard or an unrelated pattern', () => {
	const result = match('String?', 'Some("*") => 1, Some(_) => 2, None => 3');
	assert.deepEqual(result.diagnostics, []);
	assert.equal(evaluatePureFunction(result.ast!, 'read', [some('*')]), 1);
	assert.equal(evaluatePureFunction(result.ast!, 'read', [some('other')]), 2);
	assert.deepEqual(match('String?', 'Some("*") => 1, None => 0').diagnostics.map(item => item.code), ['L3004']);
});

test('repeated record fields must satisfy every subpattern on the same value', () => {
	const partial = match('Box', 'Box { first: true, first: _ } => 1', box);
	assert.deepEqual(partial.diagnostics.map(item => item.code), ['L3004']);
	const both = match('Box', 'Box { first: true, first: flag } => if flag then 1 else 0, Box { first: false } => 2', box);
	assert.deepEqual(both.diagnostics, []);
	for (const first of [true, false]) {
		assert.equal(evaluatePureFunction(both.ast!, 'read', [{ first, second: true }]), first ? 1 : 2);
	}
});

test('the coverage of two Bool columns agree with their finite truth table', () => {
	const values = [[false, false], [false, true], [true, false], [true, true]] as const;
	const patterns = ['(true, _)', '(_, true)', '(false, _)', '(_, false)', '(true, true)', '(false, false)', '(_, _)'];
	const matches = (pattern: string, pair: readonly [boolean, boolean]) =>
		pattern.slice(1, -1).split(', ').every((item, i) => item === '_' || item === String(pair[i]));
	for (const first of patterns) for (const second of patterns) {
		const remaining = values.filter(value => !matches(first, value));
		const arms = first + ' => 1, ' + second + ' => 2';
		const expected = [];
		if (first === second) expected.push('L3002');
		if (remaining.some(value => !matches(second, value))) expected.push('L3004');
		const result = match('(Bool, Bool)', arms);
		assert.deepEqual(result.diagnostics.map(item => item.code), expected, arms);
		if (expected.length === 0) for (const value of values) {
			assert.equal(evaluatePureFunction(result.ast!, 'read', [value]), matches(first, value) ? 1 : 2);
		}
	}
});

test('an invalid pattern retains independent missing cases and duplicate diagnostics', () => {
	for (const [type, arms, codes] of [
		['Int', 'true => 1', ['L2043', 'L3005']],
		['Bool', '0 => 1', ['L2043', 'L3003']],
		['Int', 'true => 1, true => 2, _ => 3', ['L2043', 'L2043', 'L3002']],
		['Int?', 'Some(left) | Some(right) => 1, None => 0', ['L2075']],
		['Int?', 'Some(left) | None => 1', ['L2075']],
		['Int?', 'Some(left) | Some(right) => 1', ['L2075', 'L3004']],
		['Int?', 'Some(x) => 1', ['L1011', 'L3004']],
		['Int?', 'Some(x) => 1, Some(_) => 2', ['L1011', 'L3002', 'L3004']],
		['Int?', '"Some" => 1, None => 2', ['L2043', 'L3004']],
		['Bool', '"true" => 1, true => 2', ['L2043', 'L3003']],
		['Int?', 'Some((1, 2)) => 1', ['L2111', 'L3004']],
		['Int?', 'Some(false) => 1, None => 0', ['L2043']],
		['Int?', 'Some(1, 2) => 1, None => 0', ['L2032', 'L2043']],
		['(Bool, Bool)', '(1, true) => 1', ['L2043']],
		['Bool', 'Some(_) => 1, true => 2, false => 3', ['L2031']],
	] as const) {
		const result = match(type, arms);
		assert.deepEqual(result.diagnostics.map(item => item.code), codes, arms);
		assert.equal(result.output, undefined);
	}
});
