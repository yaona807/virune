// Indirect invocation sites, hand-read before implementing the propagation.
// A row is [containing function, callee spelling, possible named origins].
// Repetitions mean distinct sites. Include deliberately unsupported flows.
const entry = 'main.virune#';
const dispatch = 'dispatch.virune#';
const add = 'math.virune#step';
const sub = entry + 'step';

export const callbackFiles = {
	'math.virune': 'pub fn step(n: Int) -> Int => n + 1\n',
	'bridge.virune': 'pub import { step as next } from "./math.virune"\n',
	'dispatch.virune': `pub fn apply(op: fn(Int) -> Int, n: Int) -> Int => op(n)
pub fn first(f: fn(Int) -> Int, g: fn(Int) -> Int, n: Int) -> Int => f(n) + f(n)
pub fn relay(f: fn(Int) -> Int, g: fn(Int) -> Int, n: Int) -> Int => first(g, f, n)
pub fn cycle(f: fn(Int) -> Int, g: fn(Int) -> Int, n: Int) -> Int => if n == 0 then f(n) else cycle(g, f, n - 1)
`,
	'main.virune': `import { next as move } from "./bridge.virune"
import { apply, relay, cycle } from "./dispatch.virune"
record Handler { run: fn(Int) -> Int }
fn step(n: Int) -> Int => n - 1
fn spare(n: Int) -> Int => n
fn viaLocal(n: Int) -> Int {
	let alias = move
	let again = alias
	return again(n) + (n |> again)
}
fn swap(n: Int) -> Int => relay(spare, move, n)
fn piped(n: Int) -> Int => step |> apply(n)
fn rotated(n: Int) -> Int => cycle(move, step, n)
fn hidden(n: Int) -> Int {
	let stored = Handler { run: move }
	return stored.run(n)
}
fn either(n: Int) -> Int {
	let action = if n > 0 then move else step
	return action(n)
}
fn changed(n: Int) -> Int {
	let mut op = step
	if n > 0 {
		op = move
	}
	return op(n)
}
fn returning() -> fn(Int) -> Int => move
fn returned(n: Int) -> Int {
	let chosen = returning()
	return chosen(n)
}
pub fn root(n: Int) -> Int => viaLocal(n) + swap(n) + piped(n) + rotated(n)
`,
};

export const indirect = [
	[entry + 'viaLocal', 'again', [add]], [entry + 'viaLocal', 'again', [add]],
	[dispatch + 'apply', 'op', [sub]],
	[dispatch + 'first', 'f', [add]], [dispatch + 'first', 'f', [add]],
	[dispatch + 'cycle', 'f', [add, sub]],
	[entry + 'hidden', 'stored.run', [add]],
	[entry + 'either', 'action', [add, sub]],
	[entry + 'changed', 'op', [add, sub]],
	[entry + 'returned', 'chosen', [add]],
];

// Two existing compiler test inputs from #1022 (1c9dc48). The outer
// parameter invocation in chain is visible. Passing double through that
// indirect call into apply is a harder, separate question.
export const historicalCallbacks = [
	{
		files: { 'main.virune': `fn double(x: Int) -> Int => x + x
fn apply(f: fn(Int) -> Int) -> Int => f(21)
fn chain(f: fn(fn(Int) -> Int) -> Int) -> Int => f(double)
pub fn main() -> Int => chain(apply)
` },
		sites: [[entry + 'chain', 'f', [entry + 'apply']], [entry + 'apply', 'f', [entry + 'double']]],
	},
	{
		files: { 'main.virune': `fn get() -> Int => 42
fn apply(f: fn() -> Int) -> Int => f()
pub fn main() -> Int => apply(get)
` },
		sites: [[entry + 'apply', 'f', [entry + 'get']]],
	},
];

// Existing Virune conformance programs. Unknown escapes count individual
// function value occurrences at library boundaries, not library invocations.
export const callbackExamples = [
	['types/function-type-ok', '5a437a2a8d92ad603cf538a75b1d4d0769fc7f79aa4012ec76b9c31c1080ed7e',
		[[entry + 'invoke', 'action', [entry + 'audit']]]],
	['effects/open-effect-set-ok', '6298720018fdf267e20b689550dbce59d79c2ab7f706b75c41496161d326d263',
		[[entry + 'apply', 'action', [entry + 'log']]]],
	['composition/strategy-record-ok', '2d948104b65bf22fdc816800682b765b0c7923b1609c3e65c0e8f04c11c43912',
		[[entry + 'encode', 'encoder.encode', [entry + 'encodeUser']]]],
	['stdlib/result-option-ok', '00c34597ce268a546d20ecbc86e1e793d4b488eab87c87c4f125cc32e641a03a', [], ['double', 'positive', 'double']],
	['streams/stream-apis-ok', 'b38fcb7c44d19ffa5e268ac4b4ad1fa340442d69c71012af4005bf8b3e09bd29', [], ['double', 'positive']],
];
