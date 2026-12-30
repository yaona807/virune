import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluatePureFunction } from '../../packages/compiler/dist/src/reference/evaluator.js';
import { expected, files, unsupported } from './argument-cases.mjs';
import { checkFixture } from './measure-calls.mjs';
import { projectReturns, returnDependencies, traceReturn } from './return-slice.mjs';

const id = name => 'main.virune#' + name;
const check = source => checkFixture({ 'main.virune': source });

test('both pipeline forms, shadowed and re-exported names, branches and loops', async () => {
	const project = await checkFixture(files);
	const summaries = projectReturns(project);
	assert.equal(summaries.size, Object.keys(expected).length + unsupported.length);
	for (const [key, [inputs, lines, count]] of Object.entries(expected)) {
		const answer = summaries.get(key);
		assert.equal(answer.status, 'normal-returns', key);
		assert.deepEqual(answer.parameters, inputs, key);
		assert.deepEqual(answer.sites.map(site => site.line), lines, key);
		assert.equal(answer.sites.flatMap(site => site.calls).length, count, key);
	}
	const target = name => summaries.get(id(name)).sites[0].calls[0];
	assert.equal(target('shadow').target, id('first'));
	assert.equal(target('swapped').target, 'lib.virune#first');
	assert.deepEqual(target('pipeline').positions, [1]);
	assert.deepEqual(target('bare').positions, []);
	assert.deepEqual(projectReturns({ ...project, modules: [...project.modules].reverse() }), summaries);
});

test('a repeated callee has multiple call anchors but one shared body', async () => {
	const summaries = projectReturns(await checkFixture(files));
	const result = traceReturn(summaries, id('different'));
	assert.deepEqual(result.parameters, ['x', 'y']);
	assert.deepEqual(result.functions.map(row => row.id), [id('different'), 'lib.virune#first']);
	const calls = result.functions[0].sites[0].calls;
	assert.notEqual(calls[0].start, calls[1].start);
	for (const site of calls) assert.equal(files['main.virune'].slice(site.start, site.end), 'keep');
	const nested = summaries.get(id('nested')).sites[0].calls;
	assert.deepEqual(nested.map(call => call.target), ['lib.virune#first', 'lib.virune#wrap']);
	assert.throws(() => traceReturn(summaries, 'missing'), /outside/u);
	summaries.delete('lib.virune#first');
	assert.throws(() => traceReturn(summaries, id('different')), /Incomplete/u);
});

test('changing the selected formal updates downstream origins without any edge edit', async () => {
	const base = projectReturns(await checkFixture(files));
	const revised = { ...files, 'lib.virune': files['lib.virune'].replace('=> x\n', '=> skip\n') };
	const head = projectReturns(await checkFixture(revised));
	assert.deepEqual(base.get(id('distinct')).parameters, ['x']);
	assert.deepEqual(head.get(id('distinct')).parameters, ['z']);
	assert.deepEqual(base.get(id('nested')).parameters, ['z']);
	assert.deepEqual(head.get(id('nested')).parameters, ['y']);
	assert.deepEqual(head.get(id('shadow')), base.get(id('shadow')));
});

test('an unused actual can remove a whole local definition and a helper from the value slice', async () => {
	const project = await check(`fn helper(x: Int) -> Int => x + 1
fn left(x: Int, spare: Int) -> Int => x
fn start(a: Int, b: Int) -> Int {
	let ignored = helper(b)
	return left(a, ignored)
}
`);
	const matched = traceReturn(projectReturns(project), id('start'));
	const all = traceReturn(projectReturns(project, { allArguments: true }), id('start'));
	assert.deepEqual(matched.parameters, ['a']);
	assert.deepEqual(matched.functions.map(row => row.id), [id('start'), id('left')]);
	assert.deepEqual(matched.functions[0].sites.map(s => s.line), [5]);
	assert.deepEqual(all.parameters, ['a', 'b']);
	assert.equal(all.functions.length, 3);
	assert.deepEqual(all.functions[0].sites.map(s => s.line), [4, 5]);
});

