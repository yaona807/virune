import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSource } from '../src/compiler.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';
import { lex } from '../src/syntax/tokens.js';
import { parse } from '../src/syntax/parser.js';
import { buildAst } from '../src/syntax/cst-to-ast.js';
import { checkModule } from '../src/checker/checker.js';
import { TypeArena } from '../src/types/types.js';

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

function checkDeclarations(text: string, maxAllocations: number) {
	const tokens = lex(text);
	assert.deepEqual(tokens.errors, []);
	const parsed = parse(tokens.tokens);
	assert.deepEqual(parsed.errors, []);
	const ast = buildAst(1, parsed.cst);
	let allocations = 0;
	const add = TypeArena.prototype.add;
	TypeArena.prototype.add = function (type) {
		assert.ok(++allocations <= maxAllocations, 'type application expanded the member graph');
		return add.call(this, type);
	};
	try { return checkModule(ast).diagnostics.items; }
	finally { TypeArena.prototype.add = add; }
}

test('deep structural alias declarations are checked without recursive traversal', () => {
	const length = 12_288;
	const text = Array.from({ length }, (_, i) => `type T${i} = ${i + 1 === length ? 'Int' : `List<T${i + 1}>`}`).join('\n') + '\n';
	assert.deepEqual(checkDeclarations(text + 'pub fn read(x: T0) -> Int => 42\n', length * 5), []);
});

test('forward generic declarations do not expand the transitive member graph', () => {
	const length = 4_096;
	for (const parameter of [(i: number) => 'T', (i: number) => `T${i}`]) {
		const text = Array.from({ length }, (_, i) => `record R${i}<${parameter(i)}> { value: ${i + 1 === length ? parameter(i) : `R${i + 1}<${parameter(i)}>`} }`).join('\n') + '\n';
		assert.deepEqual(checkDeclarations(text, length * 8), []);
	}
});

test('lazy generic members retain substitutions and reject open callbacks', () => {
	const types = 'record A<T> { child: B<T> }\nrecord B<U> { value: C<U> }\nrecord C<V> { item: V }\n';
	const valid = compile(types + 'fn read(x: A<Int>) -> Int => x.child.value.item\n');
	assert.deepEqual(valid.diagnostics, []);
	assert.ok(valid.output);
	const wrong = compile(types + 'fn read(x: A<Int>) -> Bool => x.child.value.item\n');
	assert.deepEqual(wrong.diagnostics.map(item => item.code), ['L2043']);
	assert.equal(wrong.output, undefined);
	const open = compile(types + 'record Bad { item: A<fn() -> Unit uses *> }\n');
	assert.ok(open.diagnostics.some(item => item.code === 'L2113'));
	assert.equal(open.output, undefined);
	const recursive = compile('record R<T> { next: R<List<T>>? }\nfn read(x: R<Int>) -> Bool => match x.next { Some(_) => true, None => false }\n');
	assert.deepEqual(recursive.diagnostics, []);
	assert.ok(recursive.output);
});


test('lazy specialization does not widen recursive FFI or Json descriptors', () => {
	for (const [text, code] of [
		['record R<T> { next: R<List<T>>? }\n@jsExport\npub fn read(x: R<Int>) -> Int => 42\n', 'L4213'],
		['record R<T> derives Json { next: R<List<T>>? }\npub fn read(x: Unknown) -> Result<R<Int>, List<JsonError>> => Json.decode<R<Int>>(x)\n', 'L2062'],
		['record R<T> derives Json { next: R<T>? }\npub fn read(x: Unknown) -> Result<R<Int>, List<JsonError>> => Json.decode<R<Int>>(x)\n', 'L2062'],
	]) {
		const result = compile(text!);
		assert.ok(result.diagnostics.some(item => item.code === code), text);
		assert.equal(result.output, undefined);
	}
	const finite = compile('record Box<T> { value: T }\n@jsExport\npub fn read(x: Box<Box<Int>>) -> Int => x.value.value\n');
	assert.deepEqual(finite.diagnostics, []);
	assert.ok(finite.output);
});


test('Safe FFI descriptor depth matches the existing runtime envelope limit', () => {
	for (const length of [64, 65, 4096]) {
		const text = Array.from({ length }, (_, i) => `record R${i}<T> { value: ${i + 1 === length ? 'T' : `R${i + 1}<T>`} }`).join('\n') + '\n@jsExport\npub fn read(x: R0<Int>) -> Int => 42\n';
		const result = compile(text);
		if (length === 64) {
			assert.deepEqual(result.diagnostics, []);
			assert.ok(result.output);
		} else {
			assert.deepEqual(result.diagnostics.map(item => item.code), ['L4213']);
			assert.match(result.diagnostics[0]!.message, /Safe FFI descriptor depth exceeds 64/);
			assert.equal(result.output, undefined);
		}
	}
});


