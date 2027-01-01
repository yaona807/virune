import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { checkFixture } from './measure-calls.mjs';
import { checkLocalProject } from './call-query.mjs';
import { example, kernel, small } from './json-record-cases.mjs';
import { jsonRecords } from './json-records.mjs';
import { emittedConversions } from './json-emission.mjs';
import { measure, sample } from './measure-json-records.mjs';

const project = source => checkFixture({ 'main.virune': source });

function observations(p, labels) {
	const sites = jsonRecords(p);
	const byId = (fn, op, ids) => [fn, op, [...ids].sort()];
	const expected = labels.map(([fn, op, ids]) => byId(fn, op, ids.map(id => 'project:' + id)));
	assert.deepEqual(sites.map(s => byId(s.fn, s.operation, s.records.map(r => r.definition))), expected);
	assert.deepEqual(emittedConversions(p).map(s => byId(s.fn, s.operation, s.records)), expected);
	for (const site of sites) {
		assert.deepEqual(site.unknown, []);
		const source = p.modules.find(m => m.source.path === resolve(p.root, site.path)).source;
		assert.equal(source.text.slice(site.start, site.end), 'Json.' + site.operation);
	}
	return sites;
}

test('query distinguishes inferred targets, re-exported aliases and same-named records', async () => {
	const p = await checkFixture(example);
	const sites = observations(p, small);
	const stored = sites[0].records.find(r => r.definition === 'project:model.virune#Entry');
	assert.deepEqual(stored.via, [
		{ owner: 'project:main.virune#Row', field: 'data' },
		{ owner: 'project:main.virune#Batch', field: 'updates' },
		{ owner: 'project:main.virune#Change', variant: 'Created', slot: 0 },
	]);
	const fresh = await checkFixture(example, resolve('other-root'));
	assert.deepEqual(jsonRecords(fresh), sites);
	stored.via.length = 0;
	assert.deepEqual(jsonRecords(fresh), jsonRecords(p));
});

test('a shared child has a shortest path and does not imply recursion', async () => {
	const p = await project(`record Item derives Json { x: Int }
record Inner derives Json { item: Item }
record Pair derives Json { first: Inner, second: Map<String, Item?> }
fn pack(p: Pair) -> Result<String, List<JsonError>> => Json.encode(p)
`);
	const [site] = observations(p, [['pack', 'encode', ['Pair', 'Inner', 'Item'].map(n => 'main.virune#' + n)]]);
	assert.deepEqual(site.records.find(r => r.definition.endsWith('#Item')).via,
		[{ owner: 'project:main.virune#Pair', field: 'second' }]);
});

test('recursion and Unknown withhold even the known part of a repeated group from scoring', async () => {
	const p = await project(`record Chain derives Json { child: Chain? }
record Item derives Json { x: Int }
fn cycle(v: Chain) -> Result<String, List<JsonError>> => Json.encode(v)
fn opaque(v: Unknown, w: Item) -> Result<String, List<JsonError>> {
	let first = Json.encode<Unknown>(v)?
	return Json.encode(w)
}
fn write(v: Item) -> Result<String, List<JsonError>> => v |> Json.encode<Item>()
`);
	const sites = jsonRecords(p);
	assert.deepEqual(sites.map(s => s.unknown), [['recursive-shape'], ['opaque-value'], [], []]);
	assert.deepEqual(sites.map(s => s.records.map(r => r.definition)),
		[['project:main.virune#Chain'], [], ['project:main.virune#Item'], ['project:main.virune#Item']]);
	const results = await measure(p);
	assert.equal(results.withheldSites, 3);
	assert.equal(results.withheldRecords, 2);
	assert.equal(results.recordSets.tp, 1);
	assert.equal(results.scores.checked.tp, 1);
});

test('a spelled pipeline target alone cannot establish a complete decode', async () => {
	const p = await project(`record Item derives Json { x: Int }
fn direct(v: Unknown) -> Result<Item, List<JsonError>> => Json.decode<Item>(v)
fn piped(v: Unknown) -> Result<Item, List<JsonError>> => v |> Json.decode<Item>()
`);
	const [direct, piped] = jsonRecords(p);
	assert.deepEqual(direct.records, [{ definition: 'project:main.virune#Item', via: [] }]);
	assert.deepEqual(direct.unknown, []);
	assert.equal(piped.fn, 'piped');
	// The pipeline may lack the result annotation on the lowered call.
	// Allow a future compiler to provide it, but never count an empty
	// answer or an opaque emitted descriptor as a successful match.
	if (piped.records.length) {
		assert.deepEqual(piped.records, direct.records);
		assert.deepEqual(piped.unknown, []);
	} else assert.deepEqual(piped.unknown, ['missing-target']);
	const descriptor = emittedConversions(p).find(s => s.fn === 'piped');
	const withheld = descriptor.opaque || piped.unknown.length > 0;
	const results = await measure(p);
	assert.equal(results.withheldSites, Number(withheld));
	assert.equal(results.scores.checked.tp, withheld ? 1 : 2);
});

test('invalid, absent and unconfirmed input cannot prove no dependencies', async () => {
	const p = await project('fn broken() -> Int => absent\n');
	assert.throws(() => jsonRecords(p), /valid checked/);
	assert.throws(() => jsonRecords({ ...p, modules: [], diagnostics: [] }), /valid checked/);
	const valid = await checkFixture(example);
	assert.throws(() => jsonRecords({ ...valid, modules: [{ ...valid.modules[0], semantic: undefined }] }), /local checked/);
	const m = valid.modules.find(m => m.source.path.endsWith('main.virune'));
	const fn = m.ast.declarations.find(d => d.name === 'read');
	fn.body.inferredTypeId = undefined;
	assert.deepEqual(jsonRecords(valid)[0].unknown, ['missing-target']);
	fn.body.callee.target.symbolId = undefined;
	assert.deepEqual(jsonRecords(valid)[0].unknown, ['unconfirmed-builtin']);
});

test('the fixture reader ignores strings and refuses ambiguous or nonliteral descriptors', async () => {
	const p = await project(`record Item derives Json { x: String }
fn save(v: Item) -> Result<String, List<JsonError>> => Json.encode(v)
`);
	const [module] = p.modules;
	const { code } = module.output;
	const invocation = code.split('\n').find(line => line.includes('encodeJsonValue('));
	assert.ok(invocation);
	const replace = text => emittedConversions({
		...p,
		modules: [{ ...module, output: { ...module.output, code: code.replace(invocation, () => text) } }],
	});
	const expected = emittedConversions(p);
	assert.equal(expected.length, 1);
	assert.deepEqual(replace('const example = ' + JSON.stringify(invocation) + ';\n' + invocation), expected);
	assert.throws(() => replace(invocation + invocation));
	assert.throws(() => replace(invocation.replace("kind: 'string'", 'kind: dynamic()')));
	assert.throws(() => replace(invocation.replace(', { kind:', ',\n{ kind:')));
});

test('all named kernel JSON calls match the record definitions read from source', async () => {
	observations(await checkLocalProject(resolve('selfhost/kernel')), kernel);
	const inferred = await sample('kernel', true);
	observations(inferred, kernel);
	assert.equal((await measure(inferred)).explicit, 2);
});
