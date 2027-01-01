import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSource } from '../src/compiler.js';

async function execute(t: TestContext, text: string) {
	const result = compileSource({ id: 1, path: 'src/main.virune', text }, { platform: 'node', sourceMap: false });
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.output);
	assert.doesNotMatch(result.output.code, /<\/script>/iu);
	const temp = join(dirname(fileURLToPath(import.meta.url)), '../../../../.test-tmp');
	await mkdir(temp, { recursive: true });
	const root = await mkdtemp(join(temp, 'record-keys-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const entry = join(root, 'main.mjs');
	await writeFile(entry, result.output.code);
	return import(pathToFileURL(entry).href);
}

const declaration = 'pub record Entry derives Json { class: Int, __proto__: Int, constructor: Int }\n';
const literal = 'Entry { class: 20, __proto__: 21, constructor: 1 }';

test('record keys are data properties and retain source spelling through reads, updates and patterns', async t => {
	const api = await execute(t, declaration + [
		'pub fn make() -> Entry => ' + literal,
		'pub fn read(item: Entry) -> Int => item.class + item.__proto__ + item.constructor',
		'pub fn unpack(item: Entry) -> Int => match item { Entry { class: a, __proto__: b, constructor: c } => a + b + c }',
		'pub fn change(item: Entry) -> Entry => item with { class: 19, __proto__: 22 }',
		'',
	].join('\n'));
	const item = api.make();
	assert.equal(Object.getPrototypeOf(item), null);
	assert.deepEqual(Object.keys(item), ['class', '__proto__', 'constructor']);
	assert.equal(typeof item.$type, 'string');
	assert.equal(item.class, 20);
	assert.equal(item.__proto__, 21);
	assert.equal(api.read(item), 42);
	assert.equal(api.unpack(item), 42);
	const changed = api.change(item);
	assert.equal(changed.class, 19);
	assert.equal(changed.__proto__, 22);
	assert.equal(api.unpack(changed), 42);
	assert.equal(item.__proto__, 21);
});

test('record keys stay separate from binding names and preserve nested values', async t => {
	const api = await execute(t, [
		'pub record Cell<T> { class: T }',
		'pub record Wrapper { __proto__: Cell<Int> }',
		'pub fn wrap(class: Int) -> Wrapper => Wrapper { __proto__: Cell<Int> { class: class } }',
		'pub fn read(item: Wrapper) -> Int => item.__proto__.class',
		'',
	].join('\n'));
	const item = api.wrap(42);
	assert.equal(Object.getPrototypeOf(item), null);
	assert.deepEqual(Object.keys(item), ['__proto__']);
	assert.equal(Object.getPrototypeOf(item.__proto__), null);
	assert.deepEqual(Object.keys(item.__proto__), ['class']);
	assert.equal(api.read(item), 42);
});

test('record creation and JSON descriptors agree on data property names', async t => {
	const api = await execute(t, declaration + [
		'pub fn write() -> Result<String, List<JsonError>> => Json.encode(' + literal + ')',
		'pub fn read(value: Unknown) -> Result<Entry, List<JsonError>> => Json.decode<Entry>(value)',
		'pub fn sum(item: Entry) -> Int => item.class + item.__proto__ + item.constructor',
		'',
	].join('\n'));
	const encoded = api.write();
	assert.equal(encoded.$tag, 'Ok');
	const raw = JSON.parse(encoded.$values[0]);
	assert.deepEqual(raw, { class: 20, ['__proto__']: 21, constructor: 1 });
	const decoded = api.read(raw);
	assert.equal(decoded.$tag, 'Ok');
	assert.equal(api.sum(decoded.$values[0]), 42);
});

test('parallel entry names remain data properties in both result modes', async t => {
	const api = await execute(t, [
		'async fn value(x: Int) -> Int => x',
		'async fn answer(x: Int) -> Result<Int, String> => Ok(x)',
		'pub async fn run() -> Int {',
		' let row = await parallel { __proto__: value(20), class: value(22) }',
		' return row.__proto__ + row.class',
		'}',
		'pub async fn attempt() -> Result<Int, String> {',
		' let row = (await parallel try { class: answer(20), __proto__: answer(22) })?',
		' return Ok(row.__proto__ + row.class)',
		'}',
		'',
	].join('\n'));
	assert.equal(await api.run(), 42);
	const result = await api.attempt();
	assert.equal(result.$tag, 'Ok');
	assert.deepEqual(result.$values, [42]);
});

test('parallel entries preserve script-sensitive match values inside child tasks', async t => {
	const value = '</script>"\\item';
	const api = await execute(t, [
		'async fn task(x: Int) -> Int => x',
		'pub async fn run(key: String) -> Int {',
		' let row = await parallel { __proto__: task(match key { ' + JSON.stringify(value) + ' => 42, _ => 0 }) }',
		' return row.__proto__',
		'}',
		'',
	].join('\n'));
	assert.equal(await api.run(value), 42);
	assert.equal(await api.run('other'), 0);
});
