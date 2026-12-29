import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { synthetic, syntheticCalls } from './call-cases.mjs';
import { indexCalls, queryCalls, summarizeUnknown } from './call-query.mjs';
import { checkFixture, measure } from './measure-calls.mjs';

const entry = name => 'main.virune#' + name;

test('every hand-read direct and transitive pair, in both directions', async () => {
	const project = await checkFixture();
	const scores = await measure(project, syntheticCalls);
	for (const [depth, count] of [['direct', 12], ['transitive', 19]]) {
		for (const direction of ['incoming', 'outgoing']) {
			const { tp, extra, missed } = scores[depth][direction];
			assert.deepEqual({ tp, extra, missed }, { tp: count, extra: [], missed: [] });
		}
	}
	const index = indexCalls(project);
	for (const [id, targets] of Object.entries(syntheticCalls)) {
		const { matches } = queryCalls(index, id, 'outgoing', 'direct');
		assert.deepEqual(matches.flatMap(m => m.sites.map(() => m.id)).sort(), [...targets].sort());
	}
});

test('cross-module identity, repeated sites, bare and explicit pipelines and shortest tie', async () => {
	const index = indexCalls(await checkFixture());
	const target = 'leaf.virune#leaf';
	const incoming = queryCalls(index, target, 'incoming');
	assert.deepEqual(incoming.matches.map(m => [m.id, m.distance]), [
		[entry('explicit'), 1], [entry('left'), 1], [entry('right'), 1], [entry('both'), 2], [entry('root'), 3],
	]);
	const text = synthetic['main.virune'];
	const names = incoming.matches.flatMap(m => m.sites.map(site => text.slice(site.start, site.end)));
	assert.deepEqual(names, ['applyOne', 'applyOne', 'applyOne', 'applyOne', 'left', 'both']);
	const root = queryCalls(index, entry('root'), 'outgoing');
	const hop = root.matches.find(m => m.id === target);
	assert.equal(hop.via, entry('left'));
	assert.equal(hop.distance, 3);
	assert.deepEqual(root.unknown, []);
	assert.deepEqual(incoming.unknown.map(site => [site.caller, site.reason]), [
		[entry('deferred'), 'nested-lambda'], [entry('invoke'), 'parameter'],
	]);
	assert.deepEqual(queryCalls(index, entry('leaf'), 'incoming').matches.map(m => m.id), [entry('root')]);
});

test('only positive-length cycles return the root, without unrolling recursion', async () => {
	const index = indexCalls(await checkFixture({
		...synthetic, 'main.virune': synthetic['main.virune'] + 'fn again() -> Int => again()\n',
	}));
	for (const direction of ['outgoing', 'incoming']) {
		const hops = id => queryCalls(index, id, direction).matches.filter(m => m.id === id).map(m => m.distance);
		assert.deepEqual(hops(entry('loopA')), [2]);
		assert.deepEqual(hops(entry('again')), [1]);
		assert.deepEqual(hops(entry('left')), []);
	}
});

test('module order and absolute root do not affect reverse witnesses or uncertainty', async () => {
	const first = await checkFixture();
	const second = await checkFixture(synthetic, resolve('another-root'));
	const query = project => JSON.stringify(queryCalls(indexCalls(project), 'leaf.virune#leaf', 'incoming'));
	assert.equal(query(first), query({ ...second, modules: [...second.modules].reverse() }));
});

test('unavailable declaration identity stays unknown despite equal coordinates', async () => {
	const project = await checkFixture();
	const main = project.modules.find(m => m.source.path.endsWith('main.virune'));
	const imported = main.semantic.globalScope.lookup('applyOne');
	main.semantic.symbols.set(imported.id, { ...imported, span: structuredClone(imported.span) });
	const result = queryCalls(indexCalls(project), entry('left'), 'outgoing');
	assert.deepEqual(result.matches, []);
	assert.deepEqual(result.unknown.map(s => s.reason), ['missing-origin', 'missing-origin']);
});

test('extern boundaries survive next to known calls', async () => {
	const source = `extern js "./does-not-exist.js" {
	fn request() -> Result<String, JsError> uses Network = "request"
}
fn read() -> Result<String, JsError> uses Network => request()
pub fn run() -> Result<String, JsError> uses Network => read()
`;
	const index = indexCalls(await checkFixture({ 'main.virune': source }));
	const result = queryCalls(index, entry('run'), 'outgoing');
	assert.deepEqual(result.matches.map(m => m.id), [entry('read')]);
	assert.deepEqual(result.unknown.map(s => [s.caller, s.reason]), [[entry('read'), 'extern']]);
	assert.deepEqual(queryCalls(index, entry('run'), 'outgoing', 'direct').unknown, []);
});

test('summary retains counts and a UTF-16 source example for each unresolved kind', async () => {
	const source = `fn note() -> String => "🌱"
fn run(f: fn (Int) -> Int) -> Int => f(1) + f(2)
`.replaceAll('\n', '\r\n');
	const index = indexCalls(await checkFixture({ 'main.virune': source }));
	const full = queryCalls(index, entry('note'), 'incoming');
	const summary = summarizeUnknown(full);
	assert.equal(full.unknown.length, 2);
	assert.equal(summary.unknownScope, 'all checked functions');
	assert.deepEqual(summary.unknownByReason, [{ reason: 'parameter', count: 2, example: full.unknown[0] }]);
	for (const { start, end } of full.unknown) assert.equal(source.slice(start, end), 'f');
});

test('failed check, incomplete module, unknown root and invalid query are not empty answers', async () => {
	const failed = await checkFixture({ 'main.virune': 'fn broken() -> Int => missing()\n' });
	assert.throws(() => indexCalls(failed), /invalid project/u);
	const cycle = await checkFixture({
		'main.virune': 'import { other } from "./lib.virune"\npub fn f() -> Int => other()\n',
		'lib.virune': 'import { f } from "./main.virune"\npub fn other() -> Int => f()\n',
	});
	assert.throws(() => indexCalls(cycle), /L4002/u);
	const project = await checkFixture({ ...synthetic, 'unused.virune': 'pub fn unused() -> Int => 1\n' });
	assert.throws(() => indexCalls({ ...project, modules: [] }), /No checked/u);
	assert.throws(() => indexCalls({ ...project, modules: [{}] }), /Missing checked/u);
	const index = indexCalls(project);
	assert.throws(() => queryCalls(index, 'unused.virune#unused', 'incoming'), /outside/u);
	assert.throws(() => queryCalls(index, entry('left'), 'sideways'), /direction/u);
	assert.throws(() => queryCalls(index, entry('left'), 'outgoing', 'zero'), /depth/u);
});

test('trusted local query rejects malformed bytes without printing a report', async t => {
	const root = await mkdtemp(join(tmpdir(), 'virune-query-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await writeFile(join(root, 'virune.json'), '{"sourceDir":".","entry":"main.virune"}');
	await writeFile(join(root, 'main.virune'), Buffer.concat([
		Buffer.from('fn read() -> String => "'), Buffer.from([0xff]), Buffer.from('"\n'),
	]));
	const script = fileURLToPath(new URL('./call-query.mjs', import.meta.url));
	assert.throws(() => execFileSync(process.execPath, [script, root, entry('read'), 'incoming'], {
		stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
	}), error => error.status !== 0 && error.stdout === '' && /invalid project/u.test(error.stderr));
});
