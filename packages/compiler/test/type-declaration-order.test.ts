import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../src/compiler.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';

const compile = (text: string) => compileSource({ id: 1, path: 'src/main.virune', text }, { sourceMap: false });

function compileWithProvider(main: string, api: string) {
	return compileWithLegacyKernel({
		contractVersion: '1', languageVersion: '1.0', platform: 'node', entryPath: 'src/main.virune',
		emit: { target: 'es2022', sourceMap: false, sourcesContent: false },
		interopManifest: { version: '1', modules: [] },
		sources: [
			{ path: 'src/main.virune', text: main },
			{ path: 'src/api.virune', text: api },
		],
	});
}

test('transparent alias chains resolve before checking their uses in either declaration order', () => {
	for (const [type, body] of [
		['Int', 'x + 1'],
		['List<Int>', 'List.length(x)'],
		['Int?', 'match x { Some(n) => n, None => 0 }'],
		['Result<Int, String>', 'match x { Ok(n) => n, Err(_) => 0 }'],
		['(Int, Bool)', 'match x { (n, _) => n }'],
		['fn(Int) -> Int', 'x(42)'],
	]) {
		const aliases = ['type First = Second', 'type Second = Last', 'type Last = ' + type];
		const bodyText = '\nfn read(x: First) -> Int => ' + body + '\n';
		const forward = compile(aliases.join('\n') + bodyText);
		const reverse = compile(aliases.reverse().join('\n') + bodyText);
		assert.deepEqual(forward.diagnostics, [], type);
		assert.deepEqual(reverse.diagnostics, [], type);
		// Erased type comments reflect source order. Compare the executable function.
		assert.ok(forward.output && reverse.output);
		const read = (code: string) => code.slice(code.indexOf('function read('));
		assert.match(read(forward.output.code), /^function read\(/);
		assert.equal(read(forward.output.code), read(reverse.output.code));
	}
});

test('record fields retain applied generic members, parameter scope and nominal identity', () => {
	const declarations = [
		'record Row { item: Entry, direct: Box<Int>, count: Count }',
		'type Entry = Alias',
		'type Alias = Box<Int>',
		'type Count = Int',
		'type T = String',
		'record Box<T> { value: T }',
		'record Twin<T> { value: T }',
	];
	for (const order of [declarations, [...declarations].reverse()]) {
		const text = order.join('\n') + '\n';
		const valid = compile(text + 'fn sum(r: Row) -> Int => r.item.value + r.direct.value + r.count\n');
		assert.deepEqual(valid.diagnostics, []);
		assert.ok(valid.output);
		for (const wrong of ['Twin<Int>', 'Box<String>']) {
			const invalid = compile(text + 'fn bad(r: Row) -> ' + wrong + ' => r.item\n');
			assert.deepEqual(invalid.diagnostics.map(d => d.code), ['L2043']);
			assert.equal(invalid.output, undefined);
		}
	}
});

test('alias dependencies include callback parameters, results and nested arguments', () => {
	const declarations = [
		'type Mapper = fn(Values) -> Count',
		'type Values = List<Count>',
		'type Count = Int',
		'fn use(f: Mapper) -> Int => f([1, 2]) + 1',
	].join('\n') + '\n';
	assert.deepEqual(compile(declarations).diagnostics, []);
	const invalid = compile(declarations.replace('1, 2', 'true, false'));
	assert.ok(invalid.diagnostics.some(d => d.code === 'L2043'));
	assert.equal(invalid.output, undefined);
});

test('renamed imports use the declaring module for forward aliases and applied record fields', async () => {
	const result = await compileWithProvider(
		'import type { Row as Data } from "./api.virune"\ntype Count = String\nfn read(x: Data) -> Int => x.box.value + x.count\n',
		'pub record Row { box: Box<Count>, count: Count }\npub type Count = NumberValue\npub type NumberValue = Int\npub record Box<T> { value: T }\n',
	);
	assert.deepEqual(result.diagnostics, []);
	assert.equal(result.accepted, true);
});

test('enum payloads in a forward alias chain preserve their type arguments', () => {
	const types = 'type Data = Entry\ntype Entry = Maybe<Int>\nenum Maybe<T> { Value(T), No }\n';
	const read = 'fn get(x: Data) -> Int => match x { Value(n) => n, No => 0 }\n';
	assert.deepEqual(compile(types + read).diagnostics, []);
	const invalid = compile(types.replace('Maybe<Int>', 'Maybe<Bool>') + read);
	assert.deepEqual(invalid.diagnostics.map(d => d.code), ['L2042']);
	assert.equal(invalid.output, undefined);
});

test('cyclic and unresolved aliases do not prove an unrelated type', () => {
	for (const [target, code] of [['One', 'L2043'], ['List<One>', 'L2043'], ['Missing', 'L2040']]) {
		const result = compile('type One = Two\ntype Two = ' + target + '\nfn read(x: One) -> Bool => x\n');
		assert.deepEqual(result.diagnostics.map(d => d.code), [code]);
		assert.equal(result.output, undefined);
	}
});

test('a recursive nominal type can refer to itself through a transparent alias', () => {
	const result = compile('record Node { next: Link }\ntype Link = Node?\nfn hasNext(node: Node) -> Bool => match node.next { Some(_) => true, None => false }\n');
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.output);
});

