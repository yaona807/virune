import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '@virune/compiler';
import { formatSource } from '../src/index.js';

const compile = (text: string) => compileSource({ id: 1, path: 'main.virune', text });

test('formatter preserves explicit record type arguments, including nested constructions and updates', () => {
	const source = [
		'record Box<T> { value: T }',
		'record Pair<K,V> { left: K, right: V }',
		'fn make<T>() -> Box<List<T>> => Box<List<T>> { value: [] }',
		'fn pair() -> Pair<Int,Box<String?>> => Pair<Int,Box<String?>> { left: 1, right: Box<String?> { value: None } }',
		'fn update() -> Int => (Box<Int> { value: 1 } with { value: 42 }).value',
	].join('\n') + '\n';
	const result = formatSource(source);
	assert.deepEqual(result.errors, []);
	assert.match(result.text, /=> Box<List<T>> \{/u);
	assert.match(result.text, /=> Pair<Int, Box<String\?>> \{/u);
	assert.match(result.text, /right: Box<String\?> \{/u);
	assert.match(result.text, /=> Box<Int> \{/u);
	assert.deepEqual(formatSource(result.text), { text: result.text, changed: false, errors: [] });
});

test('formatter does not change which record constructions type-check', () => {
	for (const [record, expression, accepted] of [
		['Token<T> { value: Int }', 'Token<String> { value: 42 }.value', true],
		['Box<T> { value: T }', 'List.length(Box<List<Int>> { value: [] }.value)', true],
		['Box<T> { value: T }', 'Box<Bool> { value: 42 }.value', false],
		['Box<T> { value: T }', 'Box<Missing> { value: 42 }.value', false],
	] as const) {
		const source = 'record ' + record + '\npub fn main() -> Int => ' + expression + '\n';
		const before = compile(source);
		const result = formatSource(source);
		assert.deepEqual(result.errors, []);
		const after = compile(result.text);
		assert.equal(before.output !== undefined, accepted, expression);
		assert.equal(after.output !== undefined, accepted, expression);
		assert.equal(after.output?.code, before.output?.code, expression);
		assert.deepEqual(after.diagnostics.map(d => d.code), before.diagnostics.map(d => d.code), expression);
	}
});

test('formatter keeps numeric token kinds and exact spellings in expressions and patterns', () => {
	const source = [
		'fn values()->List<Float> => [1.0, -0.0, 1e2, 1.25e+3, 9e-900, 1e400]',
		'fn mask()->BigInt => 0xFF_FFn',
		'fn classify(x:Int)->Int => match x {',
		' 0b1_0 => 90_071_992_547_409_931',
		' 0x10..=0x20 => 7',
		' _ => 0',
		'}',
	].join('\n') + '\n';
	const result = formatSource(source);
	assert.deepEqual(result.errors, []);
	assert.match(result.text, /\[1\.0, -0\.0, 1e2, 1\.25e\+3, 9e-900, 1e400\]/u);
	assert.match(result.text, /=> 0xFF_FFn/u);
	assert.match(result.text, /0b1_0 => 90_071_992_547_409_931/u);
	assert.match(result.text, /0x10\.\.=0x20 => 7/u);
	assert.deepEqual(formatSource(result.text), { text: result.text, changed: false, errors: [] });
});

test('integer-valued floats still compile as Float after formatting', () => {
	for (const value of ['1.0', '1e2', '9e-900', '1e400']) {
		const source = 'pub fn main() -> Float => ' + value + '\n';
		const result = formatSource(source);
		assert.deepEqual(result.errors, []);
		assert.equal(result.text, source);
		const compiled = compile(result.text);
		assert.deepEqual(compiled.diagnostics, []);
	}
});

test('formatter keeps else-if chains distinct from explicit nested blocks', () => {
	const source = 'fn f(x: Int) -> Int {\nif x==1 {\nreturn 10\n} else if x==2 {\nreturn 20\n} else {\nreturn 30\n}\n}\n';
	const result = formatSource(source);
	assert.deepEqual(result.errors, []);
	assert.match(result.text, /\} else if x == 2 \{/u);
	assert.equal(formatSource(result.text).text, result.text);
	const nested = formatSource(source.replace('else if x', 'else {\nif x').replace('30\n}', '30\n}\n}'));
	assert.deepEqual(nested.errors, []);
	assert.match(nested.text, /\} else \{\n\t\tif x == 2 \{/u);
});

test('formatter preserves uppercase identifiers before a block and await at the start of an if condition', () => {
	const source = [
		'async fn ready() -> Bool => true',
		'pub async fn main() -> Int {',
		'let Active = true',
		'let Values = [1, 2]',
		'let mut count = 0',
		'if (await ready() && Active) {',
		'for item in (Values) {',
		'count = count + item',
		'}',
		'} else if (false || Active) {',
		'return 0',
		'}',
		'while (Active) {',
		'break',
		'}',
		'return match (Active) { true => count, false => 0 }',
		'}',
	].join('\n') + '\n';
	const result = formatSource(source);
	assert.deepEqual(result.errors, []);
	assert.match(result.text, /if \(await ready\(\) && Active\) \{/u);
	assert.match(result.text, /for item in \(Values\) \{/u);
	assert.match(result.text, /else if \(false \|\| Active\) \{/u);
	assert.match(result.text, /while \(Active\) \{/u);
	assert.match(result.text, /match \(Active\) \{/u);
	const before = compile(source);
	assert.deepEqual(before.diagnostics, []);
	assert.equal(compile(result.text).output?.code, before.output?.code);
	assert.equal(formatSource(result.text).text, result.text);
});

test('formatter keeps grouped await operands, view block boundaries and ordinary field access distinct', () => {
	const source = [
		'async fn check(x: Bool) {',
		'if (await ready()) {',
		'discard await (await load()?)?',
		'discard await (-x)?',
		'}',
		'if (item.Enabled) {',
		'}',
		'}',
		'fn render() => view {',
		'if (Visible) {',
		'for item in items by (Key) {',
		'"text"',
		'}',
		'}',
		'}',
	].join('\n') + '\n';
	const result = formatSource(source);
	assert.deepEqual(result.errors, []);
	assert.match(result.text, /if \(await ready\(\)\) \{/u);
	assert.match(result.text, /await \(await load\(\)\?\)\?/u);
	assert.match(result.text, /await \(-x\)\?/u);
	assert.match(result.text, /if item\.Enabled \{/u);
	assert.match(result.text, /if \(Visible\) \{/u);
	assert.match(result.text, /by \(Key\) \{/u);
	assert.deepEqual(formatSource(result.text), { text: result.text, changed: false, errors: [] });
});

test('formatter distinguishes nullary variants from bindings, including shorthand record patterns', () => {
	for (const [declaration, parameter, arm, valid] of [
		['enum State { ready, stopped }', 'State', 'ready() => 1, _ => 2', true],
		['record Box { Value: Int }', 'Box', 'Box { Value } => Value', true],
		['', 'Int', 'none() => 1, _ => 2', false],
	] as const) {
		const source = declaration + '\npub fn check(x: ' + parameter + ') -> Int => match x { ' + arm + ' }\n';
		const before = compile(source);
		const result = formatSource(source);
		assert.deepEqual(result.errors, []);
		const after = compile(result.text);
		assert.equal(before.output !== undefined, valid, arm);
		assert.deepEqual(after.diagnostics.map(d => d.code), before.diagnostics.map(d => d.code), arm);
		assert.equal(after.output?.code, before.output?.code, arm);
		assert.equal(formatSource(result.text).text, result.text);
	}
});

test('formatter retains multiline grouping when comments would split a statement', () => {
	for (const value of [
		'( // value\n42)',
		'(\n// nested\n(f(41)))',
		'(f // call\n(41))',
		'( // start\nf(41) // end\n)',
		'(( // start\nf(41)) + 1)',
	]) {
		const source = 'fn f(x: Int) -> Int => x + 1\npub fn main() -> Int {\nreturn ' + value + '\n}\n';
		const before = compile(source);
		assert.deepEqual(before.diagnostics, [], value);
		const result = formatSource(source);
		assert.deepEqual(result.errors, [], value);
		assert.equal(compile(result.text).output?.code, before.output?.code, value);
		assert.deepEqual(formatSource(result.text), { text: result.text, changed: false, errors: [] }, value);
	}
});

test('formatter preserves comments inside match targets, variants and record updates', async () => {
	const { lex } = await import('@virune/compiler/experimental');
	for (const expression of [
		'match ( // target\nx) { A( // variant\n) => 1, _ => 2 }',
		'(v // update\nwith { x, y: 2 })',
		'(v with { x // shorthand\n, y: 2 })',
		'(v with { x, y: // value\n2 })',
	]) {
		const source = 'fn f() => ' + expression + '\n';
		const result = formatSource(source);
		assert.deepEqual(result.errors, [], expression);
		assert.deepEqual(lex(result.text).comments.map(c => c.image), lex(source).comments.map(c => c.image), expression);
		assert.deepEqual(formatSource(result.text), { text: result.text, changed: false, errors: [] }, expression);
	}
});

test('formatter keeps only the comment-sensitive groups in calls, assignments and propagation', () => {
	const source = [
		'fn pair(a: Int, b: Int) -> Int => a + b',
		'fn use() -> Int {',
		'let mut x = (1)',
		'(x // target',
		') = pair(( // first',
		'1), (2),)',
		'return x',
		'}',
		'fn check() => match (pair(0, (pair(1, 2))) // tail',
		') { _ => 1 }',
		'async fn run() => await ( // result',
		'load()?)',
		'async fn second() => (await ready())?',
	].join('\n') + '\n';
	const result = formatSource(source);
	assert.deepEqual(result.errors, []);
	assert.match(result.text, /let mut x = 1\n/u);
	assert.match(result.text, /\(x \/\/ target\n\s*\) = pair\(\( \/\/ first\n\s*1\), \(2\)\)/u);
	assert.match(result.text, /pair\(0, \(pair\(1, 2\)\)\) \/\/ tail\n\s*\) \{/u);
	assert.match(result.text, /await \( \/\/ result\n\s*load\(\)\?\)/u);
	assert.match(result.text, /=> await ready\(\)\?/u);
	assert.deepEqual(formatSource(result.text), { text: result.text, changed: false, errors: [] });
});

test('formatter keeps invalid assignment targets parseable for the checker', () => {
	const result = formatSource('fn bad() {\n(1+2)=3\n}\n');
	assert.deepEqual(result.errors, []);
	assert.match(result.text, /\(1 \+ 2\) = 3/u);
	assert.deepEqual(formatSource(result.text), { text: result.text, changed: false, errors: [] });
});
