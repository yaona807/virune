import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSource } from '../src/compiler.js';
import { lowerToHir } from '../src/hir/lower.js';

const compile = (text: string) => compileSource({ id: 1, path: 'src/main.virune', text: text + '\n' }, { sourceMap: false });

test('a non-callable pipeline target reports errors in the callee and both argument lists', () => {
	const result = compile('fn bad() -> Int => missingLeft |> 3(missingRight)');
	assert.deepEqual(result.diagnostics.map(d => d.code).sort(), ['L1010', 'L1010', 'L2012']);
	assert.equal(result.output, undefined);
	const literal = compile('fn bad() -> Int => 42 |> 3()');
	assert.deepEqual(literal.diagnostics.map(d => d.code), ['L2012']);
	assert.equal(literal.output, undefined);
});

test('pipeline-specific arity diagnostics still identify the target', () => {
	for (const [target, code] of [['sum', 'L2019'], ['sum()', 'L2018'], ['sum(1, 2)', 'L2018']]) {
		const text = 'fn sum(a: Int, b: Int) -> Int => a + b\nfn read() -> Int => 42 |> ' + target;
		const result = compile(text);
		assert.deepEqual(result.diagnostics.map(d => d.code), [code]);
		assert.equal(result.diagnostics[0]?.span.start.offset, text.lastIndexOf('sum'));
		assert.equal(result.output, undefined);
	}
});

test('bare and explicit pipeline targets infer generic arguments and contextual inputs', () => {
	const program = [
		'fn identity<T>(x: T) -> T => x',
		'fn size(x: List<Int>) -> Int => List.length(x)',
		'fn a() -> Int => 42 |> identity',
		'fn b() -> Int => [1, 2] |> List.length',
		'fn c() -> Int => [] |> size()',
		'fn d() -> Int => [] |> size',
		'fn e() -> Int => 42 |> identity<Int>()',
	];
	const result = compile(program.join('\n'));
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.output);
	const mismatch = compile(program[0] + '\nfn bad() -> String => 42 |> identity<String>()');
	assert.deepEqual(mismatch.diagnostics.map(d => d.code), ['L2043']);
	assert.equal(mismatch.output, undefined);
});

test('generic call arguments infer before applying substitutions in both forms', () => {
	for (const [prefix, direct, piped] of [
		['fn f(x: List<Int>?) -> List<Int>', 'Option.unwrapOr(x, [])', 'x |> Option.unwrapOr([])'],
		['fn f(x: Result<Int?, String>) -> Int?', 'Result.unwrapOr(x, None)', 'x |> Result.unwrapOr(None)'],
		['fn f() -> Validation<List<Int>, String>', 'Validation.collect<Int, String>([])', '[] |> Validation.collect<Int, String>()'],
		['fn f() -> Validation<Int?, String>', 'Validation.valid<Int?, String>(None)', 'None |> Validation.valid<Int?, String>()'],
		['fn f() -> Int', 'Set.size(Set.add(Set.empty<Int?>(), None))', 'Set.empty<Int?>() |> Set.add(None) |> Set.size'],
		['fn keep<T>(x: T) -> T => x\nfn f() -> Result<Int, String>', 'keep<Result<Int, String>>(Ok(42))', 'Ok(42) |> keep<Result<Int, String>>()'],
	]) {
		const ordinary = compile(prefix + ' => ' + direct);
		const pipeline = compile(prefix + ' => ' + piped);
		assert.ok(ordinary.diagnostics.some(d => d.code === 'L2043'), direct);
		assert.deepEqual(pipeline.diagnostics.map(d => d.code), ordinary.diagnostics.map(d => d.code), piped);
		assert.equal(ordinary.output, undefined, direct);
		assert.equal(pipeline.output, undefined, piped);
	}
	const valid = compile('fn keep<T>(x: T) -> T => x\nfn f() -> Result<Int, String> {\n let value: Result<Int, String> = Ok(42)\n return value |> keep<Result<Int, String>>()\n}');
	assert.deepEqual(valid.diagnostics, []);
	assert.ok(valid.output);
});