test('specializing a generic preserves a closed recursive nominal member', () => {
	const declarations = [
		'record Node { next: Node? }',
		'record Row { box: Box<Int> }',
		'record Box<T> { root: Node, item: T }',
	];
	for (const order of [declarations, [...declarations].reverse()]) {
		const text = order.join('\n') + '\n';
		const valid = compile(text + 'fn read(x: Row) -> Int => match x.box.root.next { Some(_) => x.box.item, None => 0 }\n');
		assert.deepEqual(valid.diagnostics, []);
		assert.ok(valid.output);
		const invalid = compile(text + 'fn read(x: Row) -> Bool => x.box.item\n');
		assert.deepEqual(invalid.diagnostics.map(d => d.code), ['L2043']);
		assert.equal(invalid.output, undefined);
	}
});

test('resolving a long imported forward chain does not recurse once per alias', async () => {
	const depth = 12_288;
	const declarations = Array.from({ length: depth }, (_, i) => 'pub type T' + i + ' = ' + (i === depth - 1 ? 'Int' : 'T' + (i + 1)));
	const result = await compileWithProvider(
		'import type { T0 } from "./api.virune"\nfn read(x: T0) -> Int => x + 1\n',
		declarations.join('\n') + '\n',
	);
	assert.deepEqual(result.diagnostics, []);
	assert.equal(result.accepted, true);
});

test('an alias target that resolves in module scope cannot capture a consumer declaration', async () => {
	const use = 'import type { Wrapped } from "./api.virune"\ntype T = String\nfn read(x: Wrapped<Bool>) -> String => x\n';
	const alias = 'pub type Wrapped<T> = T\n';
	const owner = 'pub type T = Int\n';
	for (const provider of [owner + alias, alias + owner]) {
		const invalid = await compileWithProvider(use, provider);
		assert.equal(invalid.accepted, false);
		assert.deepEqual(invalid.diagnostics.map(d => d.code), ['L2043']);
		assert.equal(invalid.emittedModules.some(module => module.sourcePath === 'src/main.virune'), false);
		const valid = await compileWithProvider(use.replace('-> String', '-> Int'), provider);
		assert.deepEqual(valid.diagnostics, []);
		assert.equal(valid.accepted, true);
	}
	const missing = await compileWithProvider(use, alias);
	assert.ok(missing.diagnostics.some(d => d.code === 'L2040'));
	assert.ok(missing.diagnostics.some(d => d.code === 'L4011'));
	assert.equal(missing.accepted, false);
	assert.equal(missing.emittedModules.some(module => module.sourcePath === 'src/api.virune'), false);
});


test('recursive generic records finalize their external dependencies before their members', () => {
	const types = [
		'record Early { v: Forward<Int> }',
		'record Box<T> { value: T }',
		'record Rec<T> { next: Rec<T>?, box: Box<T> }',
		'record Forward<T> { value: T }',
	];
	for (const declarations of [types, [...types].reverse(), [types[2]!, types[0]!, types[3]!, types[1]!]]) {
		const source = declarations.join('\n') + '\n';
		const valid = compile(source + 'fn get(r: Rec<Int>) -> Int => r.box.value\n');
		assert.deepEqual(valid.diagnostics, [], source);
		assert.ok(valid.output);
		const invalid = compile(source + 'fn get(r: Rec<Int>) -> Bool => r.box.value\n');
		assert.deepEqual(invalid.diagnostics.map(d => d.code), ['L2043'], source);
		assert.equal(invalid.output, undefined);
	}
});
