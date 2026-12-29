import assert from 'node:assert/strict';
import { relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { buildProject } from '@virune/compiler/experimental';
import { compareExperimentalBoundaryRoutes as compare, observeExperimentalBoundaryRoutes as observe } from './semantic-boundary-evidence.mjs';

const key = 'src/main.virune#read';
const binding = 'extern js "./meter.js" {\n fn request() -> Result<Int, JsError> uses Network = "send"\n}\n';
const read = body => 'pub fn read() -> Int uses Network {\n' + body + '\n}\n';
const direct = binding + read(' discard request()\n return 1');

function check(entry, extra = {}, folder = 'fixture') {
	const root = resolve(folder);
	const files = { 'virune.json': '{}', 'src/main.virune': entry, ...extra };
	return buildProject(root, { write: false, host: { async readFile(file) {
		const path = relative(root, file).split(sep).join('/');
		if (!Object.hasOwn(files, path)) throw new Error('Missing fixture input');
		return files[path];
	} } });
}

test('moving a discarded request through a helper keeps the endpoint and changes its witness', async () => {
	const base = await check(direct);
	const source = binding.replace('request', 'post') + 'fn relay() -> Int uses Network {\n discard post()\n return 1\n}\n'
		+ read(' return relay()');
	const head = await check(source);
	const result = compare(base, head, key);
	assert.deepEqual(result.observed, [{
		contract: {
			module: 'src/main.virune', specifier: './meter.js', jsName: 'send',
			unsafe: false, async: false, effects: ['Network'],
		},
		base: { sites: 1, minimumHops: 0 }, head: { sites: 1, minimumHops: 1 },
	}]);
	assert.equal(result.head.status, 'partial');
	assert.equal(result.head.callCoverage, 'modeled');
	assert.deepEqual(result.head.facts.map(f => [f.kind, source.slice(f.start, f.end)]),
		[['extern', 'post'], ['discard', 'post()']]);
	assert.equal(result.head.facts[0].implementation, 'opaque');
	const [hop] = result.head.witnesses;
	assert.equal(hop.via, key);
	assert.equal(hop.id, 'src/main.virune#relay');
	assert.equal(source.slice(hop.sites[0].start, hop.sites[0].end), 'relay');
});

test('unknown calls prevent zero counts while retaining independently observed sites', async () => {
	const base = await check(direct);
	const indirect = binding + read(' let action = request\n discard action()\n return 1');
	const hidden = compare(base, await check(indirect), key);
	assert.equal(hidden.observed[0].head, null);
	assert.deepEqual(hidden.head.unknownCalls.map(x => x.reason), ['variable']);
	assert.deepEqual(hidden.head.facts.map(x => x.kind), ['discard']);
	const mixed = await check(indirect.replace('return 1', 'discard request()\n return 1'));
	const result = compare(base, mixed, key);
	assert.equal(result.head.callCoverage, 'partial');
	assert.equal(result.observed[0].head.sites, 1);
	const removed = await check(binding + read(' return 1'));
	assert.deepEqual(compare(base, removed, key).observed[0].head, { sites: 0, minimumHops: null });
	assert.equal(compare(await check(indirect), base, key).observed[0].base, null);
});

test('an aliased imported wrapper preserves safe vs unsafe extern declarations for the same JS export', async () => {
	const source = 'import { load as fetchValue } from "./ffi/adapter.virune"\n'
		+ 'pub fn read() -> Result<Int, JsError> uses Network => fetchValue()\n';
	const load = (unsafe, folder) => check(source, {
		'src/ffi/adapter.virune': (unsafe ? 'unsafe module\nunsafe ' : '') + binding
			+ 'pub fn load() -> Result<Int, JsError> uses Network => request()\n',
	}, folder);
	const base = await load(false, 'left');
	const head = await load(true, 'right');
	const result = compare(base, head, key);
	assert.deepEqual(result.observed.map(r => [r.contract.unsafe, r.base.sites, r.head.sites]), [[false, 1, 0], [true, 0, 1]]);
	assert.equal(result.head.facts[0].caller, 'src/ffi/adapter.virune#load');
	assert.equal(result.head.facts[0].hops, 1);
	const copy = await load(true, 'different-root');
	assert.deepEqual(observe({ ...copy, modules: [...copy.modules].reverse() }, key), result.head);
});

test('bare pipeline callee is a call, a nested lambda stays uncertain and unused helpers are outside scope', async () => {
	const source = binding.replace('request()', 'request(n: Int)') + 'fn unused() -> Int => panic("outside")\n'
		+ read(' let action = fn() -> Result<Int, JsError> uses Network => request(1)\n discard action\n discard 2 |> request\n return 1');
	const result = observe(await check(source), key);
	assert.deepEqual(result.unknownCalls.map(x => x.reason), ['nested-lambda']);
	assert.deepEqual(result.facts.filter(x => x.kind !== 'discard').map(x => [x.kind, x.start]),
		[['extern', source.lastIndexOf('request')]]);
});

test('cycles and repeated sites share a shortest witness for a checked panic call', async () => {
	const source = 'fn loop(n: Int) -> Int => if n == 0 then panic("limit") else loop(n - 1)\n'
		+ 'pub fn read() -> Int => loop(0) + loop(1)\n';
	const result = observe(await check(source), key);
	assert.equal(result.witnesses.length, 1);
	assert.equal(result.witnesses[0].sites.length, 2);
	assert.deepEqual(result.facts.map(f => [f.kind, f.hops, source.slice(f.start, f.end)]), [['panic', 1, 'panic']]);
});

test('an unresolved extern span is retained as uncertainty even with equal coordinates', async () => {
	const project = await check(direct);
	const { semantic } = project.modules[0];
	const fn = semantic.globalScope.lookup('request');
	semantic.symbols.set(fn.id, { ...fn, span: structuredClone(fn.span) });
	const evidence = observe(project, key);
	assert.equal(evidence.callCoverage, 'partial');
	assert.deepEqual(evidence.unknownCalls.map(x => x.reason), ['unresolved-extern-contract']);
});

test('checked builtin labels preserve unresolved calls, callback gaps and non-builtin record fields', async () => {
	const source = 'pub record Ops { get: fn(Int) -> Int }\n'
		+ 'pub fn read(ops: Ops, xs: List<Int>, f: fn(Int) -> Int) -> Result<Int, String> {\n'
		+ ' let ys = List.map(xs, f)\n return Ok(ops.get(List.length(ys)) + List.length(xs))\n}\n';
	const result = observe(await check(source), key);
	assert.equal(result.callCoverage, 'partial');
	const { labels, byUnknownCall } = result.checkedBuiltins;
	assert.deepEqual(labels.map(x => x.name), ['List.length', 'List.map', 'Ok']);
	assert.deepEqual(result.unknownCalls.map(site => source.slice(site.start, site.end)),
		['List.map', 'Ok', 'ops.get', 'List.length', 'List.length']);
	assert.deepEqual(byUnknownCall, [1, 2, null, 0, 0]);
	assert.deepEqual(result.facts, []);
});

test('require fresh successful checks, compatible profiles and an observed public root', async () => {
	const valid = await check(direct);
	const invalid = await check('pub fn read() -> Int => false\n');
	const privateRoot = await check(direct.replace('pub fn read', 'fn read'));
	assert.throws(() => compare(valid, invalid, key), /invalid project/);
	assert.throws(() => observe(valid, 'missing'), /outside the checked scope/);
	assert.throws(() => observe(privateRoot, key), /public source function/);
	assert.throws(() => observe({ ...valid, stats: { ...valid.stats, reusedCheckedModules: 1 } }, key), /fresh/);
	assert.throws(() => compare(valid, { ...valid, config: { ...valid.config, platform: 'browser' } }, key), /Incompatible/);
});
