import assert from 'node:assert/strict';
import test from 'node:test';
import { TypeChecker } from '../src/checker/checker.js';
import { TypeOperations } from '../src/checker/type-operations.js';
import { compileSource } from '../src/compiler.js';
import { parseSource } from '../src/project/project.js';

function countTypeLookups(checker: TypeChecker, check: () => void): number {
	const { arena } = checker;
	const get = arena.get.bind(arena);
	let count = 0;
	arena.get = id => {
		count++;
		return get(id);
	};
	check();
	return count;
}

test('capturing a shared tuple visits the type graph without expanding every path', () => {
	const reads = (depth: number) => {
		const lines = ['fn run<T>(x: T) -> Int {', ' let p0 = fn() => None'];
		for (let i = 1; i <= depth; i++) lines.push(` let p${i} = (p${i - 1}, p${i - 1})`);
		lines.push(` let mut value = p${depth}`, ' let unused = fn() => value', ' return 1', '}');
		const parsed = parseSource({ id: 1, path: 'shared.virune', text: lines.join('\n') + '\n' });
		const { ast } = parsed;
		assert.ok(ast);
		assert.deepEqual(parsed.diagnostics, []);
		const checker = new TypeChecker();
		return countTypeLookups(checker, () => {
			assert.deepEqual(checker.check(ast).diagnostics.items, []);
		});
	};
	const small = reads(6);
	const large = reads(12);
	assert.ok(small > 0 && large < small * 4, `type lookups grew from ${small} to ${large}`);
});

test('a shared pattern must still match different actual types at each use', () => {
	const checker = new TypeChecker();
	const { arena } = checker;
	const types = new TypeOperations(checker);
	const parameter = arena.variable('T');
	const slot = types.captureMutable(arena.option(arena.variable('T')), new Map([['T', parameter]]), []);
	const substitution = new Map([['T', arena.int]]);
	assert.equal(types.substitute(slot, substitution), arena.option(arena.int));
	const before = arena.tuple([slot, slot]);
	const after = arena.tuple([arena.option(arena.int), arena.option(parameter)]);
	assert.equal(types.refineMutable(before, after, 'pair'), true);
	assert.equal(types.substitute(slot, substitution), arena.option(parameter));
});

test('shared chains below a branch are traversed once per type pair', () => {
	const reads = (depth: number) => {
		const checker = new TypeChecker();
		const { arena } = checker;
		const types = new TypeOperations(checker);
		const parameter = arena.variable('T');
		let child = arena.variable('T');
		for (let i = 0; i < depth; i++) child = arena.option(child);
		const tuple = arena.tuple(Array.from({ length: depth }, () => child));
		return countTypeLookups(checker, () => {
			assert.notEqual(types.captureMutable(tuple, new Map([['T', parameter]]), []), tuple);
		});
	};
	const small = reads(12);
	const large = reads(48);
	assert.ok(small > 0 && large < small * 6, `type lookups grew from ${small} to ${large}`);
});

const compile = (text: string) => compileSource({ id: 1, path: 'callbacks.virune', text: text + '\n' }, { sourceMap: false });

function rejected(text: string, mismatch: string) {
	const result = compile(text);
	assert.equal(result.output, undefined, text);
	assert.ok(result.diagnostics.some(d => d.code === 'L2043' && d.message === mismatch), JSON.stringify(result.diagnostics));
}

async function execute(text: string) {
	const result = compile(text);
	assert.deepEqual(result.diagnostics, []);
	const code = result.output!.code.replaceAll('@virune/runtime/v2/index.js', import.meta.resolve('@virune/runtime/v2/index.js'));
	return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
}

test('a callback cannot choose a fresh type for an enclosing type parameter', () => {
	for (const call of ['f(42)', '42 |> f()', '42 |> f']) {
		rejected(`fn bad<T>(item: T, f: fn(T) -> T) -> Int => ${call}
pub fn main() -> Int => bad("input", fn(s: String) -> String => s + "!")`, 'Int cannot be used as T');
	}
	rejected('fn nested<T>(f: fn(List<T>) -> Int) -> Int => f([42])', 'List<Int> cannot be used as List<T>');
	rejected('record Reader<T> { read: fn() -> T }\nfn bad<T>(r: Reader<T>) -> Int => r.read()', 'T cannot be used as Int');
	rejected('fn named<A>(f: fn(A) -> Int) -> Int {\n let apply = f\n return apply(42)\n}', 'Int cannot be used as A');
	rejected('async fn later<T>(f: async fn(T) -> Int) -> Int => await f(42)', 'Int cannot be used as T');
});

test('a callback result cannot be inferred from an incompatible expected type', () => {
	rejected(`fn bad<T>(read: fn() -> T) -> Int => read()
pub fn main() -> Int => bad<String>(fn() -> String => "wrong")`, 'T cannot be used as Int');
	rejected('fn nested<T>(f: fn() -> List<T>) -> List<Int> => f()', 'List<T> cannot be used as List<Int>');
	rejected('fn both<T, U>(x: T, read: fn(T) -> U) -> T => read(x)', 'U cannot be used as T');
	rejected('fn consume(n: Int) -> Int => n\nfn bad<T>(read: fn() -> T) -> Int => consume(read())', 'T cannot be used as Int');
	rejected('fn bad<T>(read: fn() -> T) -> Int {\n let n: Int = read()\n return n\n}', 'T cannot be used as Int');
});

test('declared generics still specialize at each call', async () => {
	const api = await execute(`
enum Box<T> { Put(T) }
fn identity<T>(value: T) -> T => value
fn apply<T>(x: T, callback: fn(T) -> T) -> T => callback(x)
fn forward<T>(x: T, callback: fn(T) -> T) -> T => x |> callback()
fn read<T>(callback: fn() -> T) -> T => callback()
fn echo<T>(x: T) -> T => identity(x)
pub fn first() -> Int => apply<Int>(echo(42), fn(v: Int) -> Int => v)
pub fn second() -> String => forward<String>(identity("ok"), fn(s: String) -> String => s)
pub fn third() -> Int => read<Int>(fn() -> Int => 42)
pub fn plain() -> Box<Int> => Put(42)
`);
	assert.equal(api.first(), 42);
	assert.equal(api.second(), 'ok');
	assert.equal(api.third(), 42);
	assert.deepEqual(api.plain(), { $tag: 'Put', $values: [42] });
});

test('a captured type parameter preserves existing module type references in locals and lambdas', async () => {
	const api = await execute(`record Value { x: Int }
record Cell<T> { item: T }
fn echo<T>(x: T) -> T => x
fn read<Value>(unused: Value) -> Int => (fn(p: Value) => p.x)(Value { x: 1 })
fn nested<Value>(unused: Value) -> Int {
 discard echo<Value>(unused)
 let local: Value = Value { x: 2 }
 let copy = fn(p: Value) -> Value {
  let cell: Cell<Value> = Cell<Value> { item: echo<Value>(p) }
  return cell.item
 }
 return copy(local).x
}
fn capture<T>(item: T) -> T {
 let local: T = item
 return (fn(p: T) -> T => echo<T>(p))(local)
}
pub fn main() -> Int => read(10) + nested("ok") + capture(4)`);
	assert.equal(api.main(), 7);
	for (const body of ['let local: Value = item', 'discard (fn(p: Value) => p)(item)', 'discard apply(Value { x: 1 })']) {
		const result = compile(`record Value { x: Int }
fn bad<Value>(item: Value, apply: fn(Value) -> Int) -> Int {
 ${body}
 return 0
}`);
		assert.equal(result.output, undefined, body);
		assert.ok(result.diagnostics.some(d => d.code === 'L2043'), body);
	}
});

test('forwarding an enclosing callback through a lambda does not rebind its parameter', () => {
	rejected(`fn bad<T>(f: fn(T) -> T) -> Int {
 let call = fn() => f(42)
 return call()
}`, 'Int cannot be used as T');
	rejected(`fn empty<T>() -> T? => None
fn bad<T>(x: T) -> Int? {
 let mut f = empty
 f = fn() => Some(x)
 return f()
}`, 'fn() -> Option<T> cannot be used as a generic function with type parameters <T>');
});

test('a factory can infer open slots but cannot generalize its captures', async () => {
	rejected(`fn bad<T>(x: T) -> Result<Int, Int> {
 let make = fn() => Err(x)
 return make()
}`, 'Result<Int, T> cannot be used as Result<Int, Int>');
	const api = await execute(`
fn wrap<T>(x: T) -> Result<Int, T> {
 let make = fn() => Err(x)
 return make()
}
fn empty<T>(value: T) -> T? {
 let make = fn() => None
 let n: Int? = make()
 let s: String? = make()
 return make()
}
pub fn fail() -> Result<Int, String> => wrap("why")
pub fn absent() -> Bool? => empty(false)
`);
	assert.deepEqual(api.fail(), { $tag: 'Err', $values: ['why'] });
	assert.deepEqual(api.absent(), { $tag: 'None', $values: [] });
});

test('both alternatives contribute fixed slots to a joined callback type', async () => {
	for (const choice of [
		'if take then fn() => Ok(x) else fn() => Err(y)',
		'if !take then fn() => Err(y) else fn() => Ok(x)',
		'pick(fn() => Ok(x), fn() => Err(y), take)',
	]) {
		const source = (result: string) => `fn pick<F>(a: F, b: F, useFirst: Bool) -> F => if useFirst then a else b
fn select<T, E>(x: T, y: E, take: Bool) -> ${result} {
 let f = ${choice}
 return f()
}`;
		for (const result of ['Result<Int, E>', 'Result<T, Int>']) rejected(source(result), `Result<T, E> cannot be used as ${result}`);
		const api = await execute(source('Result<T, E>') + `
pub fn yes() -> Result<Int, String> => select(42, "no", true)
pub fn no() -> Result<Int, String> => select(42, "no", false)`);
		assert.deepEqual(api.yes(), { $tag: 'Ok', $values: [42] });
		assert.deepEqual(api.no(), { $tag: 'Err', $values: ['no'] });
	}
});

test('contextual block lambdas keep captures from every return path', async () => {
	const source = (result: string) => `fn forward<T>(make: fn() -> T?) -> fn() -> T? => make
fn read<T>(x: T, empty: Bool) -> ${result} {
 let make = forward(fn() {
  if empty {
   return None
  }
  return Some(x)
 })
 return make()
}`;
	rejected(source('Int?'), 'Option<T> cannot be used as Option<Int>');
	rejected(`fn read<T>(x: T) -> Int? {
 let mut make = fn() => None
 let apply = fn() => make()
 make = fn() {
  return Some(x)
 }
 return apply()
}`, 'Option<T> cannot be used as Option<Int>');
	const api = await execute(source('T?') + `
pub fn present() -> String? => read("word", false)
pub fn absent() -> String? => read("word", true)`);
	assert.deepEqual(api.present(), { $tag: 'Some', $values: ['word'] });
	assert.deepEqual(api.absent(), { $tag: 'None', $values: [] });
});

