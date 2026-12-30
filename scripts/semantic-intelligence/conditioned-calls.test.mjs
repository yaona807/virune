import assert from 'node:assert/strict';
import test from 'node:test';
import { indexCalls } from './call-query.mjs';
import { createConditionedQuery } from './conditioned-calls.mjs';
import { checkFixture } from './measure-calls.mjs';

const source = `import { step as apply } from "./lib.virune"
fn step(x: Int) -> Int => x - 1
fn other(x: Int) -> Int => x + 2
fn probe() -> Bool => true
fn choose(n: Int) -> Int {
	if n == 2 {
		return n |> apply
	}
	return step(n)
}
fn either(name: String, enabled: Bool) -> Int => if name == "test" && enabled then step(0) else other(1)
fn condition(flag: Bool) -> Int => if probe() && flag then step(0) else other(1)
fn both(flag: Bool) -> Bool => (flag && probe()) || (!flag && probe())
fn iterate(xs: List<Int>, stop: Bool) -> Int {
	for x in xs {
		if stop {
			continue
		}
		return apply(x)
	}
	return other(1)
}
fn repeat(go: Bool) -> Int {
	while go {
		return step(0)
	}
	return other(1)
}
fn mutable(flag: Bool) -> Int {
	let mut local = flag
	local = !flag
	return if local then step(0) else other(1)
}
fn lookup(s: String) -> Int => if s == "{{value}}" then step(0) else other(1)
fn select(s: String, flag: Bool) -> Int => match s {
	"😺" => match flag { true => step(1), false => other(2) }
	"" => apply(3)
	_ => step(4)
}
fn typed(n: Int) -> Int => match n { 0 => step(1), 9 => other(2), _ => apply(3) }
fn guarded(n: Int) -> Int => match n { 0 if probe() => step(0), _ => other(2) }
fn alternatives(n: Int) -> Int => match n { 1 | 2 => step(1), _ => other(2) }
fn dispatch(flag: Bool) -> Int => match (probe() || flag) { true => step(1), false => other(2) }
fn indirect(f: fn (Int) -> Int, x: Int) -> Int => f(x)
fn deferred(run: Bool) -> Int => if run then indirect(fn (x: Int) => step(x), 0) else other(1)
`;

const files = { 'lib.virune': 'pub fn step(x: Int) -> Int => x + 1\n', 'main.virune': source };
const project = await checkFixture(files);
assert.deepEqual(project.diagnostics.map(d => d.code), []);
const index = indexCalls(project);
const ask = createConditionedQuery(project);
const main = name => 'main.virune#' + name;

function check(name, values, targets) {
	const caller = main(name);
	const facts = new Map(Object.entries(values));
	const result = ask(caller, facts, { explain: true });
	const row = index.get(caller);
	assert.deepEqual(result.candidates.map(s => s.target), targets);
	assert.deepEqual(result.unknown, row.unknown);
	assert.equal(result.omitted, result.excluded.length);
	const original = [...row.outgoing].flatMap(([target, calls]) => calls.map(site => ({ ...site, target })));
	const positions = sites => sites.map(({ start, end, target }) => [start, end, target]).sort(([a], [b]) => a - b);
	assert.deepEqual(positions([...result.candidates, ...result.excluded]), positions(original));
	const { decisions, excluded, ...brief } = result;
	assert.deepEqual(ask(caller, facts), brief);
	return result;
}

test('early return removes the fallthrough, including across a renamed pipeline', () => {
	const result = check('choose', { n: 2 }, ['lib.virune#step']);
	const [{ start, end }] = result.candidates;
	assert.equal(source.slice(start, end), 'apply');
	assert.equal(result.decisions[0].condition, source.indexOf('n == 2'));
	assert.equal(result.decisions[0].value, true);
	assert.equal(result.excluded[0].blocks.length, 1);
	check('choose', { n: 4 }, [main('step')]);
	check('choose', {}, ['lib.virune#step', main('step')]);
});

test('expression-level choices preserve the prefix even for a known outcome', () => {
	check('either', { name: 'test' }, [main('step'), main('other')]);
	check('either', { name: 'test', enabled: true }, [main('step')]);
	check('either', { name: 'other' }, [main('other')]);
	check('either', { enabled: false }, [main('other')]);
	check('condition', { flag: true }, [main('probe'), main('step'), main('other')]);
	check('condition', { flag: false }, [main('probe'), main('other')]);
});