test('do not discard unsupported calls, even in an ignored argument', async () => {
	const project = await checkFixture(files);
	const answers = projectReturns(project);
	for (const key of unsupported) assert.equal(traceReturn(answers, key).status, 'unknown');
	assert.equal(answers.get(id('callsRecur')).reason, 'recursive-dependency');
	const gap = answers.get(id('invalidInner'));
	assert.equal(gap.reason, 'unresolved-call');
	assert.equal(files['main.virune'].slice(gap.site.start, gap.site.end), 'String.length');
	const cycle = await check('fn a() -> Int => b()\nfn b() -> Int => a()\nfn c() -> Int => a()\n');
	for (const result of projectReturns(cycle).values()) assert.equal(result.reason, 'recursive-dependency');
});

test('a known name alone cannot justify generic, higher-order or effectful transfer', async () => {
	const project = await check(`fn generic<T>(x: T) -> T => x
fn useGeneric(x: Int) -> Int => generic(x)
fn ignore(f: fn (Int) -> Int) -> Int => 0
fn useFunction(f: fn (Int) -> Int) -> Int => ignore(f)
fn effect(x: Int) -> Int uses Console => x
fn useEffect(x: Int) -> Int uses Console => effect(x)
`);
	const result = projectReturns(project);
	for (const name of ['useGeneric', 'useFunction', 'useEffect']) {
		assert.equal(result.get(id(name)).status, 'unknown', name);
	}
	const invalid = await check('fn broken() -> Int => absent()\n');
	assert.throws(() => projectReturns(invalid), /invalid project/u);
});

test('an unmodeled callee propagates an anchored gap and the local mode is unchanged', async () => {
	const source = 'fn size(x: String) -> Int => String.length(x)\nfn use(x: String) -> Int {\n return size(x)\n}\n';
	const project = await check(source);
	const answer = projectReturns(project).get(id('use'));
	assert.equal(answer.reason, 'unsupported-callee');
	assert.equal(answer.site.target, id('size'));
	assert.equal(source.slice(answer.site.start, answer.site.end), 'size');
	assert.deepEqual(returnDependencies(project.modules[0]).map(r => r.reason), ['no-mir', 'CallExpression']);
});

test('81 compositions match independent slot arithmetic and all 729 one-hot evaluations', async () => {
	// Only these three finite projections and their combinations are run
	// through the pure interpreter. No repository input is executed.
	const options = [0, 1, 2];
	const names = Array.from({ length: 9 }, (_, i) => 'x' + i);
	const lines = options.map(i => 'fn take' + i + '(a: Int, b: Int, c: Int) -> Int => ' + 'abc'[i]);
	const truth = new Map();
	for (const outer of options) for (const a of options) for (const b of options) for (const c of options) {
		const picks = [a, b, c];
		const name = 'route' + outer + a + b + c;
		const inner = picks.map((k, i) => 'take' + k + '(' + names.slice(3 * i, 3 * i + 3).join(', ') + ')');
		lines.push('fn ' + name + '(' + names.map(x => x + ': Int').join(', ') + ') -> Int => take'
			+ outer + '(' + inner.join(', ') + ')');
		truth.set(name, 3 * outer + picks[outer]);
	}
	const project = await check(lines.join('\n') + '\n');
	const matched = projectReturns(project);
	const all = projectReturns(project, { allArguments: true });
	for (const [name, actual] of truth) {
		assert.deepEqual(matched.get(id(name)).parameters, [names[actual]]);
		assert.deepEqual(all.get(id(name)).parameters, names);
		for (let i = 0; i < names.length; i++) {
			const values = names.map((_, j) => Number(i === j));
			assert.equal(evaluatePureFunction(project.modules[0].ast, name, values), Number(i === actual));
		}
	}
});

test('argument measurement requires exactly one explicit pinned source root', () => {
	const script = fileURLToPath(new URL('./measure-arguments.mjs', import.meta.url));
	for (const args of [[], ['one', 'two']]) {
		const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /Expected the pinned source root from 666d3ac/u);
		assert.equal(result.stdout, '');
	}
});