test('a closure sees the type of a later assignment to its captured binding', async () => {
	const source = (result: string, annotation: string) => `fn read<T>(x: T) -> ${result} {
 let mut make = fn() => None
 let apply = fn()${annotation} => make()
 make = fn() => Some(x)
 return apply()
}`;
	rejected(source('Int?', ''), 'Option<T> cannot be used as Option<Int>');
	rejected(source('Int?', ' -> Int?'), 'A closure or loop reads make at an incompatible type. Annotate the mutable binding with its intended type');
	const api = await execute(source('T?', '') + `
fn before<T>(x: T) -> T? {
 let mut make = fn() => None
 let apply = fn() => make()
 let earlier: Int? = apply()
 make = fn() => Some(x)
 return apply()
}
pub fn first() -> String? => read("word")
pub fn second() -> String? => before("word")`);
	assert.deepEqual(api.first(), { $tag: 'Some', $values: ['word'] });
	assert.deepEqual(api.second(), api.first());
});

test('a lambda only writes its captured binding when called or made available to another reader', async () => {
	const program = (use: string) => `fn invoke(f: fn() -> Unit) -> Unit => f()
fn choose<T>(x: T) -> Int? {
 let mut read = fn() => None
 let update = fn() -> Unit {
  read = fn() => Some(x)
 }
 ${use}
 return read()
}
pub fn run() -> Int? => choose("text")`;
	for (const use of [
		'', 'let pending = fn() => update()', 'let pending = fn() -> Unit {\n update()\n }',
		'let pending = update', 'let first = update\n let second = first',
	]) {
		const unused = await execute(program(use));
		assert.deepEqual(unused.run(), { $tag: 'None', $values: [] });
	}
	for (const use of [
		'discard update()', 'let alias = update\n discard alias()', 'discard invoke(update)',
		'let first = update\n let second = first\n discard invoke(second)',
		'let pending = fn() => update()\n discard pending()',
		'let pending = fn() -> Unit {\n update()\n }\n discard pending()',
	]) {
		rejected(program(use), 'Option<T> cannot be used as Option<Int>');
	}
	const earlierReader = (use: string) => program(use)
		.replace('let update', 'let fetch = fn() -> Int? => read()\n let update')
		.replace('return read()', 'return fetch()');
	const api = await execute(earlierReader(''));
	assert.deepEqual(api.run(), { $tag: 'None', $values: [] });
	rejected(earlierReader('discard update()'), 'A closure or loop reads read at an incompatible type. Annotate the mutable binding with its intended type');
});

test('a stored writer runs at cleanup after the return value is captured', async () => {
	const program = (use: string) => `fn choose<T>(x: T, save: fn(T) -> Unit) -> Int? {
 let mut f = fn() => None
 let update = fn() -> Unit {
  f = fn() => Some(x)
  save(x)
 }
 ${use}
 return f()
}
pub fn run() -> (Int?, String?) {
 let mut saved: String? = None
 let keep = fn(v: String) -> Unit {
  saved = Some(v)
 }
 let result = choose("text", keep)
 return (result, saved)
}`;
	for (const use of ['defer update()', 'let alias = update\n defer alias()', 'discard update', 'let alias = update\n discard alias']) {
		const api = await execute(program(use));
		const none = { $tag: 'None', $values: [] };
		const saved = use.includes('defer') ? { $tag: 'Some', $values: ['text'] } : none;
		assert.deepEqual(api.run(), [none, saved]);
	}
	for (const use of ['discard update()', 'let alias = update\n discard alias()', 'defer update()\n discard update()']) {
		rejected(program(use), 'Option<T> cannot be used as Option<Int>');
	}
});

test('a completed stored reader does not observe later writes unless it can run again', async () => {
	const program = (call: string, result: string) => `fn choose<T>(x: T) -> Int? {
 let mut f = fn() => None
 let fetch = fn() -> Int? => f()
 let alias = fetch
 let first = ${call}
 f = fn() => Some(x)
 return ${result}
}
pub fn run() -> Int? => choose("text")`;
	for (const call of ['fetch()', 'alias()']) {
		const api = await execute(program(call, 'first'));
		assert.deepEqual(api.run(), { $tag: 'None', $values: [] });
		for (const result of ['fetch()', 'alias()']) {
			rejected(program(call, result), 'A closure or loop reads f at an incompatible type. Annotate the mutable binding with its intended type');
		}
	}
});

test('deferred writes follow registrations in reverse order and track later forwarding', async () => {
	const setup = `let mut f = fn() => None
 let mut route = fn() => None
 let update = fn() -> Unit {
  f = fn() => Some(x)
 }
 let redirect = fn() -> Unit {
  route = fn() => f()
 }
 let fetch = fn() -> Int? => route()`;
	for (const read of ['defer save(route())', 'defer save(fetch())']) {
		for (const link of ['discard redirect()', 'defer redirect()']) {
			const bad = deferredReader(setup, `${read}\n defer update()\n ${link}`);
			const result = compile(bad);
			assert.equal(result.output, undefined, bad);
			assert.deepEqual(result.diagnostics.map(d => d.code), ['L2043'], bad);
			const good = await execute(deferredReader(setup, `defer update()\n ${read}\n ${link}`));
			assert.deepEqual(good.run(false), { $tag: 'None', $values: [] });
		}
	}
});

test('returning a reader from a completed call preserves its access to later writes', () => {
	rejected(`fn choose<T>(x: T) -> Int? {
 let mut f = fn() => None
 let fetch = fn() -> Int? => f()
 let pass = fn() => fetch
 let next = pass()
 f = fn() => Some(x)
 return next()
}`, 'A closure or loop reads f at an incompatible type. Annotate the mutable binding with its intended type');
});

test('a nested invocation captures its result before running its own cleanup', async () => {
	const source = (body: string) => `fn choose<T>(x: T) -> Int? {
 let mut f = fn() => None
 let update = fn() -> Unit {
  f = fn() => Some(x)
 }
 let fetch = fn() -> Int? => f()
 let take = fn() -> Int? {
  defer update()
  return fetch()
 }
 ${body}
}
pub fn run() -> Int? => choose("text")`;
	const api = await execute(source('return take()'));
	assert.deepEqual(api.run(), { $tag: 'None', $values: [] });
	const after = compile(source('discard take()\n return fetch()'));
	assert.equal(after.output, undefined);
	assert.ok(after.diagnostics.some(d => d.code === 'L2043'));
});

test('linking an earlier cleanup in one arm does not consume the other arm’s dependency', async () => {
	const setup = `let mut f = fn() => None
 let mut route = fn() => None
 let mut target = fn() => None
 let update = fn() -> Unit {
  f = fn() => Some(x)
 }
 let redirect = fn() -> Unit {
  route = fn() => f()
 }
 let relay = fn() -> Unit {
  target = fn() => route()
 }
 defer save(target())
 defer redirect()`;
	for (const link of ['discard relay()', 'defer relay()']) {
		const branch = (other: string) => deferredReader(setup, `if flag {
  ${link}
 } else {
  ${other}
 }`);
		const safe = await execute(branch('discard update()'));
		for (const flag of [false, true]) assert.deepEqual(safe.run(flag), { $tag: 'None', $values: [] });
		for (const update of ['discard update()', 'defer update()']) {
			const bad = branch(`${link}\n  ${update}`);
			const result = compile(bad);
			assert.equal(result.output, undefined, bad);
			assert.deepEqual(result.diagnostics.map(d => d.code), ['L2043'], bad);
		}
	}
});

test('a single deferred call observes arguments in evaluation order', async () => {
	const setup = `let mut f = fn() => None
 let update = fn() -> Unit {
  f = fn() => Some(x)
 }
 let fetch = fn() -> Int? => f()
 let before = fn(v: Int?, ignored: Unit) -> Unit {
  save(v)
 }
 let after = fn(ignored: Unit, v: Int?) -> Unit {
  save(v)
 }
 let observe = fn(ignored: Unit) -> Unit {
  save(fetch())
 }`;
	for (const read of ['f()', 'fetch()']) {
		const safe = await execute(deferredReader(setup, `defer before(${read}, update())`));
		assert.deepEqual(safe.run(false), { $tag: 'None', $values: [] });
	}
	for (const call of ['after(update(), f())', 'after(update(), fetch())', 'observe(update())']) {
		const result = compile(deferredReader(setup, `defer ${call}`));
		assert.equal(result.output, undefined, call);
		assert.ok(result.diagnostics.some(d => d.code === 'L2043'), call);
	}
});

function pendingProgram(body: string, result = 'f()') {
	return `fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut f = fn() => None
 ${body}
 return ${result}
}
pub fn run(flag: Bool) -> Int? => choose("text", flag)`;
}

async function returnsNone(text: string) {
	const api = await execute(text);
	for (const flag of [false, true]) assert.deepEqual(api.run(flag), { $tag: 'None', $values: [] });
}

const factoryMismatch = 'Option<T> cannot be used as Option<Int>';
const incompatibleReader = (name: string) => `A closure or loop reads ${name} at an incompatible type. Annotate the mutable binding with its intended type`;

const updateAndFetch = `let fetch = fn() -> Int? => f()
 let update = fn() -> Bool {
  f = fn() => Some(x)
  return true
 }`;

test('only paths reaching a call can retain a replaced callback', async () => {
	const program = (branch: string) => pendingProgram(
		'let mut update = fn() -> Unit {\n  f = fn() => Some(x)\n }\n ' + branch + '\n discard update()');
	const reset = 'update = fn() -> Unit {}';
	const choose = (yes: string, no: string) => 'if flag {\n  ' + yes + '\n } else {\n  ' + no + '\n }';
	for (const branch of [
		choose('return None', reset),
		choose(reset, 'return None'),
		choose('return None', choose('return None', reset)),
		'if true { ' + reset + '\n }',
		'if false { return None\n } else { ' + reset + '\n }',
	]) await returnsNone(program(branch));
	rejected(program('if flag { ' + reset + '\n }'), factoryMismatch);
	rejected(program('if flag { ' + reset + '\n  return None\n }'), factoryMismatch);
	rejected(program('while flag { ' + reset + '\n  break\n }'), factoryMismatch);
	rejected(program(choose('return None', '')), factoryMismatch);
});

test('a loop entered unconditionally keeps the callback on each reachable break', async () => {
	const write = 'fn() -> Unit {\n  f = fn() => Some(x)\n }';
	const reset = 'update = fn() -> Unit {}';
	const program = (body: string, condition = 'true', call = 'update') => pendingProgram(
		'let mut update = ' + write + '\n let saved = update\n while ' + condition + ' {\n  ' + body + '\n }\n discard ' + call + '()');
	for (const body of [
		reset + '\n  break',
		'if flag {\n   ' + reset + '\n   break\n  } else {\n   ' + reset + '\n   break\n  }',
		'if flag { return None\n  }\n  ' + reset + '\n  break',
		reset + '\n  if flag { break\n  }\n  update = saved\n  return None',
		'while true {\n   ' + reset + '\n   break\n  }\n  break',
	]) await returnsNone(program(body));
	rejected(program(reset + '\n  break', 'flag'), factoryMismatch);
	rejected(program('if flag { break\n  }\n  ' + reset + '\n  break'), factoryMismatch);
	rejected(program(reset + '\n  if flag { break\n  }\n  update = saved\n  break'), factoryMismatch);
	rejected(program(reset + '\n  break', 'true', 'saved'), factoryMismatch);
	// The break keeps the incoming callback. The other path can write
	// before returning without changing the value at the call below.
	await returnsNone(pendingProgram('let mut update = fn() -> Unit {}\n while true {\n  if flag { break\n  }\n  update = '
		+ write + '\n  return None\n }\n discard update()'));
});