test('pipelines enforce the same builtin requirements as ordinary calls', () => {
	for (const [input, target, type, code] of [
		['Item { n: 42 }', 'Debug.format', 'String', 'L2063'],
		['Item { n: 42 }', 'Json.encode', 'Result<String, List<JsonError>>', 'L2048'],
		['[Item { n: 42 }]', 'Set.from', 'Set<Item>', 'L2110'],
		['[Item { n: 42 }]', 'List.unique', 'List<Item>', 'L2111'],
	]) {
		const head = 'record Item { n: Int }\nfn bad() -> ' + type + ' => ';
		for (const expr of [target + '(' + input + ')', input + ' |> ' + target, input + ' |> ' + target + '()']) {
			const result = compile(head + expr);
			assert.deepEqual(result.diagnostics.map(d => d.code), [code], expr);
			assert.equal(result.output, undefined);
		}
	}
});

test('a callback piped into a bare function propagates its effects exactly once', () => {
	const prefix = 'fn apply(action: fn() -> Unit uses *) -> Unit uses * {\n action()\n}\n'
		+ 'fn log() -> Unit uses Console => Console.print("hello")\n';
	for (const expression of ['apply(log)', 'log |> apply', 'log |> apply()']) {
		const bad = compile(prefix + 'fn run() -> Unit => ' + expression);
		assert.deepEqual(bad.diagnostics.map(d => d.code), ['L2076'], expression);
		assert.equal(bad.output, undefined);
		const good = compile(prefix + 'fn run() -> Unit uses Console => ' + expression);
		assert.deepEqual(good.diagnostics, []);
		assert.ok(good.output);
	}
});

test('lowering preserves the pipeline result type, identity and actual target before nesting', async t => {
	const result = compile([
		'pub record Item derives Json { n: Int }',
		'fn plus(y: Int) -> fn(Int) -> Int => fn(x: Int) => x + y',
		'pub fn read(raw: Unknown) -> Result<Item, List<JsonError>> => raw |> Json.decode<Item>()',
		'pub fn infer(raw: Unknown) -> Result<Item, List<JsonError>> => raw |> Json.decode()',
		'pub fn nested() -> Int => 40 |> (2 |> plus())',
		'pub fn order() -> Int {',
		' let mut code = 0',
		' let trace = fn(x: Int) -> Int {',
		'  code = code * 10 + x',
		'  return x',
		' }',
		' let make = fn(key: Int) => fn(a: Int, b: Int) => a + b',
		' let result = trace(2) |> make(trace(1))(trace(3))',
		' return code * 10 + result',
		'}',
	].join('\n'));
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.output && result.ast && result.semantic);
	const hir = lowerToHir(result.ast, result.semantic);
	for (const declaration of result.ast.declarations) {
		if (declaration.kind !== 'FunctionDeclaration' || declaration.body.kind !== 'PipelineExpression') continue;
		const pipeline = declaration.body;
		assert.notEqual(pipeline.inferredTypeId, undefined);
		assert.equal(hir.nodeTypes.get(pipeline.id), pipeline.inferredTypeId);
	}
	const temp = join(dirname(fileURLToPath(import.meta.url)), '../../../../.test-tmp');
	await mkdir(temp, { recursive: true });
	const root = await mkdtemp(join(temp, 'pipeline-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const entry = join(root, 'main.mjs');
	await writeFile(entry, result.output.code);
	const api = await import(pathToFileURL(entry).href);
	assert.equal(api.nested(), 42);
	// Evaluate callee, input and explicit argument once, then return 2 + 3.
	assert.equal(api.order(), 1235);
	for (const decode of [api.read, api.infer]) {
		assert.equal(decode({ n: 'wrong' }).$tag, 'Err');
		const good = decode({ n: 42 });
		assert.equal(good.$tag, 'Ok');
		assert.equal(good.$values[0].n, 42);
	}
});