test('short circuits distinguish repeated sites of the same callee', () => {
	const a = check('both', { flag: true }, [main('probe')]);
	const b = check('both', { flag: false }, [main('probe')]);
	assert.equal(a.candidates[0].start, b.excluded[0].start);
	assert.equal(b.candidates[0].start, a.excluded[0].start);
	assert.notEqual(a.candidates[0].start, b.candidates[0].start);
	assert.equal(b.excluded[0].value, false);
	check('both', {}, [main('probe'), main('probe')]);
});

test('iterator exhaustion, continue and while branches use different MIR edges', () => {
	check('iterate', { stop: true }, [main('other')]);
	check('iterate', { stop: false }, ['lib.virune#step', main('other')]);
	check('repeat', { go: true }, [main('step')]);
	check('repeat', { go: false }, [main('other')]);
});

test('matches on known scalars support nesting, defaults and repeated targets', () => {
	const result = check('select', { s: '😺', flag: false }, [main('other')]);
	assert.equal(result.excluded[0].matchTarget, source.indexOf('flag { true'));
	assert.equal(result.excluded[0].selectedArm, 1);
	assert.equal(result.excluded[1].selectedArm, 0);
	check('select', { s: '' }, ['lib.virune#step']);
	check('select', { s: '😺' }, [main('step'), main('other')]);
	check('select', { flag: false }, [main('other'), 'lib.virune#step', main('step')]);
	const fallback = check('select', { s: 'other' }, [main('step')]);
	assert.equal(fallback.candidates[0].start, source.indexOf('step(4)'));
	check('typed', { n: 0 }, [main('step')]);
	check('typed', { n: 9 }, [main('other')]);
	check('typed', { n: -1 }, ['lib.virune#step']);
});

test('match targets remain evaluated and unsupported arm choices stay open', () => {
	check('guarded', { n: 9 }, [main('probe'), main('step'), main('other')]);
	check('alternatives', { n: 1 }, [main('step'), main('other')]);
	check('dispatch', { flag: true }, [main('probe'), main('step')]);
	check('dispatch', { flag: false }, [main('probe'), main('step'), main('other')]);
});

test('mutable variables and interpolation syntax are not folded', () => {
	check('mutable', { flag: true }, [main('step'), main('other')]);
	check('lookup', { s: '{value}' }, [main('step'), main('other')]);
});

test('unresolved calls survive filtering, and results do not share mutable state', () => {
	const result = check('deferred', { run: false }, [main('other')]);
	assert.deepEqual(result.unknown.map(s => s.reason), ['nested-lambda']);
	result.unknown[0].reason = 'changed';
	result.candidates[0].target = 'changed';
	check('deferred', { run: false }, [main('other')]);
	check('deferred', { run: true }, [main('indirect')]);
	assert.deepEqual(check('indirect', {}, []).unknown.map(s => s.reason), ['parameter']);
});

test('a new build cannot reuse predicate values or sites', async () => {
	const other = await checkFixture({ ...files, 'main.virune': source.replace('n == 2', 'n == 3') });
	const next = createConditionedQuery(other);
	const facts = new Map([['n', 2]]);
	assert.equal(next(main('choose'), facts).candidates[0].target, main('step'));
	assert.equal(ask(main('choose'), facts).candidates[0].target, 'lib.virune#step');
});

test('reject invalid assumptions, unknown callers and invalid projects', async () => {
	for (const n of [null, true, '2', NaN, 1n, Infinity, -0, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => ask(main('choose'), new Map([['n', n]])), /Unsupported/);
	}
	assert.throws(() => ask(main('choose'), new Map([['local', 1]])), /Unsupported/);
	assert.throws(() => ask(main('iterate'), new Map([['xs', []]])), /Unsupported/);
	assert.throws(() => ask(main('choose'), { n: 2 }), /Expected/);
	assert.throws(() => ask(main('missing')), /outside/);
	const invalid = await checkFixture({ 'main.virune': 'fn bad(n: Int) -> Int {\n let n = 0\n return n\n}\n' });
	assert(invalid.diagnostics.some(d => d.code === 'L1007'));
	assert.throws(() => createConditionedQuery(invalid), /invalid project/);
});