test('a completed call replaces the previous callback only on every returning path', async () => {
	const reset = 'update = fn() -> Unit {}';
	const program = (body: string, invoke = 'discard clear()', result = 'Unit', call = 'update') => pendingProgram(
		'let mut update = fn() -> Unit {\n  f = fn() => Some(x)\n }\n let saved = update\n let clear = fn() -> ' + result
		+ ' {\n  ' + body + '\n }\n ' + invoke + '\n discard ' + call + '()');
	await returnsNone(program(reset));
	await returnsNone(program(reset, 'let alias = clear\n discard alias()'));
	await returnsNone(program(reset, 'let outer = fn() -> Unit => clear()\n discard outer()'));
	await returnsNone(program('if flag {\n   ' + reset + '\n   return Unit\n  }\n  ' + reset));
	await returnsNone(program('if flag {\n   ' + reset + '\n  } else {\n   ' + reset + '\n  }'));
	rejected(program('if flag {\n   ' + reset + '\n  }'), factoryMismatch);
	rejected(program('if flag { return Unit\n  }\n  ' + reset), factoryMismatch);
	rejected(program('let n: Int? = if flag then None else Some(1)\n  let v = n?\n  ' + reset + '\n  return Some(v)', 'discard clear()', 'Int?'), factoryMismatch);
	rejected(program(reset, 'let selected = if flag then clear else fn() -> Unit {}\n discard selected()'), factoryMismatch);
	rejected(program(reset, 'if flag { discard clear()\n }'), factoryMismatch);
	rejected(program(reset, 'defer clear()'), factoryMismatch);
	rejected(program(reset, 'discard clear()', 'Unit', 'saved'), factoryMismatch);
	for (const callback of ['fn() -> Unit => clear()', 'fn() -> Unit {\n  ' + reset + '\n }']) {
		rejected(program(reset, 'let mut temp = fn() -> Unit {}\n let reader = fn() -> Unit => temp()\n temp = ' + callback), factoryMismatch);
	}
	rejected(program(reset + '\n  return true', 'discard flag || clear()', 'Bool'), factoryMismatch);
});

test('a skipped direct call cannot specialize a reader on later iterations', async () => {
	const program = (body: string) => pendingProgram(
		'for i in [1, 2] {\n  ' + body + '\n  f = fn() => Some(x)\n }', 'None');
	const read = 'let n: Int? = f()';
	await returnsNone(program('if false { ' + read + '\n }'));
	await returnsNone(program('if true {} else { ' + read + '\n }'));
	await returnsNone(program('let n: Int? = if true then None else f()'));
	await returnsNone(program('let n: Int? = match flag { _ if false => f(), _ => None }'));
	rejected(program('if flag { ' + read + '\n }'), incompatibleReader('f'));
	rejected(program('if false { let bad: Bool = 1\n }'), 'Int cannot be used as Bool');
});

test('a skipped call contributes no deferred or captured reads', async () => {
	const deferred = (condition: string) => deferredReader('let mut f = fn() => None',
		'defer save(if ' + condition + ' then f() else None)\n f = fn() => Some(x)');
	const captured = (condition: string) => pendingProgram(
		'let read = fn() -> Int? => if ' + condition + ' then f() else None\n f = fn() => Some(x)', 'read()');
	await returnsNone(deferred('false'));
	await returnsNone(captured('false'));
	rejected(deferred('flag'), 'A deferred call reads f at an incompatible type. Annotate the mutable binding with its intended type');
	rejected(captured('flag'), incompatibleReader('f'));
});

test('a failed guard may affect another matching arm but not a disjoint pattern', async () => {
	const choose = (arms: string) => pendingProgram(updateAndFetch, 'match flag { ' + arms + ' }');
	for (const arms of [
		'true if update() => None, true => None, false => fetch()',
		'false => fetch(), true if update() => None, true => None',
		'false if update() => None, true => fetch(), false => None',
	]) await returnsNone(choose(arms));
	for (const arms of [
		'_ if update() => fetch(), _ => None',
		'true if !update() => None, true => fetch(), false => None',
		'true if !update() => None, _ => fetch()',
		'_ if !update() => None, true => fetch(), false => None',
	]) rejected(choose(arms), incompatibleReader('f'));
	rejected(pendingProgram(updateAndFetch + '\n discard match flag { true if update() => None, _ => None }', 'fetch()'), incompatibleReader('f'));
});

test('a broader guard keeps its own write even when a narrower guard wrote the same value', () => {
	for (const guard of ['!update()', 'flag || !update()', 'if flag then true else !update()']) {
		const result = `match flag {
  true if !update() => None
  _ if ${guard} => None
  true => None
  false => fetch()
 }`;
		rejected(pendingProgram(updateAndFetch, result), incompatibleReader('f'));
	}
});

test('an unguarded arm consumes earlier guard writes only for the inputs it covers', async () => {
	for (const [target, first, wider, narrower] of [
		['(flag, flag)', '(true, true)', '(true, _)', '(true, false)'],
		['if flag then 2 else 3', '2', '1..=2', '0..=1'],
		['Some(flag)', 'Some(true)', 'Some(_)', 'Some(false)'],
		['[flag, flag]', '[true, true]', '[true, ..._]', '[true]'],
	] as const) {
		const select = (next: string) => pendingProgram(updateAndFetch,
			'match ' + target + ' { ' + first + ' if !update() => None, ' + next + ' => None, _ => fetch() }');
		await returnsNone(select(wider));
		rejected(select(narrower), incompatibleReader('f'));
		rejected(select(wider + ' if !flag'), incompatibleReader('f'));
	}
});

test('constructing a variant stores a callback until the payload is selected or escapes', async () => {
	const setup = updateAndFetch + '\n let idle = fn() -> Bool => true\n ';
	const program = (body: string) => pendingProgram(setup + body, 'fetch()');
	await returnsNone(program('let saved = Some(update)'));
	for (const [value, pattern] of [
		['Some((idle, update))', 'Some((a, b))'],
		['(idle, update) |> Some', 'Some((a, b))'],
		['Ok((idle, update))', 'Ok((a, b))'],
		['Err((idle, update))', 'Err((a, b))'],
		['Both(idle, update)', 'Both(a, b)'],
		['Choice.Both(idle, update)', 'Both(a, b)'],
	] as const) {
		const prelude = 'enum Choice { Both(fn() -> Bool, fn() -> Bool) }\n';
		const call = (item: string) => prelude + program('let p = ' + value + '\n discard match p { ' + pattern + ' => ' + item + '(), _ => false }');
		await returnsNone(call('a'));
		rejected(call('b'), incompatibleReader('f'));
	}
	const consume = 'fn use(p: Option<fn() -> Bool>) -> Bool => match p { Some(cb) => cb(), None => false }\n';
	rejected(consume + program('let saved = Some(update)\n discard use(saved)'), incompatibleReader('f'));
});

test('guard writes reach only the part of an arm not covered by earlier patterns', async () => {
	const match = (expression: string) => pendingProgram(updateAndFetch, expression)
		.replaceAll('flag: Bool', 'flag: Bool, other: Bool').replace('choose("text", flag)', 'choose("text", flag, other)');
	for (const [target, guard, mask, gap, reader] of [
		['(flag, other)', '(true, _)', '(true, true)', '(true, false)', '(_, true)'],
		['Some((flag, other))', 'Some((_, false))', 'Some((true, false))', 'Some((true, true))', 'Some((true, _))'],
		['[flag, other]', '[true, ..._]', '[true, true]', '[true, false]', '[_, true]'],
		['if flag then 2 else 4', '2..=3', '2 => None, 3', '1 => None, 3', '_'],
		['if flag then 2 else 4', '1..=5', '1..=2 => None, 3..=5', '1 => None, 3..=5', '_'],
	] as const) {
		const program = (skip: string) => match('match ' + target + ' { ' + guard + ' if !update() => None, ' +
			skip + ' => None, ' + reader + ' => fetch()' + (reader === '_' ? '' : ', _ => None') + ' }');
		const api = await execute(program(mask));
		for (const a of [true, false]) for (const b of [true, false]) assert.deepEqual(api.run(a, b), { $tag: 'None', $values: [] });
		rejected(program(gap), incompatibleReader('f'));
		if (!mask.includes('=>')) rejected(program(mask + ' if !flag'), incompatibleReader('f'));
	}
});

test('immutable aliases of constructors retain the selected callback payload', async () => {
	const setup = updateAndFetch + '\n let idle = fn() -> Bool => true\n ';
	const program = (body: string) => pendingProgram(setup + body, 'fetch()');
	await returnsNone(program('let saved = Some\n let v = saved(update)'));
	for (const [builder, pattern] of [
		['Some', 'Some((a, b))'], ['Ok', 'Ok((a, b))'], ['Err', 'Err((a, b))'],
		['Pair', 'Pair((a, b))'], ['Choice.Pair', 'Pair((a, b))'],
	] as const) {
		const prelude = 'enum Choice { Pair((fn() -> Bool, fn() -> Bool)) }\n';
		const call = (item: string) => prelude + program('let ctor = ' + builder + '\n let make = ctor\n let p = make((idle, update))\n' +
			' discard match p { ' + pattern + ' => ' + item + '(), _ => false }');
		await returnsNone(call('a'));
		rejected(call('b'), incompatibleReader('f'));
	}
	const user = 'fn make(action: fn() -> Bool) -> Bool => action()\n';
	rejected(user + program('let copy = make\n discard copy(update)'), incompatibleReader('f'));
});

test('propagation projects a success value before a callback can run', async () => {
	const setup = updateAndFetch + '\n let idle = fn() -> Bool => true\n ';
	const program = (body: string) => pendingProgram(setup + body, 'fetch()');
	await returnsNone(program('let p = Some(update)\n let unused = p?'));
	for (const bound of ['let p = Some((idle, update))\n let pair = p?', 'let pair = Some((idle, update))?']) {
		const select = (name: string) => program(bound + '\n discard match pair { (a, b) => ' + name + '() }');
		await returnsNone(select('a'));
		rejected(select('b'), incompatibleReader('f'));
	}
});

test('a call loads its captured function before argument assignments', async () => {
	const program = (call: string, before = '', result = 'take()', initial = 'None', extra = '') =>
		`fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut g = fn() => None
 let mut f = fn(v: Unit) => ${initial}
 let update = fn() -> Unit {
  f = fn(v: Unit) => Some(x)
  ${extra}
 }
 let take = ${call}
 ${before}
 return ${result}
}
pub fn run(flag: Bool) -> Int? => choose("text", flag)`;
	for (const call of ['fn() => f(update())', 'fn() -> Int? => f(update())', 'fn() => update() |> f']) {
		await returnsNone(program(call));
		await returnsNone(program(call, 'let nested = fn() => take()', 'nested()'));
		await returnsNone(program(call, '', 'take()', 'g()'));
		for (const invalid of [
			program(call, 'discard update()'),
			program(call, 'discard take()'),
			program(call, 'discard take()', 'f(update())'),
			program(call, '', 'take()', 'g()', 'g = fn() => Some(x)'),
			program(call, 'f = fn(v: Unit) => g()', 'take()', 'None', 'g = fn() => Some(x)'),
		]) {
			const checked = compile(invalid);
			assert.equal(checked.output, undefined, invalid);
			assert.ok(checked.diagnostics.some(d => d.code === 'L2043'), invalid);
		}
	}
});

