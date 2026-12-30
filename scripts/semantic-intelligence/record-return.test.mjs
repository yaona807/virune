import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePureFunction } from '../../packages/compiler/dist/src/reference/evaluator.js';
import { checkFixture } from './measure-calls.mjs';
import { projectRecordReturns, projectReturns, traceReturn } from './return-slice.mjs';

const files = {
	'lib.virune': `pub record Row { left: Int, right: Int }
pub fn row(x: Int, y: Int) -> Row => Row { right: y, left: x }
pub fn flip(x: Int, y: Int) -> Row => row(y, x)
`,
	'main.virune': `import { Row as Pair, row as build, flip } from "./lib.virune"
record Row { left: Int, right: Int }
fn local(left: Int, right: Int) -> Row => Row { left, right }
fn cross(x: Int, y: Int) -> Pair => flip(y, x)
fn pipeline(x: Int, y: Int) -> Pair => x |> flip(y)
fn replaced(x: Int, y: Int, z: Int) -> Pair => build(x, y) with { right: z }
fn choice(flag: Bool, x: Int, y: Int) -> Pair => if flag then build(x, y) else build(y, 0)
fn branch(flag: Bool, x: Int, y: Int) -> Pair {
	if flag {
		return build(0, y)
	}
	return build(x, 0)
}
fn loop(n: Int, x: Int, y: Int) -> Pair {
	let mut i = 0
	let mut acc = x
	while i < n {
		acc = acc + i
		i = i + 1
	}
	return build(acc, y)
}
`,
};

const root = name => 'main.virune#' + name;
const entries = [
	['local', ['left'], ['right']],
	['cross', ['x'], ['y']],
	['pipeline', ['y'], ['x']],
	['replaced', ['x'], ['z']],
	['choice', ['flag', 'x', 'y'], ['flag', 'y']],
	['branch', ['flag', 'x'], ['flag', 'y']],
	['loop', ['n', 'x'], ['y']],
];

test('one field per call, through renaming, shadowing, updates and control flow', async () => {
	const project = await checkFixture(files);
	const original = projectReturns(project);
	const results = projectRecordReturns(project);
	for (const [name, left, right] of entries) {
		for (const [key, inputs] of [['left', left], ['right', right]]) {
			const value = traceReturn(results, root(name), key);
			assert.equal(value.status, 'normal-returns', name + '.' + key + ' ' + value.reason);
			assert.deepEqual(value.parameters, inputs);
		}
	}
	assert.deepEqual(projectReturns(project), original);
	assert.equal(traceReturn(original, root('local'), 'left').status, 'unknown');
	assert.deepEqual(projectRecordReturns({ ...project, modules: [...project.modules].reverse() }), results);
	assert.throws(() => traceReturn(results, root('cross'), 'absent'), /field/);
	const selected = traceReturn(results, root('cross'), 'left');
	assert.deepEqual(selected.functions.map(f => [f.id, f.field]), [
		[root('cross'), 'left'], ['lib.virune#flip', 'left'], ['lib.virune#row', 'left'],
	]);
	assert.equal(traceReturn(results, root('loop'), 'right').functions[0].sites.length, 1);
	assert.equal(traceReturn(results, root('replaced'), 'right').functions.length, 1);
	assert.equal(traceReturn(results, root('replaced'), 'left').functions.length, 2);
});

const check = text => checkFixture({ 'main.virune': 'record Row { left: Int, right: Int }\n' + text });

test('anchors refer to actual value expressions and distinguish carry from replacement', async () => {
	const project = await checkFixture(files);
	const result = projectRecordReturns(project);
	const source = files['main.virune'];
	const anchors = (fn, field) => traceReturn(result, root(fn), field).functions[0].values.map(value => {
		assert.equal(source.slice(0, value.offset).split('\n').length, value.line);
		return [value.role, source.slice(value.offset).match(/^\w+/u)?.[0]];
	});
	assert.deepEqual(anchors('local', 'left'), [['init', 'left']]);
	assert.deepEqual(anchors('replaced', 'left'), [['carry', 'build']]);
	assert.deepEqual(anchors('replaced', 'right'), [['override', 'z']]);
	const changed = { ...files, 'lib.virune': files['lib.virune'].replace('left: x', 'left: y') };
	const different = projectRecordReturns(await checkFixture(changed));
	assert.deepEqual(traceReturn(result, root('cross'), 'left').parameters, ['x']);
	assert.deepEqual(traceReturn(different, root('cross'), 'left').parameters, ['y']);
	result.get('lib.virune#row').fields.delete('left');
	assert.throws(() => traceReturn(result, root('cross'), 'left'), /Incomplete/);
});

