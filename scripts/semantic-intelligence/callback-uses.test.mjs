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