test('a later iteration and a deferred invocation can load a replacement', () => {
	const setup = `let mut f = fn(v: Unit) => None
 let update = fn() -> Unit {
  f = fn(v: Unit) => Some(x)
 }
 let take = fn() => f(update())`;
	for (const read of ['f(update())', 'take()']) {
		for (const body of [
			`for i in [1, 2] {
   save(${read})
  }`,
			`defer save(${read})
  discard update()`,
		]) {
			const source = deferredReader(setup, `let runBoth = fn() -> Unit {
  ${body}
 }
 discard runBoth()`);
			const checked = compile(source);
			assert.equal(checked.output, undefined, source);
			assert.ok(checked.diagnostics.some(d => d.code === 'L2043'), source);
		}
	}
});

test('a forwarded deferred read observes only earlier writes in the same expression', async () => {
	const setup = `let mut g = fn() => None
 let mut f = fn(v: Unit) => None
 let update = fn() -> Unit {
  g = fn() => Some(x)
 }
 let take = fn() -> Int? => f(update())
 let redirect = fn() -> Unit {
  f = fn(v: Unit) => g()
 }
 let idle = fn() -> Unit { }
 let before = fn(v: Int?, ignored: Unit) -> Unit {
  save(v)
 }`;
	for (const link of ['discard redirect()', 'defer redirect()']) {
		for (const call of ['save(f(update()))', 'save(take())']) {
			const source = deferredReader(setup, `defer ${call}\n ${link}`);
			const checked = compile(source);
			assert.equal(checked.output, undefined, source);
			assert.deepEqual(checked.diagnostics.map(d => d.code), ['L2043']);
		}
		await returnsNone(deferredReader(setup, `defer before(f(idle()), update())\n ${link}`));
	}
});

test('an inline callee runs after its argument has been read', async () => {
	const call = (argument: string) => '(fn(value: Int?) -> Int? {\n  f = fn() => Some(x)\n  return value\n })(' + argument + ')';
	for (const read of ['f()', 'fetch()']) {
		await returnsNone(pendingProgram(updateAndFetch, call(read)));
		rejected(pendingProgram(updateAndFetch + '\n discard ' + call('None'), read),
			read === 'f()' ? factoryMismatch : incompatibleReader('f'));
	}
});

test('a skipped while body keeps its diagnostics without contributing writes', async () => {
	const loop = (condition: string, body: string) =>
		pendingProgram(updateAndFetch + '\n while ' + condition + ' {\n  ' + body + '\n  break\n }', 'fetch()');
	for (const change of ['f = fn() => Some(x)', 'discard update()']) {
		for (const skipped of ['false', '!true', 'flag && false']) await returnsNone(loop(skipped, change));
		rejected(loop('flag', change), incompatibleReader('f'));
	}
	rejected(loop('false', 'let wrong: Int = false'), 'Bool cannot be used as Int');
	await returnsNone(pendingProgram('while false {\n  f = fn() => Some(x)\n }'));
});

test('a propagated error can return a callback without running the success path', async () => {
	const callbacks = 'Result<fn() -> Bool, fn() -> Bool>';
	const setup = updateAndFetch + '\n let idle = fn() -> Bool => true\n let attempt = fn() -> ' + callbacks + ' {\n' +
		'  let p: ' + callbacks + ' = if flag then Err(update) else Ok(idle)\n  let cb = p?\n  return Ok(cb)\n }\n let saved = attempt()';
	const choose = (arms: string) => pendingProgram(setup + '\n discard match saved { ' + arms + ' }', 'fetch()');
	await returnsNone(choose('Ok(ok) => ok(), Err(_) => false'));
	rejected(choose('Ok(_) => false, Err(fail) => fail()'), incompatibleReader('f'));
});

test('a skipped return cannot supply a callback to a factory or a write to an earlier defer', async () => {
	for (const keyword of ['if', 'while']) {
		const factory = (condition: string, cb: string) => pendingProgram(updateAndFetch + '\n let make = fn() -> fn() -> Bool {\n  ' +
			keyword + ' ' + condition + ' {\n   return ' + cb + '\n  }\n  return fn() => true\n }\n discard make()()', 'fetch()');
		for (const cb of ['update', 'fn() => update()']) {
			await returnsNone(factory('false', cb));
			rejected(factory('flag', cb), incompatibleReader('f'));
		}
		const program = (condition: string) => deferredReader('let mut f = fn() => None',
			'defer save(f())\n ' + keyword + ' ' + condition + ' {\n  f = fn() => Some(x)\n' + (keyword === 'while' ? '  break\n' : '') + ' }');
		await returnsNone(program('false'));
		rejected(program('flag'), 'A deferred call reads f at an incompatible type. Annotate the mutable binding with its intended type');
		const invoke = 'fn invoke(act: fn() -> Unit) -> Unit => act()\n';
		const indirect = (condition: string) => invoke + program(condition).replace('defer save(f())',
			'let observe = fn() -> Unit {\n  save(f())\n }\n defer invoke(fn() -> Unit {\n  observe()\n })');
		await returnsNone(indirect('false'));
		rejected(indirect('flag'), 'A deferred call reads f at an incompatible type. Annotate the mutable binding with its intended type');
	}
});

test('returning a callback from a local factory keeps the result pending', async () => {
	for (const make of ['fn() => update', 'fn() => fn() -> Bool {\n  f = fn() => Some(x)\n  return true\n }',
		'fn() -> fn() -> Bool {\n  return update\n }']) {
		const program = (call: string) => pendingProgram(updateAndFetch + '\n let make = ' + make + '\n let saved = make()\n ' + call, 'fetch()');
		await returnsNone(program(''));
		rejected(program('discard saved()'), incompatibleReader('f'));
	}
});

test('a returned reader retains writes to its local storage on the returning path', async () => {
	const factory = (body: string, result: string, use: string) =>
		'fn choose<T>(x: T, flag: Bool) -> Int? {\n let make = fn() -> ' + result + ' {\n  let mut f = fn() => None\n  ' +
		updateAndFetch + '\n  ' + body + '\n }\n let saved = make()\n return ' + use +
		'\n}\npub fn run(flag: Bool) -> Int? => choose("text", flag)';
	for (const [result, value, use] of [
		['fn() -> Int?', 'fetch', 'saved()'],
		['fn() -> fn() -> Int?', 'fn() => fetch', 'saved()()'],
		['Option<fn() -> Int?>', 'Some(fetch)', 'match saved { Some(cb) => cb(), None => None }'],
	] as const) {
		const take = 'return ' + value;
		const branch = 'if flag {\n   discard update()\n   ' + take + '\n  }\n  ' + take;
		rejected(factory(branch, result, use), incompatibleReader('f'));
		rejected(factory('discard update()\n  ' + take, result, use), incompatibleReader('f'));
		await returnsNone(factory(branch, result, 'None'));
		await returnsNone(factory(take, result, use));
	}
});

test('iteration binds the callbacks in the iterable without calling them', async () => {
	const loop = (value: string, body: string) => pendingProgram(updateAndFetch + '\n let callbacks = ' + value +
		'\n for cb in callbacks {\n  ' + body + '\n }', 'fetch()');
	for (const value of ['[update]', '[update, fn() -> Bool => true]']) {
		await returnsNone(loop(value, ''));
		rejected(loop(value, 'discard cb()'), incompatibleReader('f'));
	}
});

test('a jump skips the rest of this iteration but retains writes to surviving bindings', async () => {
	for (const jump of ['break', 'continue']) {
		const branch = 'if flag {\n   f = fn() => Some(x)\n   ' + jump + '\n  }';
		await returnsNone('fn choose<T>(x: T, flag: Bool) -> Int? {\n for i in [1, 2] {\n  let mut f = fn() => None\n  ' +
			branch + '\n  return f()\n }\n return None\n}\npub fn run(flag: Bool) -> Int? => choose("text", flag)');
		for (const read of ['fetch()', 'f()']) {
			const fresh = 'fn choose<T>(x: T, flag: Bool) -> Int? {\n for i in [1, 2] {\n  let mut f = fn() => None\n  ' +
				updateAndFetch + '\n  ' + branch + '\n  let item: Int? = ' + read +
				'\n }\n return None\n}\npub fn run(flag: Bool) -> Int? => choose("text", flag)';
			await returnsNone(fresh);
			const wrong = compile(fresh.replace('let item:', 'discard update()\n  let item:'));
			assert.equal(wrong.output, undefined);
			assert.ok(wrong.diagnostics.some(d => d.code === 'L2043'), read);
		}
		const result = compile(pendingProgram('for i in [1, 2] {\n  ' + branch + '\n }'));
		assert.equal(result.output, undefined, jump);
		assert.ok(result.diagnostics.some(d => d.code === 'L2043'), jump);
	}
});

test('only a continuing jump can feed a read in a later iteration', async () => {
	const loop = (jump: string) => pendingProgram(updateAndFetch + '\n for i in [0, 1] {\n' +
		'  if i == 0 && flag {\n   discard update()\n   ' + jump + '\n  }\n  let v: Int? = fetch()\n }', 'None');
	await returnsNone(loop('break'));
	rejected(loop('continue'), incompatibleReader('f'));
	rejected(loop('break').replace('return None', 'return fetch()'), incompatibleReader('f'));
});

test('an unreachable jump cannot change the next iteration and its body still type-checks', async () => {
	const program = (body: string) => pendingProgram(updateAndFetch + '\n while flag {\n' +
		'  if false {\n   ' + body + '\n   continue\n  }\n  break\n }', 'fetch()');
	await returnsNone(program('discard update()'));
	await returnsNone(program('f = fn() => Some(x)'));
	const invalid = compile(program('let wrong: Int = false'));
	assert.equal(invalid.output, undefined);
	assert.ok(invalid.diagnostics.some(d => d.code === 'L2043' && d.message === 'Bool cannot be used as Int'));
});

test('a callback parameter cannot run before the later arguments are evaluated', async () => {
	const invoke = 'fn invoke(cb: fn() -> Bool, value: Int?) -> Int? {\n discard cb()\n return value\n}\n';
	for (const read of ['f()', 'fetch()']) {
		await returnsNone(invoke + pendingProgram(updateAndFetch, 'invoke(update, ' + read + ')'));
		rejected(invoke + pendingProgram(updateAndFetch + '\n discard invoke(update, None)', read),
			read === 'f()' ? factoryMismatch : incompatibleReader('f'));
	}
});

test('short-circuit operators check the right operand but only replay reachable writes', async () => {
	const read = (condition: string) => pendingProgram(updateAndFetch + '\n discard ' + condition, 'fetch()');
	for (const skipped of ['false && update()', 'true || update()', '!true && update()', 'false && update() && update()']) await returnsNone(read(skipped));
	for (const possible of ['true && update()', 'false || update()', 'flag && update()', 'flag || update()']) {
		rejected(read(possible), incompatibleReader('f'));
	}
	const invalid = compile(read('false && 1'));
	assert.equal(invalid.output, undefined);
	assert.ok(invalid.diagnostics.some(d => d.code === 'L2043'));
});

test('selecting a record field only invokes the callback in that field', async () => {
	const call = (name: string) => 'record Ops { change: fn() -> Bool, safe: fn() -> Bool }\n' + pendingProgram(`${updateAndFetch}
 let ops = Ops { change: update, safe: fn() -> Bool => true }
 discard ops.${name}()`, 'fetch()');
	await returnsNone(call('safe'));
	rejected(call('change'), incompatibleReader('f'));
});

