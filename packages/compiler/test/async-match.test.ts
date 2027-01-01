import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSource } from '../src/compiler.js';

const temporaryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.test-tmp');

async function compileAndLoad(source: string) {
	const text = `async fn value(n: Int) -> Int => n
async fn decide(flag: Bool) -> Bool => flag
${source}
`;
	const result = compileSource({ id: 1, path: 'match.virune', text }, { sourceMap: false });
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.output);
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'async-match-'));
	try {
		const path = join(root, 'match.mjs');
		await writeFile(path, result.output.code);
		return await import(pathToFileURL(path).href);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test('await in a match target, guard and nested arm runs in source order', async () => {
	const api = await compileAndLoad(`
pub async fn choose(flag: Bool) -> Int {
	return match await value(40) {
		n if await decide(false) => panic("failed guard")
		n if await decide(flag) => match true {
			true => n + await value(2)
			false => panic("unselected")
		}
		_ => 7
	}
}`);
	assert.equal(await api.choose(true), 42);
	assert.equal(await api.choose(false), 7);
});

test('a guard alone can suspend a match and continue to the following arm', async () => {
	const api = await compileAndLoad(`
pub async fn guarded(flag: Bool) -> Int {
	return match 40 {
		n if await decide(flag) => n + 2
		_ => 7
	}
}`);
	assert.equal(await api.guarded(false), 7);
	assert.equal(await api.guarded(true), 42);
});

test('an inner awaited match suspends enclosing matches across ordinary expressions', async () => {
	const api = await compileAndLoad(`
record Box { number: Int }
pub async fn nested() -> Int {
	return match true {
		true => Box { number: match false {
			true => 0
			false => await value(40)
		} }.number + 2
		false => 0
	}
}`);
	assert.equal(await api.nested(), 42);
});

test('an awaited match does not resolve a Future returned by its selected arm', async () => {
	const api = await compileAndLoad(`
pub async fn hold() -> Unknown {
	let pending = match await decide(true) {
		true => value(42)
		false => value(0)
	}
	return [pending]
}`);
	const [pending] = await api.hold();
	assert.ok(pending instanceof Promise);
	assert.equal(await pending, 42);
});

test('propagation in an awaited match exits the enclosing function', async () => {
	const api = await compileAndLoad(`
async fn fail() -> Result<Int, String> => Err("stop")
pub async fn attempt() -> Result<Int, String> {
	let n = match true {
		true => await fail()?
		false => 0
	}
	return Ok(n)
}`);
	assert.deepEqual(await api.attempt(), { $tag: 'Err', $values: ['stop'] });
});

test('nested async lambdas own their awaits inside a synchronous match', async () => {
	const api = await compileAndLoad(`
pub fn callback(flag: Bool) -> async fn() -> Int {
	return match flag {
		true => async fn() -> Int => match true {
			true => await value(42)
			false => 0
		}
		false => async fn() -> Int => await value(7)
	}
}`);
	assert.equal(await api.callback(true)(), 42);
	assert.equal(await api.callback(false)(), 7);
});

test('an ordinary match in an async function introduces no suspension point', async () => {
	const api = await compileAndLoad(`
pub async fn observe(report: fn(Int) -> Int) -> Int {
	let n = match true {
		true => 42
		false => 0
	}
	return report(n)
}`);
	const calls: number[] = [];
	const result = api.observe((n: number) => { calls.push(n); return n; });
	assert.deepEqual(calls, [42]);
	assert.equal(await result, 42);
});

test('awaited matches inside parallel entries stay in the child task', async () => {
	const api = await compileAndLoad(`
pub async fn run() -> Int {
	let pair = await parallel {
		left: match await decide(true) {
			true => value(42)
			false => value(0)
		},
	}
	return pair.left
}`);
	assert.equal(await api.run(), 42);
});

test('only the awaits reached by a match suspend the caller', async () => {
	const api = await compileAndLoad(`
pub async fn run(flag: Bool) -> Int {
	let mut observed = 0
	let choose = async fn() -> Int {
		let n = match (if flag then 40 else await value(40)) {
			x if flag || await decide(false) => if flag then x + 2 else await value(0)
			_ => await value(7)
		}
		observed = n
		return n
	}
	let pending = choose()
	let before = observed
	let after = await pending
	return before + after
}`);
	assert.equal(await api.run(true), 84);
	assert.equal(await api.run(false), 7);
});

test('awaiting a selected arm resumes in the same turn as a direct await', async () => {
	const api = await compileAndLoad(`
pub async fn run(report: fn(Int) -> Int) -> Int {
	let n = match true {
		true => await value(42)
		false => 0
	}
	return report(n)
}`);
	const calls: number[] = [];
	const pending = api.run((n: number) => { calls.push(n); return n; });
	assert.deepEqual([...calls], []);
	await Promise.resolve();
	assert.deepEqual([...calls], [42]);
	assert.equal(await pending, 42);
});

test('overlapping async lambda calls keep pattern bindings and interpolation separate', async () => {
	const api = await compileAndLoad(`
pub fn make() -> async fn(Int) -> String {
	return async fn(input: Int) -> String => match [input, input + 1] {
		[first, ...rest] if await decide(true) && List.length(rest) == 1 => "{first}"
		_ => "unexpected"
	}
}`);
	const run = api.make();
	assert.deepEqual(await Promise.all([run(40), run(41)]), ['40', '41']);
});

test('closures saved by a match in a while condition keep the binding from their own iteration', async () => {
	const api = await compileAndLoad(`
pub async fn run() -> Int {
	let mut i = 0
	let mut saved = fn() -> Int => 0
	let keep = fn(f: fn() -> Int) -> Bool {
		if i == 0 {
			saved = f
		}
		return i < 2
	}
	while match i {
		n if await decide(true) => keep(fn() -> Int => n)
		_ => false
	} {
		i = i + 1
	}
	return saved()
}`);
	assert.equal(await api.run(), 0);
});

test('awaited match loop bindings survive until the enclosing async callable defers run', async () => {
	const api = await compileAndLoad(`
pub async fn run(report: fn(Int) -> Unit) -> Unit {
	let mut i = 0
	while match i {
		n if await decide(true) => n < 2
		_ => false
	} {
		let captured = i
		defer report(match await value(captured) { n => n })
		i = i + 1
	}
	report(42)
}`);
	const observed: number[] = [];
	await api.run((value: number) => { observed.push(value); });
	assert.deepEqual(observed, [42, 1, 0]);
});

test('nested async lambda match locals and deferred registrations remain invocation-local', async () => {
	const api = await compileAndLoad(`
pub fn make(report: fn(Int) -> Unit) -> async fn(Int) -> Int {
	return async fn(base: Int) -> Int {
		let mut i = 0
		while match i {
			n if await decide(true) => n < 2
			_ => false
		} {
			let captured = base + i
			defer report(match await value(captured) { n => n })
			i = i + 1
		}
		report(base + 10)
		return base
	}
}`);
	const observed: number[] = [];
	const run = api.make((value: number) => { observed.push(value); });
	assert.deepEqual(await Promise.all([run(0), run(100)]), [0, 100]);
	assert.deepEqual(observed.filter(value => value < 100), [10, 1, 0]);
	assert.deepEqual(observed.filter(value => value >= 100), [110, 101, 100]);
});

test('unreached async defer registrations do not add a suspension point', async () => {
	const api = await compileAndLoad(`
pub async fn loop(n: Int) -> Int {
	let mut i = 0
	while i < n {
		defer panic("unexpected")
		i = i + 1
	}
	return 42
}
pub fn make(flag: Bool) -> async fn() -> Int {
	return async fn() -> Int {
		if flag {
			defer panic("unexpected")
		}
		return 42
	}
}`);
	for (const run of [() => api.loop(0), api.make(false)]) {
		const order: string[] = [];
		const result = run().then((value: number) => { order.push('settled'); return value; });
		queueMicrotask(() => { order.push('queued'); });
		assert.equal(await result, 42);
		assert.deepEqual(order, ['settled', 'queued']);
	}
});

test('checked primitive match patterns preserve integer and boolean literals', async () => {
	const api = await compileAndLoad(`
pub async fn choose(n: Int, flag: Bool) -> Int {
	return match await value(n) {
		0 => match flag { true => 1, false => 2 }
		9007199254740991 => 3
		_ => 4
	}
}`);
	assert.equal(await api.choose(0, true), 1);
	assert.equal(await api.choose(0, false), 2);
	// The existing Runtime equality distinguishes host-provided negative zero.
	assert.equal(await api.choose(-0, false), 4);
	assert.equal(await api.choose(Number.MAX_SAFE_INTEGER, true), 3);
	assert.equal(await api.choose(7, false), 4);
});
