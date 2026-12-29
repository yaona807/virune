import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { IncrementalProjectBuilder } from '@virune/compiler/experimental';
import { fixture, labels } from './binding-cases.mjs';
import { partitionCalls } from './call-bindings.mjs';
import { createCallIndexer, indexCalls, queryCalls } from './call-query.mjs';
import { compare } from './measure-bindings.mjs';
import { checkFixture } from './measure-calls.mjs';

const check = text => checkFixture({ 'main.virune': text });
const id = name => 'main.virune#' + name;
const inspect = project => createCallIndexer({ bindings: true })(project);

test('field syntax or known bindings alone can hide callbacks and generic arguments', async () => {
	const report = compare(await check(fixture), labels.fixture);
	assert.equal(report.unlinked, 15);
	assert.equal(report.unresolved, 9);
	assert.equal(report.byKind.fp, 5);
	assert.equal(report.byBinding.fp, 4);
	assert.deepEqual(report.byArguments, { tp: 6, fp: 0, fn: 0, extra: [], missing: [] });
});

test('every unlinked site survives the optional partition in both directions', async () => {
	const project = await check(fixture);
	const index = inspect(project);
	const plain = indexCalls(project);
	for (const direction of ['outgoing', 'incoming']) {
		const full = queryCalls(index, id('piped'), direction);
		const raw = queryCalls(plain, id('piped'), direction);
		const { outside, unresolved } = partitionCalls(full.unknown);
		assert.deepEqual(new Set([...outside, ...unresolved]), new Set(full.unknown));
		assert.equal(outside.length, direction === 'incoming' ? 6 : 1);
		assert.deepEqual(partitionCalls(raw.unknown), { outside: [], unresolved: raw.unknown });
		assert.deepEqual(full.matches, raw.matches);
	}
	assert.equal(index.get(id('enumValue')).unknown[0].binding, 'constructor');
	assert.equal(index.get(id('idValue')).unknown[0].binding, 'constructor');
	assert.equal(index.get(id('field')).unknown[0].binding, undefined);
	assert.equal(index.get(id('external')).unknown[0].binding, undefined);
});

test('a callable supplied for a type variable stays open, including through aliases', async () => {
	for (const declarations of ['type A = B\ntype B = fn () -> Unit', 'type B = fn () -> Unit\ntype A = B']) {
		const source = declarations + '\nfn store(x: A) -> Unit {\n let v = Some(x)\n return Unit\n}\n';
		const { unknown } = inspect(await check(source)).get(id('store'));
		assert.equal(unknown.length, 1);
		assert.equal(unknown[0].binding, 'builtin');
		assert.deepEqual(partitionCalls(unknown).unresolved, unknown);
	}
	const source = 'fn store() -> Unit {\n let v = Some(fn (n: Int) => n)\n return Unit\n}\n';
	const { unknown } = inspect(await check(source)).get(id('store'));
	assert.equal(unknown[0].callback, 'callable');
});

test('no inference from a nested builtin or an indirectly invoked builtin', async () => {
	const source = `fn stored(xs: List<Int>) -> Int {
	let f = List.length
	return f(xs)
}
fn delayed(x: Int) -> Int {
	let f = fn (n: Int) => String.length("abc") + n
	return f(x)
}
`;
	const index = inspect(await check(source));
	const gaps = [...index.values()].flatMap(row => row.unknown);
	assert.deepEqual(gaps.map(g => g.reason), ['variable', 'nested-lambda', 'variable']);
	assert.deepEqual(partitionCalls(gaps).unresolved, gaps);
});

test('missing checked argument evidence forces abstention', async () => {
	const project = await check('fn size(s: String) -> Int => String.length(s)\n');
	const { ast } = project.modules[0];
	delete ast.declarations[0].body.arguments[0].inferredTypeId;
	const { unknown } = inspect(project).get(id('size'));
	assert.equal(unknown[0].callback, 'unknown');
	assert.deepEqual(partitionCalls(unknown).unresolved, unknown);
});

test('cached classifications survive consumer mutation and track changed arguments', async () => {
	const builder = new IncrementalProjectBuilder();
	const index = createCallIndexer({ bindings: true });
	const root = resolve('binding-session');
	for (const arg of ['1', '1', 'fn (x: Int) => x', '1']) {
		const text = 'fn store() -> Unit {\n let v = Some(' + arg + ')\n return Unit\n}\n';
		const built = await builder.build(root, { write: false, host: { readFile: async path => {
			if (path === resolve(root, 'virune.json')) return '{"sourceDir":".","entry":"main.virune"}';
			assert.equal(path, resolve(root, 'main.virune'));
			return text;
		} } });
		const graph = index(built);
		assert.deepEqual(graph, inspect(await check(text)));
		const site = graph.get(id('store')).unknown[0];
		assert.equal(site.callback, arg === '1' ? 'no-direct-callback' : 'callable');
		site.callback = 'corrupted';
		site.binding = 'corrupted';
	}
});