test('tuple pattern bindings retain their individual callbacks', async () => {
	const call = (name: string) => pendingProgram(`${updateAndFetch}
 let ops = (update, fn() -> Bool => true)
 discard match ops { (a, b) => ${name}() }`, 'fetch()');
	await returnsNone(call('b'));
	rejected(call('a'), incompatibleReader('f'));
});

test('record updates and branch joins preserve each saved callback', async () => {
	const header = 'record Ops { change: fn() -> Bool, safe: fn() -> Bool }\n';
	const setup = `${updateAndFetch}
 let original = Ops { change: update, safe: fn() -> Bool => true }
 let reset = original with { change: original.safe }
 let chosen = if flag then original else reset`;
	const call = (field: string) => header + pendingProgram(setup + '\n discard ' + field + '()', 'fetch()');
	await returnsNone(call('reset.change'));
	await returnsNone(call('chosen.safe'));
	rejected(call('original.change'), incompatibleReader('f'));
	rejected(call('chosen.change'), incompatibleReader('f'));
});

test('a list rest pattern starts its callback positions after the prefix', async () => {
	const call = (name: string) => pendingProgram(`${updateAndFetch}
 let idle = fn() -> Bool => true
 let actions = [idle, update, idle]
 discard match actions {
  [first, ...tail] => match tail { [a, b] => ${name}(), _ => true }
  _ => true
 }`, 'fetch()');
	await returnsNone(call('first'));
	await returnsNone(call('b'));
	rejected(call('a'), incompatibleReader('f'));
});

test('a reassigned callback runs its replacement and preserves a saved copy', async () => {
	const write = 'fn() -> Unit {\n  f = fn() => Some(x)\n }';
	const empty = 'fn() -> Unit {}';
	const setup = `let mut update = ${write}
 let saved = update`;
	await returnsNone(pendingProgram(`${setup}
 update = ${empty}
 discard update()`));
	await returnsNone(pendingProgram(`${setup}
 if flag {
  update = ${empty}
 } else {
  update = ${empty}
 }
 discard update()`));
	rejected(pendingProgram(`${setup}
 update = ${empty}
 discard saved()`), factoryMismatch);
	rejected(pendingProgram(`${setup}
 if flag {
  update = ${empty}
 }
 discard update()`), factoryMismatch);
	rejected(pendingProgram(`let mut update = ${empty}
 update = ${write}
 discard update()`), factoryMismatch);
});

test('an unconditional loop exit ends only that repetition', async () => {
	for (const loop of ['for i in [1, 2]', 'while flag']) {
		const body = (jump: string) => `${loop} {
  let earlier: Int? = f()
  f = fn() => Some(x)
  ${jump}
 }`;
		await returnsNone(pendingProgram(body('break'), 'None'));
		await returnsNone(pendingProgram(body('if flag {\n   break\n  } else {\n   break\n  }'), 'None'));
		rejected(pendingProgram(body('break')), factoryMismatch);
		rejected(pendingProgram(body('continue'), 'None'), incompatibleReader('f'));
		rejected(pendingProgram(body('if flag {\n   break\n  } else {\n   continue\n  }'), 'None'), incompatibleReader('f'));
	}
});

test('unused nested callbacks keep their reads pending across enclosing callbacks', async () => {
	const setup = (value: string) => `let outer = fn() -> Int? {
  let read = fn() -> Int? => f()
  return ${value}
 }
 f = fn() => Some(x)`;
	await returnsNone(pendingProgram(setup('read()'), 'None'));
	await returnsNone(pendingProgram(setup('None'), 'outer()'));
	rejected(pendingProgram(setup('read()'), 'outer()'), incompatibleReader('f'));
});

test('sibling expression arms never observe each other\'s writes', async () => {
	const setup = `let update = fn() -> Unit {
  f = fn() => Some(x)
 }
 let read = fn() -> Unit {
  let n: Int? = f()
 }`;
	for (const arm of [
		'if flag then update() else read()', 'if !flag then read() else update()',
		'match flag { true => update(), false => read() }',
	]) {
		await returnsNone(pendingProgram(setup + '\n discard ' + arm, 'None'));
		const selected = setup + '\n let call = ' + arm.replaceAll('()', '') + '\n discard call()';
		await returnsNone(pendingProgram(selected, 'None'));
		rejected(pendingProgram(selected), factoryMismatch);
		rejected(pendingProgram(setup + '\n discard ' + arm), factoryMismatch);
		rejected(pendingProgram(setup + '\n discard update()\n discard ' + arm, 'None'), incompatibleReader('f'));
	}
});

test('constructing or copying an aggregate keeps callback effects pending until use', async () => {
	const prefix = 'record Action { call: fn() -> Unit }\n';
	const write = 'fn() -> Unit {\n  f = fn() => Some(x)\n }';
	for (const [value, use] of [
		[`[${write}]`, 'for action in alias {\n  discard action()\n }'],
		[`(${write}, 0)`, 'discard match alias { (action, _) => action() }'],
		[`Action { call: ${write} }`, 'discard alias.call()'],
		[`[Action { call: ${write} }]`, 'for action in alias {\n  discard action.call()\n }'],
	] as const) {
		const setup = 'let holder = ' + value + '\n let alias = holder';
		await returnsNone(prefix + pendingProgram(setup));
		rejected(prefix + pendingProgram(setup + '\n ' + use), factoryMismatch);
	}
});

test('a completed read inside a stored invocation cannot observe subsequent writes', async () => {
	const fetch = 'let fetch = fn() -> Int? => f()';
	const write = 'f = fn() => Some(x)';
	for (const read of ['let first = fetch()', 'let first: Int? = f()']) {
		const step = (result: string) => `${fetch}
 let step = fn() -> Int? {
  ${read}
  ${write}
  return ${result}
 }`;
		await returnsNone(pendingProgram(step('first'), 'step()'));
		rejected(pendingProgram(step('fetch()'), 'step()'), incompatibleReader('f'));
		rejected(pendingProgram(step('first') + '\n discard step()', 'step()'), incompatibleReader('f'));
		await returnsNone(pendingProgram(`${fetch}
 for i in [1, 2] {
  ${read}
  ${write}
  return first
 }`, 'None'));
	}
	const arms = `${fetch}
 let step = fn() -> Int? {
  ${write}
  return None
 }`;
	for (const result of ['if flag then step() else fetch()', 'if !flag then fetch() else step()']) {
		await returnsNone(pendingProgram(arms, result));
		rejected(pendingProgram(arms + '\n discard step()', result), incompatibleReader('f'));
	}
});

test('collection queries do not invoke stored elements or discard their later effects', async () => {
	const setup = updateAndFetch + '\n let callbacks = [update]\n ';
	const program = (query: string, use = '') => pendingProgram(setup + query + '\n ' + use);
	for (const query of [
		'let size = List.length(callbacks)', 'discard callbacks |> List.isEmpty', 'discard List.isNotEmpty([update])',
		'let size = List.length\n discard size(callbacks)', 'discard (if flag then List.length else List.length)(callbacks)',
	]) {
		await returnsNone(program(query));
		rejected(program(query, 'discard match callbacks { [cb] => cb(), _ => false }'), factoryMismatch);
	}
	rejected(program('discard List.length([update()])'), factoryMismatch);
	rejected(program('discard List.map(callbacks, fn(cb: fn() -> Bool) -> Bool => cb())'), factoryMismatch);
});

test('selecting and copying list elements preserves pending calls and their positions', async () => {
	const setup = updateAndFetch + '\n let idle = fn() -> Bool => true\n let pair = [idle, update]\n ';
	const program = (body: string) => pendingProgram(setup + body);
	for (const select of ['List.first(pair)', 'List.last(pair)', 'pair |> List.get(1)', 'List.first(List.reverse(pair))']) {
		await returnsNone(program('discard ' + select));
	}
	const call = (value: string) => program('discard match ' + value + ' { Some(cb) => cb(), _ => false }');
	for (const [safe, unsafe] of [
		['List.first(pair)', 'List.last(pair)'],
		['List.get(pair, 0)', 'pair |> List.get(1)'],
		['List.last(List.reverse(pair))', 'List.first(List.reverse(pair))'],
		['List.first(List.append([idle], update))', 'List.last(List.append([idle], update))'],
		['List.first(List.prepend([update], idle))', 'List.first(List.prepend([idle], update))'],
		['List.first(List.concat([idle], [update]))', 'List.last(List.concat([idle], [update]))'],
		['List.last(List.take(pair, 1))', 'List.first(List.drop(pair, 1))'],
	] as const) {
		await returnsNone(call(safe));
		rejected(call(unsafe), factoryMismatch);
	}
	await returnsNone(program('discard List.length(List.append(pair, update))'));
	await returnsNone(program('let first = List.first\n discard first(pair)'));
	rejected(call('List.get(pair, if flag then 1 else 0)'), factoryMismatch);
	rejected(program('let i = if flag then 0 else 1\n let tail = List.drop(pair, i)\n discard match tail { [_, cb, ..._] => cb(), _ => false }'), factoryMismatch);
	rejected(program('let n = if flag then 0 else 1\n let copied = List.drop(pair, n)\n discard match copied { [_, ...tail] => match tail { [cb] => cb(), _ => false }, _ => false }'), factoryMismatch);
});

test('a guard known to succeed consumes only inputs that match its pattern', async () => {
	const after = (arms: string) => pendingProgram(updateAndFetch + '\n discard match flag { ' + arms + ' }');
	await returnsNone(after('_ if true => true, _ => update()'));
	await returnsNone(after('true if true => true, true if update() => false, _ => true'));
	rejected(after('true if true => true, _ => update()'), factoryMismatch);
	rejected(after('_ if update() || true => false, _ => true'), factoryMismatch);
	assert.ok(compile(after('_ if true => true, _ => missing()')).diagnostics.some(d => d.code === 'L1010'));
});

test('short-circuit writes follow the outcome of a condition through a returning arm', async () => {
	const choose = (condition: string, leave: boolean, returnOnExit = 'None') => pendingProgram(
		updateAndFetch + '\n if ' + condition + ' {\n  return ' + (leave ? returnOnExit : 'f()') + '\n }', leave ? 'f()' : returnOnExit);
	for (const [condition, leave] of [
		['flag && update()', true], ['flag || !update()', false],
		['!(flag && update())', false], ['!(flag || !update())', true],
	] as const) {
		await returnsNone(choose(condition, leave));
		rejected(choose(condition, !leave), factoryMismatch);
	}
	for (const result of ['false', '!flag', 'if flag then false else true']) {
		rejected(choose('flag && update()', true).replace('return true', 'return ' + result), factoryMismatch);
	}
	rejected(choose('flag && update() && !flag', true), factoryMismatch);
	rejected(choose('update() && flag', true), factoryMismatch);
});

