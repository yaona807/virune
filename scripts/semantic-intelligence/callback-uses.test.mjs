import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePureFunction } from '../../packages/compiler/dist/src/reference/evaluator.js';
import { callbackFiles, historicalCallbacks, indirect } from './callback-cases.mjs';
import { indexCallbacks, traceCallbacks } from './callback-uses.mjs';
import { indexCalls } from './call-query.mjs';
import { measureCallbacks } from './measure-callbacks.mjs';
import { checkFixture } from './measure-calls.mjs';

const entry = name => 'main.virune#' + name;
const example = text => checkFixture({ 'main.virune': text });
const events = (index, name) => traceCallbacks(index, entry(name)).events;
const calls = list => list.filter(event => event.kind === 'invoke').map(event => event.caller);

test('the two compiler inputs distinguish the fixed argument of an indirect call', async () => {
	const project = await checkFixture(historicalCallbacks[0].files);
	const plain = indexCallbacks(project, { followFixedArguments: false });
	assert.deepEqual(calls(events(plain, 'double')), []);
	const index = indexCallbacks(project);
	const double = events(index, 'double');
	assert.deepEqual(calls(double), [entry('apply')]);
	const hop = double.find(e => e.kind === 'argument');
	assert.equal(hop.target, entry('apply'));
	assert.equal(hop.slot, 0);
	assert.equal(double.find(e => e.kind === 'invoke').via, double.indexOf(hop));
	const dispatch = events(index, 'apply').find(e => e.kind === 'invoke');
	assert.deepEqual([hop.caller, hop.indirectStart, hop.indirectEnd], [dispatch.caller, dispatch.start, dispatch.end]);
	assert.ok(double.some(e => e.reason === 'unlinked-call'));
	assert.deepEqual(index.calls, indexCalls(project));
	const other = indexCallbacks(await checkFixture(historicalCallbacks[1].files));
	assert.deepEqual(calls(events(other, 'get')), [entry('apply')]);
});

test('two dependent indirect transfers converge even in reverse activation order', async () => {
	const project = await example(`fn step(x: Int) -> Int => x + 1
fn apply(f: fn(Int) -> Int) -> Int => f(1)
fn route(g: fn(fn(Int) -> Int) -> Int) -> Int => g(step)
fn start(h: fn(fn(fn(Int) -> Int) -> Int) -> Int) -> Int => h(apply)
pub fn main() -> Int => start(route)
`);
	const index = indexCallbacks(project);
	assert.deepEqual(calls(events(index, 'route')), [entry('start')]);
	assert.deepEqual(calls(events(index, 'apply')), [entry('route')]);
	assert.deepEqual(calls(events(index, 'step')), [entry('apply')]);
	assert.equal(evaluatePureFunction(project.modules[0].ast, 'main'), 2);
});

test('do not pair the callee of one call with the varying argument of another', async () => {
	const project = await example(`fn yes(x: Int) -> Int => 1
fn no(x: Int) -> Int => 2
fn apply(f: fn(Int) -> Int) -> Int => f(1)
fn ignore(f: fn(Int) -> Int) -> Int => 0
fn route(h: fn(fn(Int) -> Int) -> Int, g: fn(Int) -> Int) -> Int => h(g)
pub fn main() -> Int => route(apply, yes) + route(ignore, no)
`);
	const index = indexCallbacks(project);
	for (const name of ['yes', 'no']) {
		assert.deepEqual(calls(events(index, name)), []);
		assert.ok(events(index, name).some(e => e.reason === 'unlinked-call'));
	}
	// This also misses the real invocation of yes.
	assert.equal(evaluatePureFunction(project.modules[0].ast, 'main'), 1);
});

test('a possible static transfer need not execute for any of the supplied inputs', async () => {
	const project = await example(`fn step(x: Int) -> Int => 1
fn apply(f: fn(Int) -> Int) -> Int => f(1)
fn ignore(f: fn(Int) -> Int) -> Int => 0
fn route(h: fn(fn(Int) -> Int) -> Int, flag: Bool) -> Int => if flag then h(step) else 0
pub fn main() -> Int => route(apply, false) + route(ignore, true)
`);
	const index = indexCallbacks(project);
	const result = events(index, 'step');
	assert.deepEqual(calls(result), [entry('apply')]);
	assert.deepEqual(result.filter(e => e.kind === 'argument').map(e => e.target), [entry('apply'), entry('ignore')]);
	assert.equal(evaluatePureFunction(project.modules[0].ast, 'main'), 0);
});