test('accept checked record type arguments, keep generic calls and unsupported operations unknown', async () => {
	const project = await check(`record Box<T> { value: T }
fn explicit(n: Int) -> Box<Int> => Box<Int> { value: n }
fn inferred(n: Int) -> Box<Int> => Box { value: n }
fn make<T>(n: T) -> Box<T> => Box { value: n }
fn generic(n: Int) -> Box<Int> => make(n)
fn unsupported(n: Int) -> Row => Row { left: n, right: String.length("test") }
fn override(n: Int) -> Row => unsupported(n) with { right: n }
fn recurse(n: Int) -> Row => recurse(n)
fn local(n: Int) -> Row {
	let value = Row { left: n, right: 1 }
	return value
}
`);
	const results = projectRecordReturns(project);
	for (const name of ['explicit', 'inferred']) {
		assert.deepEqual(traceReturn(results, root(name), 'value').parameters, ['n']);
	}
	assert.equal(traceReturn(results, root('generic'), 'value').reason, 'unsupported-signature');
	assert.equal(traceReturn(results, root('unsupported'), 'left').reason, 'unresolved-call');
	assert.equal(traceReturn(results, root('override'), 'right').reason, 'unsupported-callee');
	assert.equal(traceReturn(results, root('recurse'), 'left').reason, 'recursive-dependency');
	assert.equal(traceReturn(results, root('local'), 'left').reason, 'unsupported-field-source');
	assert.deepEqual(traceReturn(results, root('local')).parameters, ['n']);
	const invalid = await check('fn bad() -> Row => Row { left: 0 }\n');
	assert.throws(() => projectRecordReturns(invalid), /invalid project/);
});

test('do not guess an order for duplicate overrides', async () => {
	const project = await check('fn twice(x: Row) -> Row => x with { left: 1, left: 2 }\n');
	if (project.diagnostics.some(d => d.severity === 'error')) {
		assert.throws(() => projectRecordReturns(project), /invalid project/);
	} else {
		assert.equal(traceReturn(projectRecordReturns(project), root('twice'), 'left').reason, 'duplicate-entry');
	}
});

test('normal value inputs do not prove completion or minimal runtime dependence', async () => {
	const project = await check(`fn divide(x: Int, y: Int) -> Row => Row { left: x, right: 1 / y }
fn same(flag: Bool, x: Int, y: Int) -> Row => if flag then Row { left: x, right: y } else Row { left: x, right: 0 }
fn first(r: Row) -> Row => r
fn passed(x: Int, y: Int) -> Row => first(Row { left: x, right: y })
`);
	const result = projectRecordReturns(project);
	const ast = project.modules[0].ast;
	assert.deepEqual(traceReturn(result, root('divide'), 'left').parameters, ['x']);
	assert.equal(evaluatePureFunction(ast, 'divide', [7, 1]).left, 7);
	assert.throws(() => evaluatePureFunction(ast, 'divide', [7, 0]));
	assert.deepEqual(traceReturn(result, root('same'), 'left').parameters, ['flag', 'x']);
	for (const flag of [true, false]) assert.equal(evaluatePureFunction(ast, 'same', [flag, 7, 0]).left, 7);
	// Units on entry are entire parameters. Following an actual record
	// through a whole parameter can still retain an unnecessary source.
	assert.deepEqual(traceReturn(result, root('passed'), 'left').parameters, ['x', 'y']);
	for (const y of [1, 2]) assert.equal(evaluatePureFunction(ast, 'passed', [7, y]).left, 7);
});

test('162 authored constructor, forwarding and update combinations agree with one-hot values', async () => {
	const names = ['x', 'y', 'z', 'w'];
	const orders = ['xyz', 'xzy', 'yxz', 'yzx', 'zxy', 'zyx'];
	const lines = [];
	const expected = new Map();
	for (const left of 'abc') for (const right of 'abc') {
		const make = 'row' + left + right;
		lines.push('fn ' + make + '(a: Int, b: Int, c: Int) -> Row => Row { left: ' + left + ', right: ' + right + ' }');
		for (const order of orders) for (const key of ['', 'left', 'right']) {
			const call = make + '(' + [...order].join(', ') + ')';
			const name = 'select' + expected.size;
			lines.push('fn ' + name + '(x: Int, y: Int, z: Int, w: Int) -> Row => ' + call + (key ? ' with { ' + key + ': w }' : ''));
			const read = slot => order['abc'.indexOf(slot)];
			expected.set(name, { left: key === 'left' ? 'w' : read(left), right: key === 'right' ? 'w' : read(right) });
		}
	}
	const project = await check(lines.join('\n') + '\n');
	const rows = projectRecordReturns(project);
	assert.equal(expected.size, 162);
	for (const [name, fields] of expected) {
		for (const [key, input] of Object.entries(fields)) {
			assert.deepEqual(traceReturn(rows, root(name), key).parameters, [input]);
		}
		for (const active of names) {
			const value = evaluatePureFunction(project.modules[0].ast, name, names.map(n => Number(n === active)));
			for (const [key, input] of Object.entries(fields)) assert.equal(value[key], Number(input === active));
		}
	}
});