test('while conditions send short-circuit writes to the body or the exit', async () => {
	const loop = (condition: string, result: string, body: string, after: string) => pendingProgram(
		updateAndFetch.replace('return true', 'return ' + result) + '\n while ' + condition + ' {\n  ' + body + '\n }', after);
	for (const [condition, result] of [['flag || update()', 'false'], ['!(flag && update())', 'true']] as const) {
		await returnsNone(loop(condition, result, 'return f()', 'None'));
		rejected(loop(condition, result, 'return None', 'f()'), factoryMismatch);
	}
	for (const [condition, result] of [['flag && update()', 'true'], ['!(flag || update())', 'false']] as const) {
		await returnsNone(loop(condition, result, 'return None', 'f()'));
		rejected(loop(condition, result, 'return f()', 'None'), factoryMismatch);
		rejected(loop(condition, result, 'break', 'f()'), factoryMismatch);
	}
	rejected(loop('flag || update()', '!flag', 'return f()', 'None'), factoryMismatch);
	rejected(loop('flag && update()', '!flag', 'return None', 'f()'), factoryMismatch);
});

test('the last failed test cannot change a completed read in an earlier iteration', async () => {
	const loop = (read: string, jump: string) => pendingProgram(updateAndFetch + '\n let mut more = flag\n while more || !update() {\n  ' +
		read + '\n  more = false\n  ' + jump + '\n }', 'None');
	for (const read of ['f()', 'fetch()']) {
		await returnsNone(loop('let value: Int? = ' + read, 'continue'));
		await returnsNone(loop('let value: Int? = ' + read, ''));
	}
	const deferred = deferredReader('let mut f = fn() => None', updateAndFetch +
		'\n let mut more = flag\n while more || !update() {\n  defer save(f())\n  more = false\n  continue\n }');
	rejected(deferred, incompatibleReader('f'));
});

test('conditional expressions used as conditions pass writes only to a possible outcome', async () => {
	const program = (condition: string, chosen: string, after: string, loop = 'if') =>
		pendingProgram(updateAndFetch + '\n ' + loop + ' (' + condition + ') {\n  return ' + chosen + '\n }', after);
	for (const keyword of ['if', 'while']) {
		for (const condition of [
			'if flag then update() else false',
			'if flag then false else update()',
			'if flag && update() then true else false',
			'if flag then (if !flag then false else update()) else false',
			'if flag then flag && update() else false',
			'false != (if flag then update() else false)',
			'match flag { true => update(), false => false }',
			'match flag { _ if flag && update() => true, _ => false }',
			'match flag { _ if (if flag then update() else false) => true, _ => false }',
		]) {
			await returnsNone(program(condition, 'None', 'f()', keyword));
			rejected(program(condition, 'f()', 'None', keyword), factoryMismatch);
		}
		for (const condition of [
			'if flag then !update() else true',
			'(if flag then update() else false) == false',
			// A failing guard has already performed its writes.
			'match flag { true if !update() => true, true => false, false => true }',
		]) {
			await returnsNone(program(condition, 'f()', 'None', keyword));
			rejected(program(condition, 'None', 'f()', keyword), factoryMismatch);
		}
	}
	rejected(program('if flag then update() else false', 'None', 'f()').replace('return true', 'return !flag'), factoryMismatch);
	const invalid = compile(program('if flag then update() else 1', 'None', 'None'));
	assert.equal(invalid.output, undefined);
	assert.deepEqual(invalid.diagnostics.map(d => d.code), ['L2042', 'L2043']);
	assert.equal(invalid.diagnostics[0]?.message, 'Incompatible result types Bool and Int');
	rejected(program('if flag then 1 else 2', 'None', 'None'), 'Int cannot be used as Bool');
});

test('a newtype constructor stores its callback without calling it', async () => {
	const action = 'newtype Action = fn() -> Unit\n';
	const program = (body: string) => action + pendingProgram('let update = fn() -> Unit {\n  f = fn() => Some(x)\n }\n ' + body);
	for (const body of [
		'let unused = Action.create(update)',
		'let wrap = Action.create\n let unused = wrap(update)',
		'let unused = update |> Action.create',
		'let unused = Action.create(fn() -> Unit {\n  f = fn() => Some(x)\n })',
	]) await returnsNone(program(body));
	const eager = 'fn wrap(op: fn() -> Unit) -> Action {\n op()\n return Action.create(op)\n}\n';
	rejected(eager + program('let used = wrap(update)'), factoryMismatch);
	const maker = 'record Maker { create: fn(fn() -> Unit) -> Action }\n';
	rejected(eager + maker + program('let m = Maker { create: wrap }\n let used = m.create(update)'), factoryMismatch);
	rejected(eager + program('let chooseWrap = if flag then Action.create else wrap\n let used = chooseWrap(update)'), factoryMismatch);
});

test('a false match guard skips the result but still evaluates the guard', async () => {
	const program = (guard: string, body = 'update()') => pendingProgram(
		updateAndFetch + '\n discard match flag { _ if ' + guard + ' => ' + body + ', _ => true }');
	await returnsNone(program('false'));
	await returnsNone(program('!true'));
	await returnsNone(program('false && update()'));
	await returnsNone(pendingProgram(updateAndFetch + '\n let idle = fn() -> Bool => true\n let picked = match flag { _ if false => update, _ => idle }\n discard picked()'));
	rejected(program('flag'), factoryMismatch);
	rejected(program('update() && false', 'true'), factoryMismatch);
	assert.ok(compile(program('false', 'missing()')).diagnostics.some(d => d.code === 'L1010'));
});

test('computed variant constructors store callbacks until the payload is called', async () => {
	for (const setup of [
		'let make = if flag then Some else Some',
		'let box = (Some, flag)\n let make = match box { (mk, _) => mk }',
		'let pair = (flag, (Some, flag))\n let make = match pair { (_, (mk, _)) => mk }',
		'let alias = Some\n let make = match flag { true => alias, false => Some }',
	]) {
		const program = (call: string) => pendingProgram(updateAndFetch + '\n ' + setup + '\n ' + call);
		await returnsNone(program('discard make(update)'));
		await returnsNone(program('discard update |> make'));
		rejected(program('let p = make(update)\n discard match p { Some(cb) => cb(), _ => false }'), factoryMismatch);
	}
});

test('propagation of a known None ends the continuation, even through immutable aliases', async () => {
	const program = (init: string, propagate = 'discard p?', tail = 'discard update()') =>
		pendingProgram(updateAndFetch + '\n ' + init + '\n ' + propagate + '\n ' + tail);
	for (const init of ['let p: Bool? = None', 'let q: Bool? = None\n let p = q', 'let p: Bool? = if flag then None else None']) {
		await returnsNone(program(init));
		await returnsNone(program(init, 'let ok = p?'));
	}
	for (const init of ['let p = Some(flag)', 'let p: Bool? = if flag then Some(flag) else None', 'let mut p: Bool? = None\n p = Some(flag)']) {
		rejected(program(init), factoryMismatch);
	}
	assert.ok(compile(program('let p: Bool? = None', 'discard p?', 'discard missing()')).diagnostics.some(d => d.code === 'L1010'));
});

const asyncFactoryProgram = (setup: string) => `async fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut f = fn() => None
 let make = async fn() => fn() -> Unit {
  f = fn() => Some(x)
 }
 let alias = make
 ${setup}
 return f()
}
pub async fn run(flag: Bool) -> Int? => await choose("text", flag)`;

test('awaiting a factory stores the returned callback until it is invoked', async () => {
	for (const take of ['let cb = await make()', 'let cb = await alias()', 'let future = make()\n let cb = await future']) {
		const api = await execute(asyncFactoryProgram(take));
		for (const flag of [false, true]) assert.deepEqual(await api.run(flag), { $tag: 'None', $values: [] });
		rejected(asyncFactoryProgram(take + '\n discard cb()'), factoryMismatch);
	}
});

test('parallel entries start their factories and store the returned callbacks by field', async () => {
	const program = (body: string) => asyncFactoryProgram('let idle = async fn() => fn() -> Unit {}\n ' + body);
	const pair = 'parallel { action: make(), other: idle() }';
	for (const take of ['let tasks = await ' + pair, 'let jobs = ' + pair + '\n let tasks = await jobs']) {
		for (const use of ['', '\n discard tasks.other()', '\n let saved = tasks.action']) {
			const api = await execute(program(take + use));
			for (const flag of [false, true]) assert.deepEqual(await api.run(flag), { $tag: 'None', $values: [] });
		}
		rejected(program(take + '\n discard tasks.action()'), factoryMismatch);
		rejected(program(take + '\n let saved = tasks.action\n discard saved()'), factoryMismatch);
	}
	rejected(program('let start = async fn() -> Unit {\n  f = fn() => Some(x)\n }\n discard await parallel { action: start() }'), factoryMismatch);
});

test('parallel try keeps callbacks in the corresponding success field or error payload', async () => {
	const program = (kind: string, call: string) => `async fn choose<T>(x: T) -> Int? {
 let mut f = fn() => None
 let make = async fn() -> Result<fn() -> Unit, fn() -> Unit> => ${kind}(fn() -> Unit {
  f = fn() => Some(x)
 })
 let idle = fn() -> Unit {}
 let jobs = await parallel try { task: make() }
 ${call}
 return f()
}
pub async fn run() -> Int? => await choose("text")`;
	const ok = 'discard match jobs { Ok(v) => v.task(), Err(_) => idle() }';
	const err = 'discard match jobs { Ok(_) => idle(), Err(cb) => cb() }';
	for (const [kind, live, skipped] of [['Ok', ok, err], ['Err', err, ok]] as const) {
		const api = await execute(program(kind, skipped));
		assert.deepEqual(await api.run(), { $tag: 'None', $values: [] });
		rejected(program(kind, live), factoryMismatch);
	}
});

test('a known conditional expression selects writes and returned callbacks from its live arm', async () => {
	const setup = updateAndFetch + '\n let idle = fn() -> Bool => true\n ';
	for (const [condition, yes, no] of [
		['false', 'update', 'idle'], ['!false', 'idle', 'update'],
		['flag && false', 'update', 'idle'], ['flag || true', 'idle', 'update'],
		['(if flag then false else false)', 'update', 'idle'], ['(if true then false else flag)', 'update', 'idle'],
	] as const) {
		for (const call of [true, false]) {
			const invoke = call ? '()' : '';
			const choose = (test: string) => pendingProgram(setup + 'let selected = if ' + test + ' then ' + yes + invoke +
				' else ' + no + invoke + (call ? '' : '\n discard selected()'));
			await returnsNone(choose(condition));
			rejected(choose('flag'), factoryMismatch);
			rejected(choose(yes === 'update' ? 'true' : 'false'), factoryMismatch);
		}
	}
	const mismatch = compile(pendingProgram(setup + 'let wrong: Int = if false then true else 1'));
	assert.equal(mismatch.output, undefined);
	assert.deepEqual(mismatch.diagnostics.map(d => [d.code, d.message]), [['L2042', 'Incompatible result types Bool and Int']]);
	const wrong = 'fn value(n: Int) -> Int => n\n' + pendingProgram(setup + 'let ignored = if false then value(true) else 1');
	rejected(wrong, 'Bool cannot be used as Int');
});

test('await completes the selected async call in conditional and match expressions', async () => {
	for (const select of ['if flag then fetch() else fetch()', 'match flag { true => fetch(), false => fetch() }']) {
		const program = (before: string, read: string) => `async fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut f = fn() => None
 let fetch = async fn() -> Int? => f()
 ${before}
 f = fn() => Some(x)
 return ${read}
}
pub async fn run(flag: Bool) -> Int? => await choose("text", flag)`;
		const call = 'await (' + select + ')';
		const api = await execute(program('let first = ' + call, 'first'));
		for (const flag of [false, true]) assert.deepEqual(await api.run(flag), { $tag: 'None', $values: [] });
		rejected(program('', call), incompatibleReader('f'));
	}
});