test('re-export, repeated sites, pipeline and recursion retain distinct witnesses', async () => {
	const project = await checkFixture(callbackFiles);
	const index = indexCallbacks(project);
	const root = 'math.virune#step';
	const { events: rows } = traceCallbacks(index, root);
	const local = rows.filter(e => e.kind === 'invoke' && e.caller === entry('viaLocal'));
	assert.equal(local.length, 2);
	assert.ok(local[0].end <= local[1].start);
	for (const { start, end, via } of local) {
		assert.equal(callbackFiles['main.virune'].slice(start, end), 'again');
		assert.equal(rows[via].name, 'again');
		assert.equal(rows[rows[via].via].name, 'alias');
	}
	assert.deepEqual(calls(rows).sort(), [
		'dispatch.virune#cycle', 'dispatch.virune#first', 'dispatch.virune#first',
		entry('viaLocal'), entry('viaLocal'),
	]);
	assert.deepEqual(calls(events(index, 'step')), ['dispatch.virune#apply', 'dispatch.virune#cycle']);
	const unused = events(index, 'spare');
	assert.deepEqual(unused.map(e => [e.kind, e.slot]), [['argument', 0], ['argument', 1]]);
	for (const [i, row] of rows.entries()) assert.ok(row.via === null || row.via < i);
	assert.deepEqual(index.calls, indexCalls(project));
});

test('keep the six missed pairs, including both mutable alternatives', async () => {
	const summary = measureCallbacks(await checkFixture(callbackFiles), indirect);
	for (const [key, expected] of Object.entries({
		direct: [0, 0, 13], sameType: [8, 64, 5], plain: [7, 0, 6], flow: [7, 0, 6],
	})) {
		const { tp, fp, fn } = summary[key];
		assert.deepEqual([tp, fp, fn], expected);
	}
	assert.equal(summary.gaps.mutable, 1);
	assert.equal(summary.gaps['other-value-use'], 5);
	assert.equal(summary.flow.missed.filter(s => s.includes('#changed/')).length, 2);
});

test('capture stops at the lambda instead of attributing its call to the creator', async () => {
	const project = await example(`fn step(x: Int) -> Int => x + 1
fn wrap(g: fn(Int) -> Int) -> fn(Int) -> Int => fn (n: Int) => g(n)
pub fn main() -> Int {
	let action = wrap(step)
	return action(1)
}
`);
	const result = events(indexCallbacks(project), 'step');
	assert.deepEqual(result.map(e => e.reason ?? e.kind), ['argument', 'nested-lambda']);
});

test('separate builds, reverse module order and UTF-16 anchors', async () => {
	const files = { ...callbackFiles, 'main.virune': '// 🌿\r\n' + callbackFiles['main.virune'].replaceAll('\n', '\r\n') };
	const project = await checkFixture(files);
	const other = await checkFixture(files);
	const first = indexCallbacks(project);
	const second = indexCallbacks({ ...other, modules: [...other.modules].reverse() });
	for (const root of first.origins.keys()) {
		assert.deepEqual(traceCallbacks(first, root), traceCallbacks(second, root));
	}
	const row = events(first, 'step').find(e => e.caller === entry('piped'));
	assert.equal(files['main.virune'].slice(row.start, row.end), 'step');
	const modules = project.modules.map(m => m.source.path.endsWith('math.virune')
		? other.modules.find(o => o.source.path === m.source.path) : m);
	assert.throws(() => indexCallbacks({ ...project, modules }), /Missing function origin/);
});

test('reject unchecked inputs, invalid code and unknown roots', async () => {
	assert.throws(() => indexCallbacks({ diagnostics: [], modules: [] }), /No checked modules/);
	const invalid = await example('fn bad() -> Int => missing(0)\n');
	assert.throws(() => indexCallbacks(invalid), /invalid project/);
	const index = indexCallbacks(await checkFixture(callbackFiles));
	assert.throws(() => traceCallbacks(index, 'other.virune#step'), /outside/);
});

test('exhaustive two-slot selections and aliases agree with a pure reference evaluation', async () => {
	for (const first of ['red', 'blue']) for (const second of ['red', 'blue']) {
		for (const mask of [0, 1, 2, 3]) for (const alias of ['h', 'local']) {
			const terms = [mask & 1 ? 'x(0)' : '0', mask & 2 ? 'y(0)' : '0'];
			const project = await example(`fn red(x: Int) -> Int => 1
fn blue(x: Int) -> Int => 10
fn select(x: fn(Int) -> Int, y: fn(Int) -> Int) -> Int => ${terms.join(' + ')}
fn route(h: fn(fn(Int) -> Int, fn(Int) -> Int) -> Int) -> Int {
	let local = h
	return ${alias}(${first}, ${second})
}
pub fn main() -> Int => route(select)
`);
			const index = indexCallbacks(project);
			const positions = name => calls(events(index, name)).filter(id => id === entry('select')).length;
			// With two calls at most and no branches each decimal digit
			// identifies the count of one origin in the evaluated result.
			const actual = evaluatePureFunction(project.modules[0].ast, 'main');
			assert.equal(positions('red'), actual % 10);
			assert.equal(positions('blue'), Math.floor(actual / 10));
		}
	}
});
