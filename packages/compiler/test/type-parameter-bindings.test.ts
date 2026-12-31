import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../src/compiler.js';

const compile = (text: string) => compileSource({ id: 1, path: 'src/main.virune', text });

test('type parameter bindings reject every repeated name in one declaration', () => {
	for (const declaration of [
		'record Box<Item, Other, Item, Other, Item> { value: Item }',
		'enum Box<Item, Other, Item, Other, Item> { Value(Item) }',
		'type Box<Item, Other, Item, Other, Item> = Int',
		'fn id<Item, Other, Item, Other, Item>(value: Item) -> Item => value',
	]) {
		const text = '// 🌱\r\npub ' + declaration + '\r\n';
		const result = compile(text);
		const repeated = [...text.matchAll(/\b(Item|Other)\b/gu)].slice(2, 5);
		assert.deepEqual(result.diagnostics.map(({ code, message, span }) =>
			[code, message, span.start.offset, span.end.offset]), repeated.map(({ index, 0: name }) =>
			['L1003', 'Duplicate type parameter ' + name, index, index + name.length - 1]), declaration);
		assert.equal(result.output, undefined);
	}
});

test('type parameter bindings cannot silently overwrite an explicit substitution', () => {
	for (const text of [
		'fn id<T, T>(x: T) -> T => x\npub fn main() -> String => id<Int, String>("wrong")\n',
		'record Box<T, T> { x: T }\npub fn main() -> String => Box<Int, String> { x: "wrong" }.x\n',
	]) {
		const result = compile(text);
		assert.ok(result.diagnostics.some(issue => issue.code === 'L1003' && issue.message === 'Duplicate type parameter T'));
		assert.equal(result.output, undefined);
	}
});

test('type parameter bindings are local, case sensitive and independent of value names', () => {
	const result = compile([
		'record Item { count: Int }',
		'record Box<Item, item> { value: Item, other: item }',
		'enum Choice<Item> { Value(Item) }',
		'fn id<Item>(item: Item) -> Item => item',
		'pub fn main() -> Int => id(Box<Int, Bool> { value: 42, other: true }.value)',
		'',
	].join('\n'));
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.output);
});