test('a directly awaited replacement completes before the next callback lookup', async () => {
	const program = (call: string) => `async fn tick() -> Unit {}
async fn choose<T>(x: T) -> Int? {
 let mut f = fn() => None
 let mut update = fn() -> Unit {
  f = fn() => Some(x)
 }
 let clear = async fn() -> Unit {
  discard await tick()
  update = fn() -> Unit {}
 }
 ${call}
 return f()
}
pub async fn run() -> Int? => await choose("text")`;
	const api = await execute(program('discard await clear()\n discard update()'));
	assert.deepEqual(await api.run(), { $tag: 'None', $values: [] });
	rejected(program('let job = clear()\n discard update()\n discard await job'), factoryMismatch);
});

test('a directly awaited callback has completed before the next write', async () => {
	const program = (before: string, result: string) => `async fn choose<T>(x: T) -> Int? {
 let mut f = fn() => None
 let fetch = async fn() -> Int? => f()
 let alias = fetch
 ${before}
 f = fn() => Some(x)
 return ${result}
}
pub async fn run() -> Int? => await choose("text")`;
	for (const call of ['fetch()', 'alias()']) {
		const before = 'let first = await ' + call;
		const api = await execute(program(before, 'first'));
		assert.deepEqual(await api.run(), { $tag: 'None', $values: [] });
		rejected(program(before, 'await ' + call), incompatibleReader('f'));
		rejected(program('let pending = ' + call, 'await pending'), incompatibleReader('f'));
	}
});

test('a late forwarding link reaches only writes preceding the read on this path', async () => {
	const change = 'route = fn() => source()';
	const read = 'let first = fetch()';
	const program = (actions: string) => pendingProgram(`let mut route = fn() => None
 let mut source = fn() => None
 let fetch = fn() -> Int? => f()
 let step = fn() -> Int? {
  ${actions}
  return first
 }
 source = fn() => Some(x)
 f = fn() => route()`, 'step()');
	await returnsNone(program(read + '\n  ' + change));
	rejected(program(change + '\n  ' + read), incompatibleReader('route'));
});

test('each possible callee has its own lifetime for repeated reads', async () => {
	const setup = (action: string) => `let read = fn() -> Unit {
  let n: Int? = f()
 }
 let first = fn() -> Unit {
  for i in [1, 2] {
   discard read()
  }
 }
 let second = fn() -> Unit {
  for j in [1, 2] {
   ${action}
   f = fn() => Some(x)
  }
 }`;
	for (const value of ['if flag then first else second', 'match flag { true => first, false => second }']) {
		const call = '\n let choice = ' + value + '\n discard choice()';
		await returnsNone(pendingProgram(setup('') + call, 'None'));
		rejected(pendingProgram(setup('discard read()') + call, 'None'), incompatibleReader('f'));
	}
});

test('a specialized reader only constrains a write when it can observe it', async () => {
	const program = (use: string) => `fn choose<T>(x: T) -> Int? {
 let mut f = fn() => None
 let fetch = fn() -> Int? => f()
 let call = fn() => fetch()
 f = fn() => Some(x)
 ${use}
}
pub fn run() -> Int? => choose("text")`;
	const api = await execute(program('return None'));
	assert.deepEqual(api.run(), { $tag: 'None', $values: [] });
	for (const use of ['return fetch()', 'return call()', 'let alias = fetch\n return alias()']) {
		rejected(program(use), 'A closure or loop reads f at an incompatible type. Annotate the mutable binding with its intended type');
	}
});

test('a stored reader used on a returning arm cannot observe its sibling', async () => {
	const source = (call: string) => `fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut f = fn() => None
 let fetch = fn() -> Int? => f()
 let update = fn() -> Unit {
  f = fn() => Some(x)
 }
 if flag {
  return fetch()
 }
 discard update()
 ${call}
}
pub fn left() -> Int? => choose("text", true)
pub fn right() -> Int? => choose("text", false)`;
	const api = await execute(source('return None'));
	assert.deepEqual(api.left(), { $tag: 'None', $values: [] });
	assert.deepEqual(api.right(), api.left());
	const conflict = 'A closure or loop reads f at an incompatible type. Annotate the mutable binding with its intended type';
	rejected(source('return fetch()'), conflict);
	rejected(`fn next<T>(x: T) -> Int? {
 let mut f = fn() => None
 let fetch = fn() -> Int? => f()
 for i in [0, 1] {
  if i == 1 {
   return fetch()
  }
  f = fn() => Some(x)
 }
 return None
}`, conflict);
});

test('only assignments on paths reaching a call fix its result type', async () => {
	const program = (reader: string, body: string) => `fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut make = fn() => None
 ${reader}
 ${body}
}
pub fn first() -> Int? => choose("text", true)
pub fn second() -> Int? => choose("text", false)`;
	const write = 'make = fn() => Some(x)';
	const branch = (yes: string, no?: string) => `if flag {\n${yes}\n}` + (no ? ` else {\n${no}\n}` : '');
	for (const [reader, call] of [['', 'return make()'], ['let read = fn() => make()', 'return read()']] as const) {
		for (const body of [
			branch(`${write}\nreturn None`) + '\n' + call,
			branch(write, call) + '\nreturn None',
			branch(`let safe = fn() -> Int? => make()\nreturn safe()`, write) + '\nreturn None',
			branch(call) + ` else if !flag {\n${write}\nreturn None\n}\n${call}`,
		]) {
			const api = await execute(program(reader, body));
			assert.deepEqual(api.first(), { $tag: 'None', $values: [] });
			assert.deepEqual(api.second(), api.first());
		}
		for (const body of [
			branch(write) + '\n' + call,
			branch(`${write}\n${call}`) + '\nreturn None',
			branch('return None', write) + '\n' + call,
		]) rejected(program(reader, body), 'Option<T> cannot be used as Option<Int>');
	}
});

function deferredReader(setup: string, body: string, result = 'Int?') {
	const output = result === 'T?' ? 'String?' : result;
	return `fn remember<T>(x: T, flag: Bool, save: fn(${result}) -> Unit) -> Unit {
 ${setup}
 ${body}
}
pub fn run(flag: Bool) -> ${output} {
 let mut got: ${output} = None
 let save = fn(v: ${output}) -> Unit {
  got = v
 }
 remember("text", flag, save)
 return got
}`;
}

test('defer checks the value a callback can read on exit, including earlier dependencies', async () => {
	const empty = 'let mut f = fn() => None';
	const later = 'f = fn() => Some(x)';
	const read = 'defer save(f())';
	const indirect = 'let mut g = fn() => None\n let mut f = fn() => g()';
	for (const [setup, body, flag] of [
		[empty, `${read}\n ${later}`, true],
		[empty, `if flag {\n  ${later}\n } else {\n  ${read}\n  ${later}\n }`, false],
		[indirect, `if flag {\n  let observe = fn() => f()\n } else {\n  ${read}\n  g = fn() => Some(x)\n }`, false],
		['let mut g = fn() => None\n ' + empty, `${read}\n f = fn() => g()\n g = fn() => Some(x)`, false],
		[empty, `if flag {\n  ${read}\n } else {\n  ${later}\n }\n ${later}`, true],
	] as const) {
		const source = deferredReader(setup, body);
		const result = compile(source);
		assert.deepEqual(result.diagnostics.map(d => d.code), ['L2043'], source);
		assert.equal(result.output, undefined);
		const valid = await execute(deferredReader(setup, body, 'T?'));
		assert.deepEqual(valid.run(flag), { $tag: 'Some', $values: ['text'] });
	}
});

test('a deferred read is separate from a saved copy or a write confined to the other branch', async () => {
	const write = 'f = fn() => Some(x)';
	const read = 'defer save(f())';
	for (const body of [
		`let previous = f\n defer save(previous())\n ${write}`,
		`if flag {\n  ${read}\n } else {\n  ${write}\n }`,
		`if flag {\n  ${write}\n } else {\n  ${read}\n }`,
		`if flag {\n  ${read}\n  return Unit\n }\n ${write}`,
	]) {
		const api = await execute(deferredReader('let mut f = fn() => None', body));
		assert.deepEqual(api.run(true), { $tag: 'None', $values: [] });
		assert.deepEqual(api.run(false), api.run(true));
	}
});

test('the first reader in an arm does not initialize an earlier forwarding dependency', async () => {
	const setup = 'let mut g = fn() => None\n let mut f = fn() => g()';
	const api = await execute(deferredReader(setup, `if flag {
  g = fn() => Some(x)
  let reader = fn() => f()
  discard reader
 } else {
  defer save(f())
 }`));
	assert.deepEqual(api.run(false), { $tag: 'None', $values: [] });
	assert.deepEqual(api.run(true), api.run(false));
});

test('a second defer after a branch also follows sources gained in the other arm', async () => {
	const setup = 'let mut g = fn() => None\n let mut f = fn() => None';
	const branch = `if flag {
  defer save(f())
 } else {
  f = fn() => g()
 }`;
	const write = 'g = fn() => Some(x)';
	const safe = await execute(deferredReader(setup, `${branch}\n ${write}`));
	assert.deepEqual(safe.run(true), { $tag: 'None', $values: [] });
	assert.deepEqual(safe.run(false), safe.run(true));
	const both = `${branch}\n defer save(f())\n ${write}`;
	const result = compile(deferredReader(setup, both));
	assert.deepEqual(result.diagnostics.map(d => d.code), ['L2043']);
	assert.equal(result.output, undefined);
	const valid = await execute(deferredReader(setup, both, 'T?'));
	assert.deepEqual(valid.run(false), { $tag: 'Some', $values: ['text'] });
});

test('deferred reads can cross iterations only for bindings shared by those iterations', async () => {
	const local = 'let mut f = fn() => None';
	const body = (fresh: boolean) => `for n in [0, 1] {
  ${fresh ? local : ''}
  if n == 0 {
   defer save(f())
  } else {
   f = fn() => Some(x)
  }
 }`;
	const invalid = compile(deferredReader(local, body(false)));
	assert.deepEqual(invalid.diagnostics.map(d => d.code), ['L2043']);
	assert.equal(invalid.output, undefined);
	const valid = await execute(deferredReader('', body(true)));
	assert.deepEqual(valid.run(false), { $tag: 'None', $values: [] });
});

test('returning loop paths leave the skipped path with its original factory', async () => {
	for (const loop of ['while flag', 'for n in items(flag)']) {
		for (const [body, rest] of [
			['f = fn() => Some(x)\n  return None', 'return f()'],
			['return f()', 'f = fn() => Some(x)\n return None'],
			['f = fn() => Some(x)\n  if flag {\n   return None\n  } else {\n   return None\n  }', 'return f()'],
		]) {
			const api = await execute(`fn items(flag: Bool) -> List<Int> => if flag then [1] else []
fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut f = fn() => None
 ${loop} {
  ${body}
 }
 ${rest}
}
pub fn run(flag: Bool) -> Int? => choose("other", flag)`);
			assert.deepEqual(api.run(false), { $tag: 'None', $values: [] });
			assert.deepEqual(api.run(true), api.run(false));
		}
	}
});