test('deep forward generic Json descriptors compile and execute in either direction', async () => {
	const length = 1_024;
	const declarations = Array.from({ length }, (_, i) => `record R${i}<T${i}> derives Json { value: ${i + 1 === length ? 'Int' : `R${i + 1}<T${i}>`} }`);
	const result = compile(declarations.join('\n') + '\npub fn read(x: Unknown) -> Result<R0<Int>, List<JsonError>> => Json.decode<R0<Int>>(x)\npub fn write(x: R0<Int>) -> Result<String, List<JsonError>> => Json.encode(x)\n');
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.output);
	const temporaryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.test-tmp');
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'deep-json-'));
	try {
		const path = join(root, 'deep.mjs');
		await writeFile(path, result.output.code);
		const api = await import(pathToFileURL(path).href);
		let raw: unknown = 42;
		let invalid: unknown = 'bad';
		for (let i = 0; i < length; i++) { raw = { value: raw }; invalid = { value: invalid }; }
		const decoded = api.read(raw);
		assert.equal(decoded.$tag, 'Ok');
		let value = decoded.$values[0];
		for (let i = 0; i < length; i++) {
			assert.equal(value.$type, `<module>#R${i}`);
			assert.equal(Object.getOwnPropertyDescriptor(value, '$type')?.enumerable, false);
			value = value.value;
		}
		assert.equal(value, 42);
		assert.deepEqual(api.write(decoded.$values[0]), { $tag: 'Ok', $values: [JSON.stringify(raw)] });
		const error = api.read(invalid);
		assert.equal(error.$tag, 'Err');
		assert.equal(error.$values[0][0].path, '$' + '.value'.repeat(length));
		assert.equal(error.$values[0][0].expected, 'Int');
	} finally { await rm(root, { recursive: true, force: true }); }
});

test('deep structural Json targets report unsupported leaves without overflowing', () => {
	const length = 12_288;
	const definitions = (leaf: string) => Array.from({ length }, (_, i) => `type T${i} = ${i + 1 === length ? leaf : `List<T${i + 1}>`}`).join('\n');
	const read = '\npub fn read(x: Unknown) -> Result<T0, List<JsonError>> => Json.decode<T0>(x)\n';
	const valid = compile(definitions('Int') + read);
	assert.deepEqual(valid.diagnostics, []);
	assert.ok(valid.output);
	const invalid = compile(definitions('BigInt') + read);
	assert.deepEqual(invalid.diagnostics.map(item => item.code), ['L2048']);
	assert.equal(invalid.output, undefined);
	assert.match(invalid.diagnostics[0]!.message, /BigInt>+ does not support Json$/);
});


test('shared acyclic Json descriptor graphs do not expand their emitted size exponentially', async () => {
	const length = 16;
	const declarations = Array.from({ length }, (_, i) => {
		const member = i + 1 === length ? 'Int' : `R${i + 1}<T${i}>`;
		return `record R${i}<T${i}> derives Json { a: ${member}, b: ${member} }`;
	});
	const result = compile(declarations.join('\n') + '\npub fn read(x: Unknown) -> Result<R0<Int>, List<JsonError>> => Json.decode<R0<Int>>(x)\n');
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.output);
	assert.ok(result.output.code.length < 100_000, 'shared descriptor graph expanded into an exponential literal');
	const temporaryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.test-tmp');
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'shared-json-'));
	try {
		const path = join(root, 'shared.mjs');
		await writeFile(path, result.output.code);
		const api = await import(pathToFileURL(path).href);
		// Reusing descriptor metadata must not share the decoded records.
		let raw: unknown = 42;
		for (let i = 0; i < length; i++) raw = { a: raw, b: raw };
		const decoded = api.read(raw);
		assert.equal(decoded.$tag, 'Ok');
		let value = decoded.$values[0];
		for (let i = 0; i < length - 1; i++) {
			assert.notEqual(value.a, value.b);
			assert.equal(value.$type, `<module>#R${i}`);
			value = value.a;
		}
		assert.equal(value.a, 42);
		assert.equal(value.b, 42);
	} finally { await rm(root, { recursive: true, force: true }); }
});

test('flat Json descriptor lowering does not share default objects between fields', async () => {
	const length = 80;
	const declarations = Array.from({ length }, (_, i) => `record D${i}<T${i}> derives Json { value: ${i + 1 === length ? 'Both' : `D${i + 1}<T${i}>`} }`);
	const result = compile(declarations.join('\n') + '\nrecord WithDefault derives Json {\n@jsonDefault([1])\nitems: List<Int>\n}\nrecord Both derives Json { left: WithDefault, right: WithDefault }\npub fn read(x: Unknown) -> Result<D0<Int>, List<JsonError>> => Json.decode<D0<Int>>(x)\n');
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.output);
	const temporaryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.test-tmp');
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'default-json-'));
	try {
		const path = join(root, 'default.mjs');
		await writeFile(path, result.output.code);
		const api = await import(pathToFileURL(path).href);
		let raw: unknown = { left: {}, right: {} };
		for (let i = 0; i < length; i++) raw = { value: raw };
		const decoded = api.read(raw);
		assert.equal(decoded.$tag, 'Ok');
		let value = decoded.$values[0];
		for (let i = 0; i < length; i++) value = value.value;
		assert.deepEqual(value.left.items, [1]);
		assert.deepEqual(value.right.items, [1]);
		assert.notEqual(value.left.items, value.right.items);
	} finally { await rm(root, { recursive: true, force: true }); }
});