test('a captured result may keep a bound that accepts the enclosing parameter', async () => {
	const api = await execute(`fn choose<T>(x: T) -> Unknown? {
 let mut f = fn() => None
 let read = fn() -> Unknown? => f()
 f = fn() => Some(x)
 return read()
}
pub fn run() -> Unknown? => choose("text")`);
	assert.deepEqual(api.run(), { $tag: 'Some', $values: ['text'] });
	const saved = await execute(deferredReader('let mut f = fn() => None', 'defer save(f())\n f = fn() => Some(x)', 'Unknown?'));
	assert.deepEqual(saved.run(true), { $tag: 'Some', $values: ['text'] });

	// A wider element bound does not make an invariant list assignable.
	const result = compile(`fn empty<T>() -> List<T> => []
fn bad<T>(x: T) -> List<Unknown> {
 let mut f = fn() => empty()
 let read = fn() -> List<Unknown> => f()
 f = fn() => [x]
 return read()
}`);
	assert.deepEqual(result.diagnostics.map(d => d.code), ['L2043']);
	assert.equal(result.output, undefined);
});

test('a jump out of a branch can carry a write beyond the loop', () => {
	for (const jump of ['break', 'continue']) rejected(`fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut make = fn() => None
 for n in [1] {
  if flag {
   make = fn() => Some(x)
   if flag {
    ${jump}
   }
   return None
  }
 }
 return make()
}`, 'Option<T> cannot be used as Option<Int>');
});

test('a Never expression ends the arm before a later call on the skipped path', async () => {
	for (const exit of ['panic("stop")', 'discard panic("stop")', 'stop()']) {
		const api = await execute(`fn stop() -> Never => panic("stop")
fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut f = fn() => None
 if flag {
  f = fn() => Some(x)
  ${exit}
 }
 return f()
}
pub fn run(flag: Bool) -> Int? => choose("text", flag)`);
		assert.deepEqual(api.run(false), { $tag: 'None', $values: [] });
		assert.throws(() => api.run(true), /stop/u);
	}
});

test('writing an outer binding does not export every local reader', async () => {
	for (const value of ['Some(x)', 'other()']) {
		const api = await execute(`fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut saved = fn() => None
 let work = fn() -> Int? {
  let mut other = fn() => None
  saved = fn() => ${value}
  let mut f = fn() => None
  if flag {
   f = fn() => Some(x)
   return None
  }
  return f()
 }
 return work()
}
pub fn run(flag: Bool) -> Int? => choose("text", flag)`);
		assert.deepEqual(api.run(false), { $tag: 'None', $values: [] });
		assert.deepEqual(api.run(true), api.run(false));
	}
});

test('a saved reader belongs to the activation that returned it', async () => {
	const api = await execute(`fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut saved = fn() => None
 let work = fn() -> Unit {
  let mut f = fn() => None
  if flag {
   saved = fn() => f()
   return Unit
  }
  f = fn() => Some(x)
 }
 discard work()
 return saved()
}
pub fn run(flag: Bool) -> Int? => choose("text", flag)`);
	assert.deepEqual(api.run(false), { $tag: 'None', $values: [] });
	assert.deepEqual(api.run(true), api.run(false));
	rejected(`fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut source = fn() => None
 let mut saved = fn() => None
 let work = fn() -> Unit {
  let mut f = fn() => source()
  if flag {
   saved = fn() => f()
   return Unit
  }
 }
 discard work()
 source = fn() => Some(x)
 return saved()
}`, 'Option<T> cannot be used as Option<Int>');
});

test('returning from a callback preserves its writes and escaping readers', () => {
	rejected(`fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut saved = fn() => None
 let update = fn() -> Unit {
  let mut make = fn() => None
  let save = fn() -> Unit {
   saved = fn() => make()
  }
  discard save()
  if flag {
   make = fn() => Some(x)
   return Unit
  }
 }
 discard update()
 return saved()
}`, 'Option<T> cannot be used as Option<Int>');
	rejected(`fn forward<T>(f: fn() -> fn() -> T?) -> fn() -> fn() -> T? => f
fn choose<T>(x: T, flag: Bool) -> Int? {
 let mut source = fn() => None
 let create = forward(fn() {
  let mut make = fn() => None
  let read = fn() => make()
  if flag {
   make = fn() => source()
   return read
  }
  return read
 })
 let saved = create()
 source = fn() => Some(x)
 return saved()
}`, 'Option<T> cannot be used as Option<Int>');
});

test('capturing a callable does not expand unrelated recursive members', () => {
	const result = compile(`
record Node { next: Node? }
fn keep<T, E>(node: Node, x: T, y: E) -> T {
 let mut build = fn() => (node, None)
 let read = fn() => build()
 let choose = if true then fn() => (node, Ok(x)) else fn() => (node, Err(y))
 return x
}`);
	assert.deepEqual(result.diagnostics, []);
});

test('closures keep transitive reads separate from copies of a function value', async () => {
	for (const which of ['first', 'second']) {
		rejected(`fn bad<T>(x: T) -> Int? {
 let mut first = fn() => None
 let mut second = fn() => first()
 let read = fn() => if true then second() else first()
 ${which} = fn() => Some(x)
 return read()
}`, 'Option<T> cannot be used as Option<Int>');
	}
	const api = await execute(`
fn snapshot<T>(x: T) -> Int? {
 let mut f = fn() => None
 let read = fn() => f()
 let copy = f
 f = fn() => Some(x)
 return copy()
}
fn captured<T>(x: T) -> T? {
 let mut f: fn() -> T? = fn() => None
 let read = fn() -> T? => f()
 f = fn() => Some(x)
 return read()
}
pub fn earlier() -> Int? => snapshot("text")
pub fn later() -> String? => captured("text")`);
	assert.deepEqual(api.earlier(), { $tag: 'None', $values: [] });
	assert.deepEqual(api.later(), { $tag: 'Some', $values: ['text'] });
});

test('a loop can read an assignment on the next iteration, unless the binding is recreated', () => {
	const init = 'let mut f = fn() => None';
	const program = (local: boolean) => `fn run<T>(x: T) -> Int? {
 ${local ? '' : init}
 for n in [0, 1] {
  ${local ? init : ''}
  let value: Int? = f()
  if n == 1 {
   return value
  }
  f = fn() => Some(x)
 }
 return None
}`;
	rejected(program(false), 'A closure or loop reads f at an incompatible type. Annotate the mutable binding with its intended type');
	assert.deepEqual(compile(program(true)).diagnostics, []);
});

test('assigning a forwarding closure preserves the dependencies of earlier readers', async () => {
	const source = (relay: string, result: string) => `fn read<T>(value: T) -> ${result} {
 let mut first = fn() => None
 let mut second = fn() => None
 let get = fn() => second()
 ${relay}
 first = fn() => Some(value)
 return get()
}`;
	for (const relay of [
		'second = fn() => first()',
		'let forward = fn() => first()\n second = forward',
		// A later write breaks the cycle before either closure runs.
		'let forward = fn() => first()\n first = get\n second = forward',
		'let mut middle = fn() => None\n second = fn() => middle()\n middle = fn() => first()',
	]) {
		rejected(source(relay, 'Int?'), 'Option<T> cannot be used as Option<Int>');
		const api = await execute(source(relay, 'T?') + '\npub fn run() -> String? => read("yes")');
		assert.deepEqual(api.run(), { $tag: 'Some', $values: ['yes'] });
	}
	const fixed = source('second = fn() => first()', 'Int?').replace('fn() => second()', 'fn() -> Int? => second()');
	rejected(fixed, 'A closure or loop reads first at an incompatible type. Annotate the mutable binding with its intended type');
	const copy = await execute(source('second = first', 'Int?') + '\npub fn run() -> Int? => read("later")');
	assert.deepEqual(copy.run(), { $tag: 'None', $values: [] });
});

test('a repeated reader distinguishes its surrounding activation from a surviving binding', async () => {
	const api = await execute(`
fn loopLocal<T>(x: T) -> Int? {
 for n in [0, 1] {
  let mut f = fn() => None
  let read = fn() => f()
  let earlier: Int? = read()
  f = fn() => Some(x)
  discard earlier
 }
 return None
}
fn lambdaLocal<T>(x: T) -> Int? {
 let apply = fn() -> Int? {
  let mut f = fn() => None
  let read = fn() => f()
  let earlier: Int? = read()
  f = fn() => Some(x)
  return earlier
 }
 return apply()
}
pub fn loopResult() -> Int? => loopLocal("text")
pub fn lambdaResult() -> Int? => lambdaLocal("text")`);
	assert.deepEqual(api.loopResult(), { $tag: 'None', $values: [] });
	assert.deepEqual(api.lambdaResult(), { $tag: 'None', $values: [] });

	rejected(`fn innerLoop<T>(x: T) -> Int? {
 for n in [0, 1] {
  let mut f = fn() => None
  let read = fn() => f()
  for m in [0, 1] {
   let earlier: Int? = read()
   if m == 1 {
    return earlier
   }
   f = fn() => Some(x)
  }
 }
 return None
}`, 'A closure or loop reads f at an incompatible type. Annotate the mutable binding with its intended type');
});

test('a local closure escaping into a repeated surviving binding cannot hide its capture', async () => {
	const program = (result: string) => `fn saved<T>(x: T) -> ${result} {
 let mut previous = fn() => None
 for n in [0, 1] {
  let mut f = fn() => None
  let read = fn() => f()
  if n == 1 {
   return previous()
  }
  previous = read
  f = fn() => Some(x)
 }
 return None
}`;
	rejected(program('Int?'), 'A closure or loop reads f at an incompatible type. Annotate the mutable binding with its intended type');
	const api = await execute(program('T?') + '\npub fn run() -> String? => saved("text")');
	assert.deepEqual(api.run(), { $tag: 'Some', $values: ['text'] });
});

test('joined local captures do not create a synthetic surviving binding', async () => {
	const api = await execute(`
fn joined<T>(x: T, flag: Bool) -> Int? {
 for n in [0, 1] {
  let mut f = fn() => None
  let mut g = fn() => None
  let read = fn() => if flag then f() else g()
  let earlier: Int? = read()
  f = fn() => Some(x)
  discard earlier
 }
 return None
}
pub fn run() -> Int? => joined("text", true)`);
	assert.deepEqual(api.run(), { $tag: 'None', $values: [] });
});

test('contextual record construction and update retain captured outer type parameters', async () => {
	const record = 'record Reader<T> { read: fn() -> T? }\n';
	const construct = (result: string) => record + `fn read<T>(x: T) -> ${result} {
 let mut r = Reader { read: fn() => None }
 let get = fn() => r.read()
 r = Reader { read: fn() => Some(x) }
 return get()
}`;
	const update = (result: string) => record + `fn read<T>(x: T) -> ${result} {
 let r = Reader { read: fn() => None }
 let changed = r with { read: fn() => Some(x) }
 return changed.read()
}`;
	for (const program of [construct, update]) {
		rejected(program('Int?'), 'Option<T> cannot be used as Option<Int>');
		const api = await execute(program('T?') + '\npub fn run() -> String? => read("text")');
		assert.deepEqual(api.run(), { $tag: 'Some', $values: ['text'] });
	}
	// Concrete application arguments remain fixed: the record update does not
	// specialize an annotated Reader<Int> to a different nominal argument.
	rejected(record + `fn invalid<T>(x: T) -> Reader<Int> {
 let r: Reader<Int> = Reader { read: fn() => None }
 return r with { read: fn() => Some(x) }
}`, 'Option<T> cannot be used as Option<Int>');
});
